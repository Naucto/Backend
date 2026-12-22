import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { AnalyticsFactType, Prisma, Project } from '@prisma/client';

import {
  PERSON_BLOCKED,
  PersonBlockedEvent,
  PROJECT_CHANGED,
  ProjectChangedEvent,
} from '../../common/domain-events';
import { pageWindow } from '../../common/page-window';
import { NotificationsService } from '../../notifications/notifications.service';
import { CreateNotificationInput } from '../../notifications/notifications.types';
import { PrismaService } from '../../prisma/prisma.service';
import { readImageSize } from '../../util/image-size';
import { worksOn } from '../../visibility/works-on';
import { AnalyticsFactService, projectCreatedFactKey } from '../analytics/analytics-fact.service';
import { EdgeService, versionedUrl } from '../s3/edge.service';
import { DownloadedFile } from '../s3/s3.interface';
import { S3Service } from '../s3/s3.service';
import { WorkSessionService } from '../work-session/work-session.service';
import { AddCollaboratorDto, RemoveCollaboratorDto } from './dto/collaborator-project.dto';
import { CreateProjectDto } from './dto/create-project.dto';
import { DiskStyleDto } from './dto/disk-style.dto';
import { PROJECT_COVER_HEIGHT, PROJECT_COVER_WIDTH } from './dto/project-field-limits';
import { UpdateProjectDto } from './dto/update-project.dto';
import { diskOf } from './hub-fields';
import { CoverShapeException, ProjectHiddenException } from './project.error';
import { projectKeys } from './project-keys';
import {
  DEFAULT_LIMIT,
  PaginatedProjectsResult,
  ProjectEx,
  ProjectLook,
  ProjectRow,
  RELEASED,
  WITH_PEOPLE,
  WITHOUT_LEGACY_ID,
} from './project-select';
import { normalizeTags } from './project-tags';

export const USER_PROJECT_STATUSES = ['all', 'drafts', 'published'] as const;
export type UserProjectStatus = (typeof USER_PROJECT_STATUSES)[number];

export type UserProjectFilters = {
  search?: string;
  tags?: string[];
  status?: UserProjectStatus;
};

@Injectable()
export class ProjectService {
  private readonly logger = new Logger(ProjectService.name);

  private notificationsService?: NotificationsService;

  constructor(
    private prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly edgeService: EdgeService,
    private readonly moduleRef: ModuleRef,
    private readonly facts: AnalyticsFactService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private async notify(notification: CreateNotificationInput): Promise<void> {
    // Resolved through ModuleRef: importing the notifications module would close an import cycle
    // through auth and users that forwardRef cannot break.
    this.notificationsService ??= this.moduleRef.get(NotificationsService, { strict: false });
    await this.notificationsService.notifyBestEffort(notification);
  }

  /** The project's row narrowed to `select`, or a 404. */
  async requireProject<S extends Prisma.ProjectSelect>(
    id: string,
    select: S,
  ): Promise<Prisma.ProjectGetPayload<{ select: S }>> {
    const project = await this.prisma.project.findUnique({ where: { id }, select });

    if (!project) {
      throw new NotFoundException(`Project with ID ${id} not found`);
    }

    return project as Prisma.ProjectGetPayload<{ select: S }>;
  }

  /** Where the edge serves a version of the clip: another address each time the clip changes. */
  private clipUrlAt(projectId: string, version: string): string {
    return versionedUrl(this.edgeService.getCDNUrl(projectKeys.clip(projectId)), version);
  }

  /**
   * How the row says the game is drawn, for an answer that lists or opens it. The addresses of the
   * cover and of the clip come from the row alone: a list cannot afford a storage lookup per game.
   * A cover stored before its version was kept gets the bare address, which the store serves
   * `no-cache`.
   */
  lookOf(
    project: Pick<
      Project,
      | 'id'
      | 'iconUrl'
      | 'coverVersion'
      | 'clipVersion'
      | 'diskColor'
      | 'diskFinish'
      | 'diskColor2'
      | 'diskGradDir'
    >,
  ): ProjectLook {
    const cover = project.iconUrl
      ? this.edgeService.getCDNUrl(projectKeys.cover(project.id))
      : null;

    return {
      coverUrl: cover && project.coverVersion ? versionedUrl(cover, project.coverVersion) : cover,
      clipUrl: project.clipVersion ? this.clipUrlAt(project.id, project.clipVersion) : null,
      disk: diskOf(project),
    };
  }

  private buildUserProjectsWhere(
    userId: string,
    filters: UserProjectFilters = {},
  ): Prisma.ProjectWhereInput {
    const where: Prisma.ProjectWhereInput = worksOn(userId);

    const andClauses: Prisma.ProjectWhereInput[] = [];
    const normalizedSearch = filters.search?.trim();
    const normalizedTags = normalizeTags(filters.tags);

    if (filters.status === 'published') {
      andClauses.push(RELEASED);
    } else if (filters.status === 'drafts') {
      andClauses.push({ publishedAt: null });
    }

    if (normalizedSearch) {
      andClauses.push({
        name: {
          contains: normalizedSearch,
          mode: 'insensitive',
        },
      });
    }

    if (normalizedTags.length > 0) {
      andClauses.push({
        tags: {
          hasEvery: normalizedTags,
        },
      });
    }

    if (andClauses.length > 0) {
      where.AND = andClauses;
    }

    return where;
  }

  async findAll(
    userId: string,
    page?: number,
    limit?: number,
  ): Promise<PaginatedProjectsResult<ProjectEx & ProjectLook>> {
    const window = pageWindow(page, limit, DEFAULT_LIMIT);
    const where = this.buildUserProjectsWhere(userId);

    const [total, projects] = await this.prisma.$transaction([
      this.prisma.project.count({
        where,
      }),
      this.prisma.project.findMany({
        where,
        include: WITH_PEOPLE,
        omit: WITHOUT_LEGACY_ID,
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: window.skip,
        take: window.take,
      }),
    ]);

    return {
      projects: projects.map((project) => ({ ...project, ...this.lookOf(project) })),
      total,
      page: window.page,
      limit: window.limit,
    };
  }

  async isWorkedOnBy(projectId: string, userId: string): Promise<boolean> {
    return (await this.prisma.project.count({ where: { id: projectId, ...worksOn(userId) } })) > 0;
  }

  async countUserProjects(userId: string, filters: UserProjectFilters = {}): Promise<number> {
    return this.prisma.project.count({
      where: this.buildUserProjectsWhere(userId, filters),
    });
  }

  async findOne(id: string): Promise<ProjectEx & ProjectLook> {
    const project = await this.prisma.project.findUnique({
      where: { id },
      include: WITH_PEOPLE,
      omit: WITHOUT_LEGACY_ID,
    });

    if (!project) {
      throw new NotFoundException(`Project with ID ${id} not found`);
    }

    return { ...project, ...this.lookOf(project) };
  }

  /**
   * The id of the project a link written with its old number names. Any project answers, a draft
   * included: the id opens nothing by itself.
   */
  async idOfLegacy(legacyId: number): Promise<string> {
    // The column is a 32-bit integer: a number outside it names no project, and the database would
    // refuse the query rather than find nothing.
    const project =
      legacyId < 1 || legacyId > 2 ** 31 - 1
        ? null
        : await this.prisma.project.findUnique({ where: { legacyId }, select: { id: true } });

    if (!project) {
      throw new NotFoundException(`No project was numbered ${legacyId}`);
    }

    return project.id;
  }

  async create(createProjectDto: CreateProjectDto, userId: string): Promise<ProjectRow> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      const project = await tx.project.create({
        data: {
          ...createProjectDto,
          tags: normalizeTags(createProjectDto.tags),
          collaborators: {
            connect: [{ id: userId }],
          },
          creator: { connect: { id: userId } },
        },
        include: WITH_PEOPLE,
        omit: WITHOUT_LEGACY_ID,
      });
      await this.recordProjectCreated(tx, project.id, userId);
      return project;
    });
  }

  /** Called by every path that creates a project, once the project is there to stay. */
  async recordProjectCreated(
    tx: Prisma.TransactionClient,
    projectId: string,
    userId: string,
  ): Promise<void> {
    await this.facts.record(tx, {
      type: AnalyticsFactType.PROJECT_CREATED,
      dedupeKey: projectCreatedFactKey(projectId),
      actorUserId: userId,
      projectId,
    });
  }

  async update(id: string, updateProjectDto: UpdateProjectDto): Promise<ProjectRow> {
    await this.findOne(id);

    const updated = await this.prisma.project.update({
      where: { id },
      data: {
        ...updateProjectDto,
        ...(updateProjectDto.tags ? { tags: normalizeTags(updateProjectDto.tags) } : {}),
      },
      omit: WITHOUT_LEGACY_ID,
    });
    this.eventEmitter.emit(PROJECT_CHANGED, new ProjectChangedEvent(id));

    return updated;
  }

  /** Sets the disk of a project whole, or clears it with null. */
  async setDisk(id: string, disk: DiskStyleDto | null): Promise<DiskStyleDto | null> {
    const project = await this.requireProject(id, { hiddenAt: true });
    // The disk is how the hub draws the game: a restore puts back the game staff withheld.
    if (project.hiddenAt) {
      throw new ProjectHiddenException();
    }

    const updated = await this.prisma.project.update({
      where: { id },
      data: {
        diskColor: disk?.color.toLowerCase() ?? null,
        diskFinish: disk?.finish ?? null,
        diskColor2: disk?.color2?.toLowerCase() ?? null,
        diskGradDir: disk?.gradDir ?? null,
      },
      select: { diskColor: true, diskFinish: true, diskColor2: true, diskGradDir: true },
    });

    return diskOf(updated);
  }

  /** Puts an object anyone may read at `key`, and answers the version the store gave it. */
  private async storePublic(
    key: string,
    file: Express.Multer.File | DownloadedFile,
    metadata: Record<string, string>,
  ): Promise<string | undefined> {
    await this.s3Service.uploadFile({
      file,
      keyName: key,
      metadata,
      cacheControl: 'no-cache',
    });
    await this.s3Service.setObjectPublicRead(key);

    return (await this.s3Service.getFileMetadataOrNull(key))?.ETag;
  }

  private async storeCover(
    projectId: string,
    file: Express.Multer.File | DownloadedFile,
    metadata: Record<string, string> = {},
  ): Promise<void> {
    const key = projectKeys.cover(projectId);
    const version = await this.storePublic(key, file, metadata);

    // The row keeps the image's public URL and its version, so readers of the project need no
    // storage lookup.
    await this.prisma.project.update({
      where: { id: projectId },
      data: { iconUrl: this.edgeService.getCDNUrl(key), coverVersion: version ?? null },
    });
    this.eventEmitter.emit(PROJECT_CHANGED, new ProjectChangedEvent(projectId));
  }

  private async storeClip(
    projectId: string,
    file: Express.Multer.File | DownloadedFile,
    metadata: Record<string, string> = {},
  ): Promise<string> {
    // The version is all the row keeps of a clip: when the store gives none, the time stands in,
    // or the clip just stored would read as absent.
    const clipVersion =
      (await this.storePublic(projectKeys.clip(projectId), file, metadata)) ??
      Date.now().toString();

    await this.prisma.project.update({ where: { id: projectId }, data: { clipVersion } });
    this.eventEmitter.emit(PROJECT_CHANGED, new ProjectChangedEvent(projectId));

    return this.clipUrlAt(projectId, clipVersion);
  }

  async uploadImage(id: string, file: Express.Multer.File, uploaderId: string): Promise<void> {
    const size = readImageSize(file.buffer);
    if (!size) {
      throw new UnprocessableEntityException('The picture has no size this server can read');
    }
    // The shape of the largest cover to the nearest pixel, so a picture scaled down by any tool
    // that rounds still fits.
    const { width, height } = size;
    const shaped = Math.round((width * PROJECT_COVER_HEIGHT) / PROJECT_COVER_WIDTH) === height;
    if (width < 1 || width > PROJECT_COVER_WIDTH || !shaped) {
      throw new CoverShapeException(width, height);
    }
    const project = await this.findOne(id);
    // A cover is public the moment it is stored, which is what withholding a game takes away.
    if (project.hiddenAt) {
      throw new ProjectHiddenException();
    }
    await this.storeCover(id, file, {
      uploadedBy: uploaderId,
      projectId: id,
    });
  }

  /** Gives `targetProjectId` the cover of `sourceProjectId`, when the source has one. */
  async copyCover(sourceProjectId: string, targetProjectId: string): Promise<void> {
    const sourceCover = projectKeys.cover(sourceProjectId);
    if (await this.s3Service.fileExists(sourceCover)) {
      await this.storeCover(
        targetProjectId,
        await this.s3Service.downloadFile({ key: sourceCover }),
      );
    }
  }

  /** Stores the clip of a project over the one it has, and answers its address. */
  async uploadClip(id: string, file: Express.Multer.File, uploaderId: string): Promise<string> {
    const project = await this.requireProject(id, { hiddenAt: true });
    // A clip is public the moment it is stored, which is what withholding a game takes away.
    if (project.hiddenAt) {
      throw new ProjectHiddenException();
    }

    return this.storeClip(id, file, {
      uploadedBy: uploaderId,
      projectId: id,
    });
  }

  /** Gives `targetProjectId` the clip of `sourceProjectId`, when the source has one. */
  async copyClip(sourceProjectId: string, targetProjectId: string): Promise<void> {
    const sourceClip = projectKeys.clip(sourceProjectId);
    if (await this.s3Service.fileExists(sourceClip)) {
      await this.storeClip(targetProjectId, await this.s3Service.downloadFile({ key: sourceClip }));
    }
  }

  /**
   * The row first: an object left in the store is dropped with the project or replaced by the
   * next clip, while a row still naming a deleted object would hand out an address that fails.
   */
  async removeClip(id: string): Promise<void> {
    const project = await this.requireProject(id, { hiddenAt: true });
    // Its clip is held out of reach for a restore to put back, where this removal would not find it.
    if (project.hiddenAt) {
      throw new ProjectHiddenException();
    }

    await this.prisma.project.update({ where: { id }, data: { clipVersion: null } });
    await this.s3Service.deleteFile({ key: projectKeys.clip(id) });
    this.eventEmitter.emit(PROJECT_CHANGED, new ProjectChangedEvent(id));
  }

  /** The versioned CDN URL of the cover, or null when the project has none. */
  async coverUrl(projectId: string): Promise<string | null> {
    const key = projectKeys.cover(projectId);
    const head = await this.s3Service.getFileMetadataOrNull(key);

    return head ? versionedUrl(this.edgeService.getCDNUrl(key), head.ETag) : null;
  }

  private async removeStoredContent(id: string): Promise<void> {
    try {
      const { keys, prefixes } = projectKeys.owned(id);
      for (const key of keys) {
        await this.s3Service.deleteFile({ key });
      }

      for (const prefix of prefixes) {
        const objects = await this.s3Service.listObjects({ prefix });
        if (objects.length > 0) {
          await this.s3Service.deleteFiles({ keys: objects.map((object) => object.Key!) });
        }
      }
    } catch (error: unknown) {
      this.logger.error(
        `Project ${id} was deleted but its stored content was not: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  /**
   * `alongside` runs in the transaction that deletes the project, for a caller whose own record of
   * the deletion must exist exactly when the project is gone.
   */
  async remove(
    id: string,
    alongside?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    await this.findOne(id);

    // Both session tables reference the project with ON DELETE RESTRICT, so their rows go first,
    // in the same transaction as the project.
    await this.prisma.$transaction(async (tx) => {
      await tx.gameSession.deleteMany({ where: { projectId: id } });
      await tx.workSession.deleteMany({ where: { projectId: id } });
      await tx.project.delete({ where: { id } });
      await alongside?.(tx);
    });

    // After the row, and never fatally: an orphaned blob can still be swept, content dropped
    // ahead of a failed delete cannot be restored.
    await this.removeStoredContent(id);
  }

  private async findUserByIdentifier(
    dto: AddCollaboratorDto | RemoveCollaboratorDto,
  ): Promise<{ id: string }> {
    let user: { id: string } | null = null;
    let identifier: string;

    if (dto.userId) {
      identifier = dto.userId;
      user = await this.prisma.user.findUnique({
        where: { id: dto.userId },
        select: { id: true },
      });
    } else if (dto.username) {
      identifier = dto.username;
      user = await this.prisma.user.findUnique({
        where: { username: dto.username },
        select: { id: true },
      });
    } else if (dto.email) {
      identifier = dto.email;
      user = await this.prisma.user.findUnique({
        where: { email: dto.email },
        select: { id: true },
      });
    } else {
      throw new BadRequestException('Either userId, username or email must be provided');
    }

    if (!user) {
      throw new NotFoundException(`User with identifier '${identifier}' not found`);
    }

    return user;
  }

  /**
   * Added by someone they blocked, a person is told nothing and finds the project nowhere
   * (`worksOn`), while whoever works on it sees them there.
   */
  async addCollaborator(id: string, addCollaboratorDto: AddCollaboratorDto): Promise<ProjectEx> {
    const user = await this.findUserByIdentifier(addCollaboratorDto);
    const project = await this.findOne(id);

    if (project.collaborators.some((collab) => collab.id === user.id)) {
      throw new BadRequestException('User is already a collaborator on this project');
    }

    const updated = await this.prisma.project.update({
      where: { id },
      data: {
        collaborators: { connect: { id: user.id } },
      },
      include: WITH_PEOPLE,
      omit: WITHOUT_LEGACY_ID,
    });

    // The invitee has no other signal that they were added; the project id lets the notification
    // open the project.
    await this.notify({
      userId: user.id,
      actorId: project.userId,
      title: updated.name,
      message: `${project.creator.username} added you to ${updated.name}`,
      type: 'INFO',
      kind: 'COLLABORATOR_ADDED',
      data: { projectId: updated.id },
    });

    return updated;
  }

  async removeCollaborator(
    id: string,
    removeCollaboratorDto: RemoveCollaboratorDto,
  ): Promise<ProjectEx> {
    const user = await this.findUserByIdentifier(removeCollaboratorDto);
    const project = await this.findOne(id);

    if (user.id === project.userId) {
      throw new ForbiddenException('Cannot remove the project creator');
    }

    if (!project.collaborators.some((collab) => collab.id === user.id)) {
      throw new BadRequestException('User is not a collaborator on this project');
    }

    const updated = await this.prisma.project.update({
      where: { id },
      data: {
        collaborators: {
          disconnect: { id: user.id },
        },
      },
      include: WITH_PEOPLE,
      omit: WITHOUT_LEGACY_ID,
    });

    // No projectId: the removed collaborator has nothing left to open.
    await this.notify({
      userId: user.id,
      actorId: project.userId,
      title: updated.name,
      message: `${project.creator.username} removed you from ${updated.name}`,
      type: 'INFO',
      kind: 'COLLABORATOR_REMOVED',
    });

    // The live session keeps its own member list, so the removal has to evict them from it too.
    const sessions = this.moduleRef.get(WorkSessionService, { strict: false });
    await sessions.evict(id, user.id).catch((error: unknown) => {
      // No open session on the project is the common case, not a failure of the removal.
      if (!(error instanceof NotFoundException)) {
        this.logger.error(
          `Could not close the session of user ${user.id} on project ${id}`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    });

    return updated;
  }

  /**
   * A block takes each of the two off the projects of the other, and an unblock puts nobody back.
   * The project of a third person is theirs to run: both stay on it.
   *
   * Asked again, it goes through the projects of whoever blocks alone: the other may have added them
   * to one since, and would see them vanish from it. A failure reaches whoever blocks, who would
   * otherwise believe the other is off their projects.
   */
  @OnEvent(PERSON_BLOCKED, { suppressErrors: false })
  async onPersonBlocked({ blockerId, blockedId, isNew }: PersonBlockedEvent): Promise<void> {
    const theirs = { userId: blockerId, collaborators: { some: { id: blockedId } } };
    const others = { userId: blockedId, collaborators: { some: { id: blockerId } } };
    const shared = await this.prisma.project.findMany({
      where: isNew ? { OR: [theirs, others] } : theirs,
      select: { id: true, userId: true },
    });

    const failures: unknown[] = [];
    for (const { id, userId: ownerId } of shared) {
      const leaverId = ownerId === blockerId ? blockedId : blockerId;
      await this.removeCollaborator(id, { userId: leaverId }).catch((error: unknown) => {
        // Taken off, or the project deleted, since it was read: there is nothing left to do.
        if (!(error instanceof BadRequestException || error instanceof NotFoundException)) {
          this.logger.error(
            `Could not take user ${leaverId} off project ${id} after a block`,
            error instanceof Error ? error.stack : undefined,
          );
          failures.push(error);
        }
      });
    }

    if (failures.length > 0) {
      throw new InternalServerErrorException(
        'They are blocked, but not every project you share could be left. Try again',
        { cause: failures[0] },
      );
    }
  }
}
