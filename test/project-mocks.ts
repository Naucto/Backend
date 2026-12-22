import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { MonetizationType, Prisma, ProjectStatus } from '@prisma/client';
import { Readable } from 'stream';

import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { AnalyticsFactService } from '../src/routes/analytics/analytics-fact.service';
import { HubService } from '../src/routes/project/hub.service';
import { ProjectService } from '../src/routes/project/project.service';
import { ProjectContentService } from '../src/routes/project/project-content.service';
import { COLLABORATOR_SELECT, CREATOR_SELECT } from '../src/routes/project/project-select';
import { EdgeService } from '../src/routes/s3/edge.service';
import { S3Service } from '../src/routes/s3/s3.service';
import { WorkSessionService } from '../src/routes/work-session/work-session.service';
import { BlocksService } from '../src/visibility/blocks.service';
import { VisibilityService } from '../src/visibility/visibility.service';
import { uuidOf } from './uuid';

type ProjectWithPeople = Prisma.ProjectGetPayload<{
  include: {
    creator: { select: typeof CREATOR_SELECT };
    collaborators: { select: typeof COLLABORATOR_SELECT };
  };
}>;

/** A draft nobody has released; a test overrides only the fields its case is about. */
export const aProject = (overrides: Partial<ProjectWithPeople> = {}): ProjectWithPeople => ({
  id: uuidOf(1),
  legacyId: null,
  name: 'Project A',
  shortDesc: 'Short A',
  longDesc: 'Long A',
  tags: ['Action'],
  publishedName: null,
  publishedShortDesc: null,
  publishedLongDesc: null,
  publishedTags: [],
  aiCategories: [],
  status: ProjectStatus.IN_PROGRESS,
  iconUrl: null,
  coverVersion: null,
  clipVersion: null,
  diskColor: null,
  diskFinish: null,
  diskColor2: null,
  diskGradDir: null,
  monetization: MonetizationType.NONE,
  price: 0,
  createdAt: new Date(),
  userId: uuidOf(1),
  viewCount: 0,
  uniquePlayers: 0,
  likes: 0,
  updatedAt: new Date(),
  publishedAt: null,
  hiddenAt: null,
  firstPublishedAt: null,
  releaseRevision: 0,
  releaseContentHash: null,
  forkedFromId: null,
  contentBytes: null,
  creator: { id: uuidOf(42), username: 'creatorUser' },
  collaborators: [{ id: uuidOf(1), username: 'user1' }],
  ...overrides,
});

export const draft = aProject();
export const released = aProject({
  id: uuidOf(2),
  name: 'Project B',
  shortDesc: 'Short B',
  longDesc: 'Long B',
  tags: ['Shooter', 'Adventure'],
  publishedName: 'Project B',
  publishedShortDesc: 'Short B',
  publishedLongDesc: 'Long B',
  publishedTags: ['Shooter', 'Adventure'],
  publishedAt: new Date(),
  viewCount: 42,
  likes: 187,
});

export const knownError = (code: string): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError(code, { code, clientVersion: 'test' });

/** A saved game document of `bytes` bytes: the Backend never reads inside one. */
export const gameBlob = (bytes: number): Buffer => Buffer.alloc(bytes, 1);

/** The release state a release change reads under its row lock. */
export interface ReleaseStateRow {
  publishedAt: Date | null;
  hiddenAt?: Date | null;
  releaseContentHash: string | null;
  releaseRevision: number;
}

/** The stores the three project services stand on, mocked, and the services built over them. */
export class ProjectMocks {
  /** The client an interactive `$transaction` callback receives, kept apart so a test can tell the two. */
  readonly txMock = {
    // The row lock of a release change; an unpublished project by default.
    $queryRaw: jest.fn(
      (): Promise<ReleaseStateRow[]> =>
        Promise.resolve([{ publishedAt: null, releaseContentHash: null, releaseRevision: 0 }]),
    ),
    $executeRaw: jest.fn(),
    like: {
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
    project: {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
    },
    gameSession: {
      deleteMany: jest.fn(),
    },
    workSession: {
      deleteMany: jest.fn(),
    },
    releaseView: {
      count: jest.fn(),
      createMany: jest.fn(),
    },
    analyticsVisitor: {
      findUnique: jest.fn(),
    },
    analyticsVisitorTombstone: {
      findUnique: jest.fn(),
    },
  };

  readonly prismaMock = {
    releaseView: {
      count: jest.fn(),
      create: jest.fn(),
    },
    project: {
      aggregate: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
    },
    like: {
      create: jest.fn(),
      deleteMany: jest.fn(),
      findUnique: jest.fn(),
    },
    comment: {
      groupBy: jest.fn(),
    },
    workSession: {
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    gameSession: {
      deleteMany: jest.fn(),
    },
    tx: this.txMock,
    $transaction: jest.fn(
      (arg: Array<Promise<unknown>> | ((tx: ProjectMocks['txMock']) => unknown)) =>
        Array.isArray(arg) ? Promise.all(arg) : arg(this.txMock),
    ),
  };

  readonly s3ServiceMock = {
    deleteFile: jest.fn(),
    listObjects: jest.fn(),
    deleteFiles: jest.fn(),
    downloadFile: jest.fn(),
    uploadFile: jest.fn(),
    fileExists: jest.fn(),
    getFileMetadataOrNull: jest.fn(),
    setObjectPublicRead: jest.fn(),
  };

  readonly edgeMock = {
    getCDNUrl: jest.fn((key: string) => `https://cdn.test/${key}`),
  };

  /** Nobody has blocked anybody, unless a test says otherwise. */
  readonly visibilityMock = {
    unawareMembersOf: jest.fn().mockResolvedValue([]),
    visibleAmong: jest.fn((_viewerId: string, ids: string[]) => Promise.resolve(new Set(ids))),
  };

  readonly blocksMock = { noteAddition: jest.fn() };

  readonly notificationsMock = {
    notifyBestEffort: jest.fn(),
  };

  readonly workSessionsMock = {
    evict: jest.fn().mockResolvedValue(undefined),
  };

  readonly factsMock = {
    record: jest.fn(),
  };

  readonly eventEmitterMock = {
    emit: jest.fn(),
  };

  readonly mockLastVersion = (blob: Buffer): void => {
    this.s3ServiceMock.listObjects.mockResolvedValue([
      { Key: `save/${uuidOf(1)}/100`, LastModified: new Date(100) },
    ]);
    this.s3ServiceMock.downloadFile.mockResolvedValue({
      body: Readable.from(blob),
      contentType: 'application/octet-stream',
      contentLength: blob.byteLength,
    });
  };

  /** A project whose latest save holds `blob`, and a store that accepts its release. */
  readonly mockPublishable = (blob: Buffer): void => {
    this.prismaMock.project.findUnique.mockResolvedValue({
      name: 'Small',
      shortDesc: '',
      longDesc: null,
      tags: [],
    });
    this.prismaMock.project.update.mockResolvedValue({});
    this.txMock.project.update.mockResolvedValue({});
    this.s3ServiceMock.uploadFile.mockResolvedValue(undefined);
    this.s3ServiceMock.setObjectPublicRead.mockResolvedValue(undefined);
    this.mockLastVersion(blob);
  };

  async compile(): Promise<TestingModule> {
    return Test.createTestingModule({
      providers: [
        ProjectService,
        ProjectContentService,
        HubService,
        { provide: VisibilityService, useValue: this.visibilityMock },
        { provide: BlocksService, useValue: this.blocksMock },
        { provide: PrismaService, useValue: this.prismaMock },
        { provide: S3Service, useValue: this.s3ServiceMock },
        { provide: EdgeService, useValue: this.edgeMock },
        { provide: NotificationsService, useValue: this.notificationsMock },
        { provide: WorkSessionService, useValue: this.workSessionsMock },
        { provide: AnalyticsFactService, useValue: this.factsMock },
        { provide: EventEmitter2, useValue: this.eventEmitterMock },
      ],
    }).compile();
  }
}
