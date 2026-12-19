import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AnalyticsFactType, Prisma, Project } from '@prisma/client';
import { Readable } from 'stream';

import { PROJECT_CHANGED, ProjectChangedEvent } from '../../common/domain-events';
import { getOptionalEnv } from '../../config/env';
import { PrismaService } from '../../prisma/prisma.service';
import { AnalyticsFactService, releaseFactKey } from '../analytics/analytics-fact.service';
import { EdgeService, versionedUrl } from '../s3/edge.service';
import { DownloadedFile } from '../s3/s3.interface';
import { S3Service } from '../s3/s3.service';
import {
  computeContentSize,
  ContentSizeBreakdown,
  isContentSizeBreakdown,
  PROJECT_BLOB_MAX_BYTES,
  PROJECT_CONTENT_MAX_BYTES,
} from './content-size';
import { PROJECT_DEFAULT_MAX_VERSIONS } from './dto/project-field-limits';
import { keepEditTime } from './keep-edit-time';
import {
  ProjectHiddenException,
  ProjectNotPublishedException,
  ProjectTooLargeException,
} from './project.error';
import { ProjectService } from './project.service';
import { projectKeys } from './project-keys';

export type ProjectSave = {
  name: string;
  date: Date;
};

export type ProjectLimits = {
  maxContentBytes: number;
  maxBlobBytes: number;
  maxVersions: number;
};

export type ProjectSize = {
  projectId: string;
  contentSize: ContentSizeBreakdown;
  maxContentBytes: number;
  withinBudget: boolean;
};

/**
 * A game document is opaque bytes, whatever type its uploader declared: it is stored and served as
 * such, so no browser ever renders a save or a release as a page of the site.
 */
export const GAME_CONTENT_TYPE = 'application/octet-stream';

// The release sits at one key for the life of the game and the player fetches it straight from
// the edge, so every copy on the way has to ask before serving what it kept.
const RELEASE_CACHE_CONTROL = 'no-cache';

/**
 * Newest autosave first. A key is the millisecond the save was made; S3's LastModified is whole
 * seconds, so two saves in one second tie there and a stable sort would hand back the older one.
 */
const newestFirst = (a: ProjectSave, b: ProjectSave): number =>
  Number(b.name) - Number(a.name) || b.date.getTime() - a.date.getTime();

/** The named version each release leaves behind, numbered from 1. */
export const RELEASE_VERSION = /^release (\d+)$/;

/**
 * A version's name as it may land in an S3 key: anything that could climb out of the project's
 * prefix is refused rather than escaped.
 */
const keyName = (raw: string): string => {
  const name = raw.trim();
  if (!name || name.includes('/') || name.includes('..')) {
    throw new BadRequestException(`Invalid version name: ${raw}`);
  }

  return name;
};

type ReleaseSnapshot = Pick<Project, 'name' | 'shortDesc' | 'longDesc' | 'tags'>;

/** What a release shows: its content and the metadata published with it. */
function releaseContentHash(bytes: Buffer, snapshot: ReleaseSnapshot): string {
  return createHash('sha256')
    .update(bytes)
    .update(JSON.stringify([snapshot.name, snapshot.shortDesc, snapshot.longDesc, snapshot.tags]))
    .digest('hex');
}

/**
 * Locks the project row for the rest of the transaction and reads its release state, so two
 * concurrent release changes are told apart one after the other.
 */
async function lockReleaseState(
  tx: Prisma.TransactionClient,
  projectId: string,
): Promise<{ published: boolean; hidden: boolean; contentHash: string | null; revision: number }> {
  const [row] = await tx.$queryRaw<
    {
      publishedAt: Date | null;
      hiddenAt: Date | null;
      releaseContentHash: string | null;
      releaseRevision: number;
    }[]
  >`SELECT "publishedAt", "hiddenAt", "releaseContentHash", "releaseRevision" FROM "Project" WHERE id = ${projectId}::uuid FOR UPDATE`;
  if (!row) {
    throw new NotFoundException(`Project with ID ${projectId} not found`);
  }
  return {
    published: row.publishedAt !== null,
    hidden: Boolean(row.hiddenAt),
    contentHash: row.releaseContentHash,
    revision: row.releaseRevision,
  };
}

@Injectable()
export class ProjectContentService {
  private readonly logger = new Logger(ProjectContentService.name);
  private readonly maxVersions: number;
  private readonly autosaveWindowMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly edgeService: EdgeService,
    private readonly projectService: ProjectService,
    private readonly facts: AnalyticsFactService,
    private readonly eventEmitter: EventEmitter2,
  ) {
    this.maxVersions = getOptionalEnv('S3_MAX_VERSIONS', PROJECT_DEFAULT_MAX_VERSIONS);
    // Minutes in the environment; a slot stays open this long.
    this.autosaveWindowMs = getOptionalEnv('S3_AUTO_HISTORY_DELAY', 10) * 60000;
  }

  /** Persists a size breakdown; passing the row keeps the write from counting as an edit. */
  private async storeContentSize(
    projectId: string,
    contentSize: ContentSizeBreakdown,
    unedited?: { updatedAt: Date } | null,
  ): Promise<void> {
    await this.prisma.project.update({
      where: { id: projectId },
      data: {
        contentSize: contentSize as unknown as Prisma.InputJsonObject,
        contentSizeTotal: contentSize.total,
        ...(unedited ? keepEditTime(unedited) : {}),
      },
    });
  }

  async listVersions(projectId: string): Promise<ProjectSave[]> {
    return (await this.s3Service.listObjects({ prefix: projectKeys.saves(projectId) })).map(
      (object) => ({
        name: object.Key!.split('/').pop()!,
        date: object.LastModified!,
      }),
    );
  }

  async listCheckpoints(projectId: string): Promise<ProjectSave[]> {
    return (await this.s3Service.listObjects({ prefix: projectKeys.checkpoints(projectId) })).map(
      (object) => ({
        name: object.Key!.split('/').pop()!,
        date: object.LastModified!,
      }),
    );
  }

  async fetchLastVersion(projectId: string): Promise<DownloadedFile> {
    const files = (await this.listVersions(projectId)).sort(newestFirst);

    if (files.length === 0 || !files[0]?.name) {
      return {
        body: Readable.from([]),
        contentType: 'application/octet-stream',
        contentLength: 0,
      };
    }

    return this.s3Service.downloadFile({ key: projectKeys.save(projectId, files[0].name) });
  }

  /**
   * Brings the history back under the single cap once a new version is stored, autosaves and named
   * versions counted together. Run after the upload, so a failed write never costs a version. The
   * oldest autosave goes first, never the newest, which is the game as it stands and what a named
   * version is copied from. Once only that one is left, the oldest named version goes. Nothing is
   * ever refused: a release must not fail for want of room in the history.
   */
  private async keepWithinCap(projectId: string): Promise<void> {
    const autosaves = (await this.listVersions(projectId)).sort(newestFirst);
    const named = (await this.listCheckpoints(projectId)).sort(
      (a, b) => a.date.getTime() - b.date.getTime(),
    );
    let excess = autosaves.length + named.length - this.maxVersions;
    for (const stale of autosaves.slice(1).reverse()) {
      if (excess <= 0) {
        return;
      }
      await this.s3Service.deleteFile({ key: projectKeys.save(projectId, stale.name) });
      excess--;
    }
    for (const stale of named) {
      if (excess <= 0) {
        return;
      }
      await this.s3Service.deleteFile({ key: projectKeys.checkpoint(projectId, stale.name) });
      excess--;
    }
  }

  /**
   * An autosave lands in a slot: one key per `autosaveWindowMs` window, rewritten by every save
   * inside the window, so a long session costs one slot per window rather than one per pause in
   * the typing. Past the window a new slot opens, under the cap `keepWithinCap` keeps.
   */
  async save(projectId: string, file: Express.Multer.File): Promise<void> {
    // Decoded before anything is stored: a blob that is not a game document would otherwise become
    // the newest save.
    let contentSize: ContentSizeBreakdown | undefined;
    if (file.buffer) {
      try {
        contentSize = computeContentSize(file.buffer);
      } catch {
        throw new UnprocessableEntityException('Not a game document');
      }
    }

    const saves = (await this.listVersions(projectId)).sort(newestFirst);
    const now = Date.now();
    const newest = saves[0];
    const slot =
      newest && now - Number(newest.name) < this.autosaveWindowMs ? newest.name : String(now);

    await this.prisma.workSession.updateMany({
      where: { projectId },
      data: { lastSaveAt: new Date() },
    });
    await this.s3Service.uploadFile({
      file,
      keyName: projectKeys.save(projectId, slot),
      contentType: GAME_CONTENT_TYPE,
    });
    if (slot !== newest?.name) {
      await this.keepWithinCap(projectId);
    }

    if (contentSize) {
      await this.storeContentSize(projectId, contentSize);
    }
  }

  /** Stores the release of `sourceProjectId` as a new autosave of `targetProjectId`. */
  async copyReleaseToSave(sourceProjectId: string, targetProjectId: string): Promise<void> {
    const releaseContent = await this.s3Service.downloadFile({
      key: projectKeys.release(sourceProjectId),
    });
    await this.s3Service.uploadFile({
      file: releaseContent,
      keyName: projectKeys.save(targetProjectId, String(Date.now())),
      contentType: GAME_CONTENT_TYPE,
    });
  }

  getLimits(): ProjectLimits {
    return {
      maxContentBytes: PROJECT_CONTENT_MAX_BYTES,
      maxBlobBytes: PROJECT_BLOB_MAX_BYTES,
      maxVersions: this.maxVersions,
    };
  }

  /** Decodes the latest save and persists its size breakdown, without counting as an edit. */
  async recomputeContentSize(projectId: string): Promise<ContentSizeBreakdown> {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { updatedAt: true },
    });
    const file = await this.fetchLastVersion(projectId);
    const contentSize = computeContentSize(await buffer(file.body));
    await this.storeContentSize(projectId, contentSize, project);
    return contentSize;
  }

  /** Returns the stored breakdown, computing it from the latest save if missing. */
  async getContentSize(projectId: string): Promise<ProjectSize> {
    const project = await this.projectService.requireProject(projectId, { contentSize: true });

    const contentSize = isContentSizeBreakdown(project.contentSize)
      ? project.contentSize
      : await this.recomputeContentSize(projectId);

    return {
      projectId,
      contentSize,
      maxContentBytes: PROJECT_CONTENT_MAX_BYTES,
      withinBudget: contentSize.total <= PROJECT_CONTENT_MAX_BYTES,
    };
  }

  /**
   * Recomputes the size of the latest save and rejects it with a 413 when it
   * exceeds the budget. Returns the release file so callers upload the exact
   * bytes that were measured, and those bytes.
   */
  private async assertWithinBudget(
    projectId: string,
  ): Promise<{ file: DownloadedFile; bytes: Buffer }> {
    const file = await this.fetchLastVersion(projectId);
    const bytes = await buffer(file.body);
    const contentSize = computeContentSize(bytes);
    await this.storeContentSize(projectId, contentSize);

    if (contentSize.total > PROJECT_CONTENT_MAX_BYTES) {
      throw new ProjectTooLargeException(contentSize, PROJECT_CONTENT_MAX_BYTES);
    }

    return {
      file: {
        body: Readable.from(bytes),
        contentType: file.contentType ?? 'application/octet-stream',
        contentLength: bytes.byteLength,
      },
      bytes,
    };
  }

  /** Projects whose size breakdown has never been computed (oldest first). */
  async findProjectsWithoutContentSize(limit: number): Promise<string[]> {
    const projects = await this.prisma.project.findMany({
      where: { contentSizeTotal: null },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    return projects.map((project) => project.id);
  }

  /** Saving under a name that exists rewrites that version, so only a new name can pass the cap. */
  private async writeCheckpoint(
    projectId: string,
    name: string,
    file: DownloadedFile,
    existing: ProjectSave[],
  ): Promise<void> {
    await this.s3Service.uploadFile({
      file,
      keyName: projectKeys.checkpoint(projectId, name),
      contentType: GAME_CONTENT_TYPE,
    });
    if (!existing.some((checkpoint) => checkpoint.name === name)) {
      await this.keepWithinCap(projectId);
    }
  }

  /** Names the game as it was last saved. */
  async checkpoint(projectId: string, rawName: string): Promise<void> {
    const name = keyName(rawName);
    const existing = await this.listCheckpoints(projectId);
    await this.writeCheckpoint(projectId, name, await this.fetchLastVersion(projectId), existing);
  }

  async removeCheckpoint(projectId: string, checkpoint: string): Promise<void> {
    await this.s3Service.deleteFile({
      key: projectKeys.checkpoint(projectId, keyName(checkpoint)),
    });
  }

  /**
   * Uploads the latest save as the release and only then marks the row, so a row never says
   * published while the hub has nothing to serve.
   */
  private async writeRelease(
    projectId: string,
    snapshot: ReleaseSnapshot,
    actorUserId: string,
  ): Promise<void> {
    const { file, bytes } = await this.assertWithinBudget(projectId);
    const contentHash = releaseContentHash(bytes, snapshot);
    const releaseKey = projectKeys.release(projectId);
    await this.s3Service.uploadFile({
      file: file,
      keyName: releaseKey,
      cacheControl: RELEASE_CACHE_CONTROL,
      contentType: GAME_CONTENT_TYPE,
    });
    await this.s3Service.setObjectPublicRead(releaseKey);

    let released: AnalyticsFactType | null = null;
    await this.prisma.$transaction(async (tx) => {
      const before = await lockReleaseState(tx, projectId);
      // Hidden between the check of the caller and this lock: the release just uploaded must not
      // stay where the edge serves it.
      if (before.hidden) {
        await this.s3Service.deleteFile({ key: releaseKey });
        throw new ProjectHiddenException();
      }
      const type = !before.published
        ? AnalyticsFactType.RELEASE_PUBLISHED
        : before.contentHash !== contentHash
          ? AnalyticsFactType.RELEASE_UPDATED
          : null;
      const revision = type ? before.revision + 1 : before.revision;
      released = type;

      const publishedAt = new Date();
      await tx.project.update({
        where: { id: projectId },
        data: {
          publishedAt,
          publishedName: snapshot.name,
          publishedShortDesc: snapshot.shortDesc,
          publishedLongDesc: snapshot.longDesc,
          publishedTags: snapshot.tags,
          releaseRevision: revision,
          releaseContentHash: contentHash,
        },
      });
      await tx.project.updateMany({
        where: { id: projectId, firstPublishedAt: null },
        data: { firstPublishedAt: publishedAt },
      });
      if (type) {
        await this.facts.record(tx, {
          type,
          dedupeKey: releaseFactKey(projectId, revision),
          actorUserId,
          projectId,
        });
      }
    });
    this.eventEmitter.emit(PROJECT_CHANGED, new ProjectChangedEvent(projectId));

    // The history names each release once it has gone out, and only one that changed something: a
    // version named for a release that did not happen is worse than none. It holds the bytes that
    // were released, not the newest save, which an edit may already have moved on. The release is
    // out by now, so failing to name it is said in the log and not to the author as a failed publish.
    // The number is read and written under the row lock, or two releases racing would both take it.
    if (released) {
      try {
        await this.prisma.$transaction(
          async (tx) => {
            await lockReleaseState(tx, projectId);
            const existing = await this.listCheckpoints(projectId);
            const numbers = existing.map((checkpoint) =>
              Number(RELEASE_VERSION.exec(checkpoint.name)?.[1] ?? 0),
            );
            await this.writeCheckpoint(
              projectId,
              `release ${Math.max(0, ...numbers) + 1}`,
              { ...file, body: Readable.from(bytes) },
              existing,
            );
          },
          // The lock is held across an upload, longer than the default five seconds allow.
          { timeout: 30_000 },
        );
      } catch (error) {
        this.logger.error(
          `Project ${projectId} was released, but its release version was not saved`,
          error,
        );
      }
    }
  }

  async publish(projectId: string, actorUserId: string): Promise<void> {
    const project = await this.projectService.requireProject(projectId, {
      hiddenAt: true,
      name: true,
      shortDesc: true,
      longDesc: true,
      tags: true,
    });
    if (project.hiddenAt) {
      throw new ProjectHiddenException();
    }

    await this.writeRelease(projectId, project, actorUserId);
  }

  async unpublish(projectId: string, actorUserId: string): Promise<void> {
    // The row first: a blob nobody points at is harmless, a row pointing at a deleted blob is not.
    await this.prisma.$transaction(async (tx) => {
      const before = await lockReleaseState(tx, projectId);
      // Its release is held out of reach for a restore to put back: unpublishing now would strand it.
      if (before.hidden) {
        throw new ProjectHiddenException();
      }
      const revision = before.published ? before.revision + 1 : before.revision;

      await tx.project.update({
        where: { id: projectId },
        data: { publishedAt: null, releaseRevision: revision },
      });
      if (before.published) {
        await this.facts.record(tx, {
          type: AnalyticsFactType.RELEASE_UNPUBLISHED,
          dedupeKey: releaseFactKey(projectId, revision),
          actorUserId,
          projectId,
        });
      }
    });
    this.eventEmitter.emit(PROJECT_CHANGED, new ProjectChangedEvent(projectId));

    await this.s3Service.deleteFile({ key: projectKeys.release(projectId) });
  }

  async updateRelease(projectId: string, actorUserId: string): Promise<void> {
    const project = await this.projectService.requireProject(projectId, {
      publishedAt: true,
      hiddenAt: true,
      name: true,
      shortDesc: true,
      longDesc: true,
      tags: true,
    });

    if (!project.publishedAt) {
      throw new ProjectNotPublishedException(projectId);
    }
    if (project.hiddenAt) {
      throw new ProjectHiddenException();
    }

    await this.writeRelease(projectId, project, actorUserId);
  }

  /**
   * Removes one autosave, or throws NotFoundException when the project holds no save of that name.
   */
  async deleteVersion(projectId: string, version: string): Promise<void> {
    const name = keyName(version);

    const existing = await this.listVersions(projectId);

    if (!existing.some((save) => save.name === name)) {
      throw new NotFoundException(`Version ${name} not found for project ${projectId}`);
    }

    await this.s3Service.deleteFile({ key: projectKeys.save(projectId, name) });
  }

  async fetchSavedVersion(projectId: string, version: string): Promise<DownloadedFile> {
    return this.s3Service.downloadFile({
      key: projectKeys.save(projectId, keyName(version)),
    });
  }

  async fetchCheckpoint(projectId: string, checkpoint: string): Promise<DownloadedFile> {
    return this.s3Service.downloadFile({
      key: projectKeys.checkpoint(projectId, keyName(checkpoint)),
    });
  }

  /** The versioned CDN URL of the release blob, or null when none is stored. */
  async releaseUrl(projectId: string): Promise<string | null> {
    await this.refuseHidden(projectId);
    const key = projectKeys.release(projectId);
    const head = await this.s3Service.getFileMetadataOrNull(key);

    return head ? versionedUrl(this.edgeService.getCDNUrl(key), head.ETag) : null;
  }

  async fetchReleaseContent(projectId: string): Promise<DownloadedFile> {
    await this.refuseHidden(projectId);
    return this.s3Service.downloadFile({ key: projectKeys.release(projectId) });
  }

  /**
   * The released build wherever it sits, served or withheld, for staff reviewing the game. Null
   * when the game has no release. Never behind a public route: this is the one reader that does
   * not refuse a withheld game.
   */
  async fetchReleaseForReview(projectId: string): Promise<DownloadedFile | null> {
    for (const key of [projectKeys.release(projectId), projectKeys.withheldRelease(projectId)]) {
      if (await this.s3Service.fileExists(key)) {
        return this.s3Service.downloadFile({ key });
      }
    }
    return null;
  }

  /** A game that does not exist is left to answer as a missing file does. */
  private async refuseHidden(projectId: string): Promise<void> {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { hiddenAt: true },
    });
    if (project?.hiddenAt) {
      throw new ProjectHiddenException();
    }
  }

  /** Copies one object when it exists, and says whether it did. */
  private async copy(
    from: string,
    target: { key: string; cacheControl?: string; contentType?: string; publicRead?: boolean },
  ): Promise<boolean> {
    if (!(await this.s3Service.fileExists(from))) {
      return false;
    }
    await this.s3Service.uploadFile({
      file: await this.s3Service.downloadFile({ key: from }),
      keyName: target.key,
      ...(target.cacheControl ? { cacheControl: target.cacheControl } : {}),
      ...(target.contentType ? { contentType: target.contentType } : {}),
    });
    if (target.publicRead) {
      await this.s3Service.setObjectPublicRead(target.key);
    }
    return true;
  }

  /**
   * Withholding a game is three steps a caller runs in this order around its own transaction: copy
   * what the edge serves to keys it does not serve, mark the row, then remove the served copies.
   * A failure between two steps leaves a copy too many and never a game without its release.
   */
  async copyToWithheld(projectId: string): Promise<void> {
    await this.copy(projectKeys.release(projectId), {
      key: projectKeys.withheldRelease(projectId),
      contentType: GAME_CONTENT_TYPE,
    });
    await this.copy(projectKeys.cover(projectId), { key: projectKeys.withheldCover(projectId) });
    await this.copy(projectKeys.clip(projectId), { key: projectKeys.withheldClip(projectId) });
  }

  async removeServedCopies(projectId: string): Promise<void> {
    await this.s3Service.deleteFile({ key: projectKeys.release(projectId) });
    await this.s3Service.deleteFile({ key: projectKeys.cover(projectId) });
    await this.s3Service.deleteFile({ key: projectKeys.clip(projectId) });
  }

  /**
   * The reverse, in the same three steps. Answers the address of the cover and the version of the
   * clip it put back, if any: the row names neither while the game is withheld.
   */
  async copyFromWithheld(
    projectId: string,
  ): Promise<{ coverUrl: string | null; clipVersion: string | null }> {
    await this.copy(projectKeys.withheldRelease(projectId), {
      key: projectKeys.release(projectId),
      cacheControl: RELEASE_CACHE_CONTROL,
      contentType: GAME_CONTENT_TYPE,
      publicRead: true,
    });
    const cover = projectKeys.cover(projectId);
    const restored = await this.copy(projectKeys.withheldCover(projectId), {
      key: cover,
      cacheControl: 'no-cache',
      publicRead: true,
    });
    const clip = projectKeys.clip(projectId);
    const clipRestored = await this.copy(projectKeys.withheldClip(projectId), {
      key: clip,
      cacheControl: 'no-cache',
      publicRead: true,
    });

    return {
      coverUrl: restored ? this.edgeService.getCDNUrl(cover) : null,
      // The version is all the row keeps of a clip: when the store gives none, the time stands in,
      // or the clip just put back would read as absent.
      clipVersion: clipRestored
        ? ((await this.s3Service.getFileMetadataOrNull(clip))?.ETag ?? Date.now().toString())
        : null,
    };
  }

  async removeWithheldCopies(projectId: string): Promise<void> {
    await this.s3Service.deleteFile({ key: projectKeys.withheldRelease(projectId) });
    await this.s3Service.deleteFile({ key: projectKeys.withheldCover(projectId) });
    await this.s3Service.deleteFile({ key: projectKeys.withheldClip(projectId) });
  }
}
