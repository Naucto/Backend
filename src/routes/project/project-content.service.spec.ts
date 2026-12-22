import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TestingModule } from '@nestjs/testing';
import { Readable } from 'stream';

import { withEnv } from '../../../test/env';
import { aProject, gameBlob, ProjectMocks } from '../../../test/project-mocks';
import { uuidOf } from '../../../test/uuid';
import { PROJECT_CHANGED, ProjectChangedEvent } from '../../common/domain-events';
import { PrismaService } from '../../prisma/prisma.service';
import { BlocksService } from '../../visibility/blocks.service';
import { VisibilityService } from '../../visibility/visibility.service';
import { AnalyticsFactService } from '../analytics/analytics-fact.service';
import { EdgeService } from '../s3/edge.service';
import { S3Service } from '../s3/s3.service';
import { PROJECT_CONTENT_MAX_BYTES } from './content-size';
import {
  PROJECT_LONG_DESC_MAX_LENGTH,
  PROJECT_MAX_TAGS,
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_SHORT_DESC_MAX_LENGTH,
  PROJECT_TAG_MAX_LENGTH,
} from './dto/project-field-limits';
import {
  ProjectHiddenException,
  ProjectNotPublishedException,
  ProjectTooLargeException,
} from './project.error';
import { ProjectService } from './project.service';
import { ProjectContentService } from './project-content.service';

describe('ProjectContentService', () => {
  let service: ProjectContentService;
  let projectService: ProjectService;

  const mocks = new ProjectMocks();
  const {
    prismaMock,
    txMock,
    factsMock,
    s3ServiceMock,
    edgeMock,
    mockLastVersion,
    mockPublishable,
    eventEmitterMock,
  } = mocks;

  beforeEach(async () => {
    withEnv({
      JWT_SECRET: 'jwt-secret',
      S3_MAX_VERSIONS: '5',
      S3_AUTO_HISTORY_DELAY: '10',
    });

    const module: TestingModule = await mocks.compile();
    service = module.get<ProjectContentService>(ProjectContentService);
    projectService = module.get<ProjectService>(ProjectService);

    jest.clearAllMocks();
  });

  describe('configuration', () => {
    const RELEVANT_KEYS = ['S3_MAX_VERSIONS', 'S3_AUTO_HISTORY_DELAY', 'JWT_SECRET'] as const;

    const serviceWith = (
      env: Partial<Record<(typeof RELEVANT_KEYS)[number], string>>,
    ): ProjectContentService => {
      withEnv(Object.fromEntries(RELEVANT_KEYS.map((key) => [key, env[key]])));

      const projectService = new ProjectService(
        prismaMock as unknown as PrismaService,
        s3ServiceMock as unknown as S3Service,
        edgeMock as unknown as EdgeService,
        {} as ModuleRef,
        {} as AnalyticsFactService,
        {} as EventEmitter2,
        {} as VisibilityService,
        {} as BlocksService,
      );

      return new ProjectContentService(
        prismaMock as unknown as PrismaService,
        s3ServiceMock as unknown as S3Service,
        edgeMock as unknown as EdgeService,
        projectService,
        {} as AnalyticsFactService,
        {} as EventEmitter2,
      );
    };
    const blank = {
      S3_MAX_VERSIONS: '',
      S3_AUTO_HISTORY_DELAY: '',
      JWT_SECRET: 'jwt-secret',
    };

    it('falls back to the defaults for values the environment leaves blank', () => {
      expect(serviceWith(blank).getLimits()).toMatchObject({ maxVersions: 24 });
    });

    it('keeps an autosave slot open for the default window when the delay is blank', async () => {
      const newest = Date.now() - 30_000;
      s3ServiceMock.listObjects.mockResolvedValue([
        { Key: `save/${uuidOf(1)}/${newest}`, LastModified: new Date(newest) },
      ]);
      prismaMock.workSession.updateMany.mockResolvedValue({ count: 1 });
      s3ServiceMock.uploadFile.mockResolvedValue(undefined);

      await serviceWith(blank).save(uuidOf(1), {
        originalname: 'game.bin',
      } as Express.Multer.File);

      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `save/${uuidOf(1)}/${newest}` }),
      );
    });
  });

  /**
   * Autosaves made `ages` ms ago, and named versions made in the order given, held in a store the
   * uploads and deletes of the test change. Answers what the store holds.
   */
  const history = (ages: number[], named: string[] = []): (() => string[]) => {
    const stored = new Map<string, Date>([
      ...ages.map((age): [string, Date] => {
        const at = Date.now() - age;
        return [`save/${uuidOf(1)}/${at}`, new Date(at)];
      }),
      ...named.map((name, i): [string, Date] => [
        `checkpoint/${uuidOf(1)}/${name}`,
        new Date(1_000 + i),
      ]),
    ]);
    s3ServiceMock.listObjects.mockImplementation(({ prefix }: { prefix: string }) =>
      Promise.resolve(
        [...stored]
          .filter(([key]) => key.startsWith(prefix))
          .map(([Key, LastModified]) => ({ Key, LastModified })),
      ),
    );
    s3ServiceMock.uploadFile.mockImplementation(({ keyName }: { keyName: string }) => {
      stored.set(keyName, new Date());
      return Promise.resolve(undefined);
    });
    s3ServiceMock.deleteFile.mockImplementation(({ key }: { key: string }) => {
      stored.delete(key);
      return Promise.resolve(undefined);
    });
    return () => [...stored.keys()];
  };

  describe('save', () => {
    const file = { originalname: 'game.bin', size: 4 } as Express.Multer.File;
    const saves = (ages: number[]): void => {
      history(ages);
    };

    beforeEach(() => {
      prismaMock.workSession.updateMany.mockResolvedValue({ count: 1 });
      s3ServiceMock.uploadFile.mockResolvedValue(undefined);
      s3ServiceMock.deleteFile.mockResolvedValue(undefined);
    });

    it('rewrites the open slot while the window lasts', async () => {
      saves([30_000, 700_000, 1_400_000, 2_100_000, 2_800_000]);
      const newest = (await service.listVersions(uuidOf(1)))[0]!.name;

      await service.save(uuidOf(1), file);

      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `save/${uuidOf(1)}/${newest}` }),
      );
    });

    it('opens a new slot past the window and lets the oldest go', async () => {
      saves([660_000, 1_400_000, 2_100_000, 2_800_000, 3_500_000]);
      const listed = await service.listVersions(uuidOf(1));
      const oldest = listed[listed.length - 1]!.name;

      await service.save(uuidOf(1), file);

      expect(s3ServiceMock.deleteFile).toHaveBeenCalledTimes(1);
      expect(s3ServiceMock.deleteFile).toHaveBeenCalledWith({
        key: `save/${uuidOf(1)}/${oldest}`,
      });
      const key = s3ServiceMock.uploadFile.mock.calls[0]![0]!.keyName as string;
      expect(key).not.toBe(`save/${uuidOf(1)}/${oldest}`);
      expect(Number(key.split('/').pop())).toBeGreaterThan(Date.now() - 1000);
    });

    it('prunes everything beyond the slots it keeps', async () => {
      saves([660_000, 1e6, 2e6, 3e6, 4e6, 5e6, 6e6]);

      await service.save(uuidOf(1), file);

      expect(s3ServiceMock.deleteFile).toHaveBeenCalledTimes(3);
    });

    it('never lets the newest autosave go, whatever the cap', async () => {
      Object.assign(service, { maxVersions: 1 });
      const stored = history([660_000]);

      await service.save(uuidOf(1), file);

      const written = s3ServiceMock.uploadFile.mock.calls[0]![0]!.keyName as string;
      expect(stored()).toEqual([written]);
    });

    it('counts named versions against the same cap, and lets an older autosave go first', async () => {
      history([660_000, 1_400_000], ['alpha', 'beta']);
      Object.assign(service, { maxVersions: 4 });
      const oldest = (await service.listVersions(uuidOf(1))).sort(
        (a, b) => Number(a.name) - Number(b.name),
      )[0]!.name;

      await service.save(uuidOf(1), file);

      expect(s3ServiceMock.deleteFile).toHaveBeenCalledTimes(1);
      expect(s3ServiceMock.deleteFile).toHaveBeenCalledWith({ key: `save/${uuidOf(1)}/${oldest}` });
    });

    it('lets the oldest named version go once only the newest autosave is left', async () => {
      history([660_000], ['alpha', 'beta']);
      Object.assign(service, { maxVersions: 2 });
      const older = (await service.listVersions(uuidOf(1)))[0]!.name;

      await service.save(uuidOf(1), file);

      expect(s3ServiceMock.deleteFile.mock.calls.map(([{ key }]) => key)).toEqual([
        `save/${uuidOf(1)}/${older}`,
        `checkpoint/${uuidOf(1)}/alpha`,
      ]);
    });

    it('keeps the whole history when the new slot cannot be stored', async () => {
      Object.assign(service, { maxVersions: 24 });
      const stored = history(Array.from({ length: 24 }, (_, i) => 660_000 + i * 700_000));
      const before = stored();
      s3ServiceMock.uploadFile.mockRejectedValue(new Error('storage down'));

      await expect(service.save(uuidOf(1), file)).rejects.toThrow('storage down');

      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
      expect(stored()).toEqual(before);
    });

    it('starts the first slot on an empty history', async () => {
      saves([]);

      await service.save(uuidOf(1), file);

      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledTimes(1);
    });

    it('records the save on the work session in one statement, open or not', async () => {
      saves([]);
      prismaMock.workSession.updateMany.mockResolvedValue({ count: 0 });

      await service.save(uuidOf(1), file);

      expect(prismaMock.workSession.updateMany).toHaveBeenCalledWith({
        where: { projectId: uuidOf(1) },
        data: { lastSaveAt: expect.any(Date) },
      });
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledTimes(1);
    });

    it('stores a save as bytes, whatever type its uploader declared and whatever it holds', async () => {
      saves([]);
      const page = Buffer.from('<html><script>alert(1)</script></html>');

      await service.save(uuidOf(1), {
        ...file,
        mimetype: 'text/html',
        buffer: page,
        size: page.byteLength,
      });

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ contentType: 'application/octet-stream' }),
      );
    });
  });

  describe('copyReleaseToSave', () => {
    it('stores the copy as bytes, whatever type the release was kept as', async () => {
      s3ServiceMock.downloadFile.mockResolvedValue({
        body: Readable.from('x'),
        contentType: 'text/html',
        contentLength: 1,
      });
      s3ServiceMock.uploadFile.mockResolvedValue(undefined);

      await service.copyReleaseToSave(uuidOf(2), uuidOf(1));

      expect(s3ServiceMock.downloadFile).toHaveBeenCalledWith({ key: `release/${uuidOf(2)}` });
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          keyName: expect.stringMatching(new RegExp(`^save/${uuidOf(1)}/\\d+$`)),
          contentType: 'application/octet-stream',
        }),
      );
    });
  });

  describe('import', () => {
    const IMPORTER = uuidOf(9);
    const imported = aProject({ id: uuidOf(60), userId: IMPORTER });
    const document = {
      originalname: 'snake.ncto',
      buffer: gameBlob(64),
      size: 64,
    } as Express.Multer.File;

    beforeEach(() => {
      prismaMock.user.findUnique.mockResolvedValue({ id: IMPORTER });
      prismaMock.project.create.mockResolvedValue(imported);
      prismaMock.project.update.mockResolvedValue({});
      prismaMock.workSession.updateMany.mockResolvedValue({ count: 0 });
      s3ServiceMock.listObjects.mockResolvedValue([]);
      s3ServiceMock.uploadFile.mockResolvedValue(undefined);
    });

    it('creates a draft of the importer whose first save is the document as sent', async () => {
      await expect(service.import(IMPORTER, { name: 'Snake' }, document)).resolves.toBe(imported);

      expect(prismaMock.project.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: 'Snake',
            shortDesc: '',
            longDesc: null,
            tags: [],
            creator: { connect: { id: IMPORTER } },
            collaborators: { connect: [{ id: IMPORTER }] },
          }),
        }),
      );
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          file: document,
          keyName: expect.stringMatching(new RegExp(`^save/${uuidOf(60)}/\\d+$`)),
          contentType: 'application/octet-stream',
        }),
      );
      expect(prismaMock.project.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: uuidOf(60) }, data: { contentBytes: 64 } }),
      );
      expect(factsMock.record).toHaveBeenCalledWith(
        txMock,
        expect.objectContaining({ projectId: uuidOf(60), actorUserId: IMPORTER }),
      );
    });

    it('fits the texts of the file to the limits of a project rather than refusing them', async () => {
      const tags = [
        ' Arcade ',
        'arcade',
        '',
        'x'.repeat(PROJECT_TAG_MAX_LENGTH + 10),
        ...Array.from({ length: 20 }, (_, i) => `t${i}`),
      ];

      await service.import(
        IMPORTER,
        {
          name: 'n'.repeat(PROJECT_NAME_MAX_LENGTH + 10),
          shortDesc: 's'.repeat(PROJECT_SHORT_DESC_MAX_LENGTH + 10),
          longDesc: 'l'.repeat(PROJECT_LONG_DESC_MAX_LENGTH + 10),
          tags,
        },
        document,
      );

      const { data } = prismaMock.project.create.mock.calls[0]![0] as {
        data: { name: string; shortDesc: string; longDesc: string; tags: string[] };
      };
      expect(data.name).toBe('n'.repeat(PROJECT_NAME_MAX_LENGTH));
      expect(data.shortDesc).toBe('s'.repeat(PROJECT_SHORT_DESC_MAX_LENGTH));
      expect(data.longDesc).toBe('l'.repeat(PROJECT_LONG_DESC_MAX_LENGTH));
      expect(data.tags[0]).toBe('Arcade');
      expect(data.tags).not.toContain('arcade');
      expect(data.tags[1]).toBe('x'.repeat(PROJECT_TAG_MAX_LENGTH));
      expect(data.tags.length).toBeLessThanOrEqual(PROJECT_MAX_TAGS);
    });

    it('deletes the draft again when its document is not stored, and says why', async () => {
      const failure = new Error('store down');
      s3ServiceMock.uploadFile.mockRejectedValue(failure);
      const remove = jest.spyOn(projectService, 'remove').mockResolvedValue(undefined);

      await expect(service.import(IMPORTER, { name: 'Snake' }, document)).rejects.toBe(failure);

      expect(remove).toHaveBeenCalledWith(uuidOf(60));
      expect(factsMock.record).not.toHaveBeenCalled();
    });

    it('creates nothing for an account that is gone', async () => {
      prismaMock.user.findUnique.mockResolvedValue(null);

      await expect(service.import(IMPORTER, { name: 'Snake' }, document)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prismaMock.project.create).not.toHaveBeenCalled();
    });
  });

  describe('checkpoint', () => {
    const named = (names: string[]): void => {
      history([], names);
    };

    beforeEach(() => {
      jest.spyOn(service, 'fetchLastVersion').mockResolvedValue({
        body: Readable.from([]),
        contentType: 'application/octet-stream',
        contentLength: 0,
      });
      s3ServiceMock.uploadFile.mockResolvedValue(undefined);
    });

    it('makes room for a new name at the cap rather than refusing it', async () => {
      named(['a', 'b', 'c', 'd', 'e']);
      s3ServiceMock.deleteFile.mockResolvedValue(undefined);

      await service.checkpoint(uuidOf(1), 'f');

      expect(s3ServiceMock.deleteFile).toHaveBeenCalledWith({ key: `checkpoint/${uuidOf(1)}/a` });
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `checkpoint/${uuidOf(1)}/f` }),
      );
    });

    it('keeps every version, named ones included, when the new name cannot be stored', async () => {
      Object.assign(service, { maxVersions: 24 });
      const stored = history(
        [660_000],
        Array.from({ length: 23 }, (_, i) => `v${i}`),
      );
      const before = stored();
      s3ServiceMock.uploadFile.mockRejectedValue(new Error('storage down'));

      await expect(service.checkpoint(uuidOf(1), 'next')).rejects.toThrow('storage down');

      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
      expect(stored()).toEqual(before);
    });

    it('rewrites a name that exists at the cap without letting anything go', async () => {
      named(['a', 'b', 'c', 'd', 'e']);

      await service.checkpoint(uuidOf(1), ' c ');

      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `checkpoint/${uuidOf(1)}/c` }),
      );
    });

    it("refuses a name that could leave the project's prefix", async () => {
      named([]);

      await expect(service.checkpoint(uuidOf(1), '../x')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(s3ServiceMock.listObjects).not.toHaveBeenCalled();
    });
  });

  describe('deleteVersion', () => {
    it('should delete an existing autosave', async () => {
      s3ServiceMock.listObjects.mockResolvedValue([
        { Key: `save/${uuidOf(1)}/1742901234567`, LastModified: new Date() },
      ]);
      s3ServiceMock.deleteFile.mockResolvedValue(undefined);

      await service.deleteVersion(uuidOf(1), '1742901234567');

      expect(s3ServiceMock.deleteFile).toHaveBeenCalledWith({
        key: `save/${uuidOf(1)}/1742901234567`,
      });
    });

    it('should refuse a name that could climb out of the project prefix', async () => {
      await expect(service.deleteVersion(uuidOf(1), `../release/${uuidOf(2)}`)).rejects.toThrow(
        BadRequestException,
      );
      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
    });

    it("should 404 rather than delete a key that is not one of this project's saves", async () => {
      s3ServiceMock.listObjects.mockResolvedValue([]);

      await expect(service.deleteVersion(uuidOf(1), '1742901234567')).rejects.toThrow(
        NotFoundException,
      );
      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
    });
  });

  describe('fetchSavedVersion', () => {
    it('should refuse a name that could climb out of the project prefix', async () => {
      await expect(
        service.fetchSavedVersion(uuidOf(1), `../../save/${uuidOf(7)}/1700000000000`),
      ).rejects.toThrow(BadRequestException);
      expect(s3ServiceMock.downloadFile).not.toHaveBeenCalled();
    });
  });

  describe('fetchLastVersion', () => {
    it('takes the newest save when two land in the same second, whatever the listing order', async () => {
      const sameSecond = new Date(5000);
      for (const keys of [
        [`save/${uuidOf(1)}/1000`, `save/${uuidOf(1)}/1500`],
        [`save/${uuidOf(1)}/1500`, `save/${uuidOf(1)}/1000`],
      ]) {
        s3ServiceMock.listObjects.mockResolvedValue(
          keys.map((Key) => ({ Key, LastModified: sameSecond })),
        );
        s3ServiceMock.downloadFile.mockResolvedValue({
          body: Readable.from([]),
          contentType: 'application/octet-stream',
          contentLength: 0,
        });

        await service.fetchLastVersion(uuidOf(1));

        expect(s3ServiceMock.downloadFile).toHaveBeenLastCalledWith({
          key: `save/${uuidOf(1)}/1500`,
        });
      }
    });
  });

  describe('content size budget', () => {
    it('exposes the limits', () => {
      expect(service.getLimits()).toEqual({
        maxContentBytes: PROJECT_CONTENT_MAX_BYTES,
        maxBlobBytes: 16 * 1024 * 1024,
        maxVersions: 5,
      });
    });

    it('caps a released game at 4 MiB of stored bytes', () => {
      expect(PROJECT_CONTENT_MAX_BYTES).toBe(4_194_304);
    });

    it('stores the size of the uploaded document when saving, whatever it holds', async () => {
      s3ServiceMock.listObjects.mockResolvedValue([]);
      prismaMock.workSession.updateMany.mockResolvedValue({ count: 0 });
      s3ServiceMock.uploadFile.mockResolvedValue(undefined);
      prismaMock.project.update.mockResolvedValue({});
      const blob = Buffer.from('not a document anyone here reads');

      await service.save(uuidOf(1), {
        buffer: blob,
        size: blob.byteLength,
      } as unknown as Express.Multer.File);

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledTimes(1);
      expect(prismaMock.project.update).toHaveBeenCalledWith({
        where: { id: uuidOf(1) },
        data: { contentBytes: blob.byteLength },
      });
    });

    it('keeps a save above the release cap rather than refusing it', async () => {
      s3ServiceMock.listObjects.mockResolvedValue([]);
      prismaMock.workSession.updateMany.mockResolvedValue({ count: 0 });
      s3ServiceMock.uploadFile.mockResolvedValue(undefined);
      prismaMock.project.update.mockResolvedValue({});

      await service.save(uuidOf(1), {
        size: PROJECT_CONTENT_MAX_BYTES + 1,
      } as unknown as Express.Multer.File);

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledTimes(1);
    });

    it('returns the stored size without touching S3', async () => {
      prismaMock.project.findUnique.mockResolvedValue({ contentBytes: 5 });

      const result = await service.getContentSize(uuidOf(1));

      expect(result).toEqual({
        projectId: uuidOf(1),
        contentBytes: 5,
        maxContentBytes: PROJECT_CONTENT_MAX_BYTES,
        withinBudget: true,
      });
      expect(s3ServiceMock.listObjects).not.toHaveBeenCalled();
      expect(s3ServiceMock.downloadFile).not.toHaveBeenCalled();
    });

    it('says a project over the cap is not within the budget', async () => {
      prismaMock.project.findUnique.mockResolvedValue({
        contentBytes: PROJECT_CONTENT_MAX_BYTES + 1,
      });

      const result = await service.getContentSize(uuidOf(1));

      expect(result.withinBudget).toBe(false);
    });

    it('reads the size of the latest save from the store when it is missing, without downloading it', async () => {
      prismaMock.project.findUnique.mockResolvedValue({ contentBytes: null });
      prismaMock.project.update.mockResolvedValue({});
      s3ServiceMock.listObjects.mockResolvedValue([
        { Key: `save/${uuidOf(1)}/100`, LastModified: new Date(100) },
        { Key: `save/${uuidOf(1)}/200`, LastModified: new Date(200) },
      ]);
      s3ServiceMock.getFileMetadataOrNull.mockResolvedValue({ ContentLength: 7 });

      const result = await service.getContentSize(uuidOf(1));

      expect(result.contentBytes).toBe(7);
      expect(s3ServiceMock.getFileMetadataOrNull).toHaveBeenCalledWith(`save/${uuidOf(1)}/200`);
      expect(s3ServiceMock.downloadFile).not.toHaveBeenCalled();
      expect(prismaMock.project.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ contentBytes: 7 }),
        }),
      );
    });

    it('sizes a project with no save at zero', async () => {
      prismaMock.project.findUnique.mockResolvedValue({ updatedAt: new Date() });
      prismaMock.project.update.mockResolvedValue({});
      s3ServiceMock.listObjects.mockResolvedValue([]);

      await expect(service.recomputeContentSize(uuidOf(1))).resolves.toBe(0);
      expect(s3ServiceMock.getFileMetadataOrNull).not.toHaveBeenCalled();
    });

    it('sizes a project without marking it as edited', async () => {
      const updatedAt = new Date('2026-01-01T00:00:00Z');
      prismaMock.project.findUnique.mockResolvedValue({ updatedAt });
      prismaMock.project.update.mockResolvedValue({});
      mockLastVersion(gameBlob(7));
      s3ServiceMock.getFileMetadataOrNull.mockResolvedValue({ ContentLength: 7 });

      await service.recomputeContentSize(uuidOf(1));

      expect(prismaMock.project.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ contentBytes: 7, updatedAt }),
        }),
      );
    });

    it('rejects publishing a project above the budget with a 413 that carries its bytes', async () => {
      mockPublishable(gameBlob(PROJECT_CONTENT_MAX_BYTES + 1));

      const refusal = service.publish(uuidOf(1), uuidOf(9));

      await expect(refusal).rejects.toBeInstanceOf(ProjectTooLargeException);
      await expect(refusal).rejects.toMatchObject({
        contentBytes: PROJECT_CONTENT_MAX_BYTES + 1,
        maxContentBytes: PROJECT_CONTENT_MAX_BYTES,
      });

      expect(txMock.project.update).not.toHaveBeenCalled();
      expect(factsMock.record).not.toHaveBeenCalled();
      expect(s3ServiceMock.uploadFile).not.toHaveBeenCalled();
    });

    it('publishes a project exactly at the budget', async () => {
      mockPublishable(gameBlob(PROJECT_CONTENT_MAX_BYTES));

      await service.publish(uuidOf(1), uuidOf(9));

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `release/${uuidOf(1)}` }),
      );
    });

    it('publishes a project within the budget, and marks the row only once the blob is up', async () => {
      mockPublishable(gameBlob(3));

      await service.publish(uuidOf(1), uuidOf(9));

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `release/${uuidOf(1)}` }),
      );
      const [marked] = txMock.project.update.mock.calls as unknown as Array<
        [{ data: Record<string, unknown> }]
      >;
      expect(marked?.[0].data).toHaveProperty('publishedAt');
      expect(marked?.[0].data).not.toHaveProperty('status');
      expect(s3ServiceMock.uploadFile.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.project.update.mock.invocationCallOrder[0]!,
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        PROJECT_CHANGED,
        new ProjectChangedEvent(uuidOf(1)),
      );
    });
  });

  describe('releases', () => {
    it('names the version it releases after the highest release before it', async () => {
      mockPublishable(gameBlob(3));
      const saved = s3ServiceMock.listObjects.getMockImplementation();
      s3ServiceMock.listObjects.mockImplementation((args: { prefix: string }) =>
        args.prefix.startsWith('checkpoint/')
          ? Promise.resolve(
              ['release 1', 'alpha', 'release 3'].map((name) => ({
                Key: `checkpoint/${uuidOf(1)}/${name}`,
                LastModified: new Date(),
              })),
            )
          : (saved?.(args) ??
            Promise.resolve([{ Key: `save/${uuidOf(1)}/100`, LastModified: new Date(100) }])),
      );

      await service.publish(uuidOf(1), uuidOf(9));

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `checkpoint/${uuidOf(1)}/release 4` }),
      );
    });

    it('numbers two releases that race one after the other', async () => {
      const game = gameBlob(3);
      mockPublishable(game);
      const stored = history([1_000]);
      s3ServiceMock.downloadFile.mockImplementation(() =>
        Promise.resolve({
          body: Readable.from(game),
          contentType: 'application/octet-stream',
          contentLength: game.byteLength,
        }),
      );
      const store = s3ServiceMock.uploadFile.getMockImplementation()!;
      s3ServiceMock.uploadFile.mockImplementation(async (args: { keyName: string }) => {
        await new Promise((resolve) => setImmediate(resolve));
        return store(args);
      });
      // The row lock: one transaction at a time.
      const unlocked = prismaMock.$transaction.getMockImplementation()!;
      let held: Promise<unknown> = Promise.resolve();
      prismaMock.$transaction.mockImplementation((arg) => {
        const run = held.then(() => unlocked(arg));
        held = run.catch(() => undefined);
        return run;
      });

      try {
        await Promise.all([
          service.publish(uuidOf(1), uuidOf(9)),
          service.publish(uuidOf(1), uuidOf(9)),
        ]);
      } finally {
        prismaMock.$transaction.mockImplementation(unlocked);
      }

      expect(
        stored()
          .filter((key) => key.startsWith('checkpoint/'))
          .sort(),
      ).toEqual([`checkpoint/${uuidOf(1)}/release 1`, `checkpoint/${uuidOf(1)}/release 2`]);
    });

    it('stores the release and its version as bytes, whatever type the save was kept as', async () => {
      const game = gameBlob(3);
      mockPublishable(game);
      s3ServiceMock.downloadFile.mockResolvedValue({
        body: Readable.from(game),
        contentType: 'text/html',
        contentLength: game.byteLength,
      });

      await service.publish(uuidOf(1), uuidOf(9));

      const types = s3ServiceMock.uploadFile.mock.calls.map(([args]) => {
        const upload = args as { keyName: string; contentType?: string };
        return [upload.keyName, upload.contentType];
      });
      expect(types).toEqual([
        [`release/${uuidOf(1)}`, 'application/octet-stream'],
        [`checkpoint/${uuidOf(1)}/release 1`, 'application/octet-stream'],
      ]);
    });

    it('names the release with the bytes it released, not a save made since', async () => {
      const released = gameBlob(3);
      mockPublishable(released);

      await service.publish(uuidOf(1), uuidOf(9));

      // The release reads the newest save once; naming it reads nothing again.
      expect(s3ServiceMock.downloadFile).toHaveBeenCalledTimes(1);
      const named = s3ServiceMock.uploadFile.mock.calls
        .map(([args]) => args as { keyName: string; file: { contentLength: number } })
        .find((args) => args.keyName.startsWith(`checkpoint/${uuidOf(1)}/`));
      expect(named?.file.contentLength).toBe(released.byteLength);
    });

    it('still publishes when the release cannot be named in the history', async () => {
      mockPublishable(gameBlob(3));
      s3ServiceMock.uploadFile.mockImplementation((args: { keyName: string }) =>
        args.keyName.startsWith('checkpoint/')
          ? Promise.reject(new Error('storage down'))
          : Promise.resolve(undefined),
      );

      await expect(service.publish(uuidOf(1), uuidOf(9))).resolves.toBeUndefined();
      expect(txMock.project.update).toHaveBeenCalled();
    });

    it('names the first release of a game release 1', async () => {
      mockPublishable(gameBlob(3));

      await service.publish(uuidOf(1), uuidOf(9));

      expect(s3ServiceMock.uploadFile).toHaveBeenLastCalledWith(
        expect.objectContaining({ keyName: `checkpoint/${uuidOf(1)}/release 1` }),
      );
    });

    it('tells the edge to ask again before serving a release it kept', async () => {
      mockPublishable(gameBlob(3));

      await service.publish(uuidOf(1), uuidOf(9));

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `release/${uuidOf(1)}`, cacheControl: 'no-cache' }),
      );
    });

    it('dates the first publication only on a row that has none yet', async () => {
      mockPublishable(gameBlob(3));

      await service.publish(uuidOf(1), uuidOf(9));

      const [marked] = txMock.project.update.mock.calls as unknown as Array<
        [{ data: { publishedAt: Date } }]
      >;
      expect(txMock.project.updateMany).toHaveBeenCalledWith({
        where: { id: uuidOf(1), firstPublishedAt: null },
        data: { firstPublishedAt: marked?.[0].data.publishedAt },
      });
    });

    it('unpublishes by clearing the row before dropping the blob', async () => {
      txMock.project.update.mockResolvedValue({});
      s3ServiceMock.deleteFile.mockResolvedValue(undefined);

      await service.unpublish(uuidOf(1), uuidOf(9));

      expect(txMock.project.update).toHaveBeenCalledWith({
        where: { id: uuidOf(1) },
        data: { publishedAt: null, releaseRevision: 0 },
      });
      expect(s3ServiceMock.deleteFile).toHaveBeenCalledWith({ key: `release/${uuidOf(1)}` });
      expect(txMock.project.update.mock.invocationCallOrder[0]).toBeLessThan(
        s3ServiceMock.deleteFile.mock.invocationCallOrder[0]!,
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        PROJECT_CHANGED,
        new ProjectChangedEvent(uuidOf(1)),
      );
    });

    it('refuses to update the release of a project that has none', async () => {
      prismaMock.project.findUnique.mockResolvedValue({
        publishedAt: null,
        name: 'Small',
        shortDesc: '',
        longDesc: null,
        tags: [],
      });

      await expect(service.updateRelease(uuidOf(1), uuidOf(9))).rejects.toBeInstanceOf(
        ProjectNotPublishedException,
      );
      expect(s3ServiceMock.uploadFile).not.toHaveBeenCalled();
    });
  });

  describe('a game moderation withholds', () => {
    const hiddenRow = {
      publishedAt: new Date(),
      hiddenAt: new Date(),
      name: 'Small',
      shortDesc: '',
      longDesc: null,
      tags: [],
    };

    it.each([
      ['publish', () => service.publish(uuidOf(1), uuidOf(9))],
      ['update its release', () => service.updateRelease(uuidOf(1), uuidOf(9))],
    ])('refuses to %s, before anything is uploaded', async (_case, act) => {
      prismaMock.project.findUnique.mockResolvedValue(hiddenRow);

      await expect(act()).rejects.toBeInstanceOf(ProjectHiddenException);
      expect(s3ServiceMock.uploadFile).not.toHaveBeenCalled();
    });

    it('takes back a release uploaded while the game was being hidden', async () => {
      mockPublishable(gameBlob(3));
      txMock.$queryRaw.mockResolvedValue([
        { publishedAt: null, hiddenAt: new Date(), releaseContentHash: null, releaseRevision: 0 },
      ]);

      await expect(service.publish(uuidOf(1), uuidOf(9))).rejects.toBeInstanceOf(
        ProjectHiddenException,
      );
      expect(s3ServiceMock.deleteFile).toHaveBeenCalledWith({ key: `release/${uuidOf(1)}` });
      expect(txMock.project.update).not.toHaveBeenCalled();
    });

    it('refuses to unpublish, which would strand the release held for a restore', async () => {
      txMock.$queryRaw.mockResolvedValue([
        {
          publishedAt: new Date(),
          hiddenAt: new Date(),
          releaseContentHash: null,
          releaseRevision: 1,
        },
      ]);

      await expect(service.unpublish(uuidOf(1), uuidOf(9))).rejects.toBeInstanceOf(
        ProjectHiddenException,
      );
      expect(txMock.project.update).not.toHaveBeenCalled();
      expect(s3ServiceMock.deleteFile).not.toHaveBeenCalled();
    });

    it.each([
      ['its release file', () => service.fetchReleaseContent(uuidOf(1))],
      ['the address of its release', () => service.releaseUrl(uuidOf(1))],
    ])('refuses to serve %s', async (_case, act) => {
      prismaMock.project.findUnique.mockResolvedValue({ hiddenAt: new Date() });

      await expect(act()).rejects.toBeInstanceOf(ProjectHiddenException);
      expect(s3ServiceMock.downloadFile).not.toHaveBeenCalled();
    });

    it('copies the release, the cover and the clip to keys the edge does not serve', async () => {
      s3ServiceMock.fileExists.mockResolvedValue(true);
      s3ServiceMock.downloadFile.mockResolvedValue({ body: Readable.from('x') });

      await service.copyToWithheld(uuidOf(1));

      expect(
        s3ServiceMock.uploadFile.mock.calls.map(([upload]) => [upload.keyName, upload.contentType]),
      ).toEqual([
        [`withheld/${uuidOf(1)}/release`, 'application/octet-stream'],
        [`withheld/${uuidOf(1)}/cover`, undefined],
        [`withheld/${uuidOf(1)}/clip`, undefined],
      ]);
      expect(s3ServiceMock.setObjectPublicRead).not.toHaveBeenCalled();
    });

    it('has nothing to copy for a game with no release, no cover and no clip', async () => {
      s3ServiceMock.fileExists.mockResolvedValue(false);

      await service.copyToWithheld(uuidOf(1));

      expect(s3ServiceMock.uploadFile).not.toHaveBeenCalled();
    });

    it('puts them back where the edge serves them, readable again', async () => {
      s3ServiceMock.fileExists.mockResolvedValue(true);
      s3ServiceMock.downloadFile.mockResolvedValue({ body: Readable.from('x') });
      s3ServiceMock.getFileMetadataOrNull.mockResolvedValue({ ETag: '"c11p"' });

      await expect(service.copyFromWithheld(uuidOf(1))).resolves.toEqual({
        coverUrl: `https://cdn.test/projects/${uuidOf(1)}/image`,
        clipVersion: '"c11p"',
      });

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          keyName: `release/${uuidOf(1)}`,
          cacheControl: 'no-cache',
          contentType: 'application/octet-stream',
        }),
      );
      expect(s3ServiceMock.setObjectPublicRead.mock.calls).toEqual([
        [`release/${uuidOf(1)}`],
        [`projects/${uuidOf(1)}/image`],
        [`projects/${uuidOf(1)}/clip`],
      ]);
      expect(s3ServiceMock.getFileMetadataOrNull).toHaveBeenCalledWith(
        `projects/${uuidOf(1)}/clip`,
      );
    });

    it('still names a clip put back that the store gave no version for', async () => {
      s3ServiceMock.fileExists.mockResolvedValue(true);
      s3ServiceMock.downloadFile.mockResolvedValue({ body: Readable.from('x') });
      s3ServiceMock.getFileMetadataOrNull.mockResolvedValue(null);

      await expect(service.copyFromWithheld(uuidOf(1))).resolves.toMatchObject({
        clipVersion: expect.stringMatching(/^\d+$/),
      });
    });

    it('removes the three served copies, and the three withheld ones', async () => {
      await service.removeServedCopies(uuidOf(1));
      await service.removeWithheldCopies(uuidOf(1));

      expect(s3ServiceMock.deleteFile.mock.calls.map(([{ key }]) => key)).toEqual([
        `release/${uuidOf(1)}`,
        `projects/${uuidOf(1)}/image`,
        `projects/${uuidOf(1)}/clip`,
        `withheld/${uuidOf(1)}/release`,
        `withheld/${uuidOf(1)}/cover`,
        `withheld/${uuidOf(1)}/clip`,
      ]);
    });

    it.each([
      ['still served', `release/${uuidOf(1)}`],
      ['withheld', `withheld/${uuidOf(1)}/release`],
    ])('hands staff the release when it is %s', async (_case, key) => {
      s3ServiceMock.fileExists.mockImplementation((asked: string) =>
        Promise.resolve(asked === key),
      );
      s3ServiceMock.downloadFile.mockResolvedValue({ body: Readable.from('x') });

      await expect(service.fetchReleaseForReview(uuidOf(1))).resolves.toBeDefined();
      expect(s3ServiceMock.downloadFile).toHaveBeenCalledWith({ key });
    });

    it('has no release to hand staff for a game never released', async () => {
      s3ServiceMock.fileExists.mockResolvedValue(false);

      await expect(service.fetchReleaseForReview(uuidOf(1))).resolves.toBeNull();
    });

    it('reports no cover and no clip when none was withheld', async () => {
      s3ServiceMock.fileExists.mockImplementation((key: string) =>
        Promise.resolve(key === `withheld/${uuidOf(1)}/release`),
      );
      s3ServiceMock.downloadFile.mockResolvedValue({ body: Readable.from('x') });

      await expect(service.copyFromWithheld(uuidOf(1))).resolves.toEqual({
        coverUrl: null,
        clipVersion: null,
      });
    });
  });

  describe('release transitions', () => {
    /** The release state of the project row, as the row lock reads it and the update writes it. */
    let row: {
      publishedAt: Date | null;
      releaseContentHash: string | null;
      releaseRevision: number;
    };

    const recorded = (): Array<{ type: string; dedupeKey: string }> =>
      (factsMock.record.mock.calls as Array<[unknown, { type: string; dedupeKey: string }]>).map(
        ([, fact]) => ({ type: fact.type, dedupeKey: fact.dedupeKey }),
      );

    const releaseWith = async (content: Buffer): Promise<void> => {
      mockLastVersion(content);
      await (row.publishedAt
        ? service.updateRelease(uuidOf(1), uuidOf(9))
        : service.publish(uuidOf(1), uuidOf(9)));
    };

    beforeEach(() => {
      row = { publishedAt: null, releaseContentHash: null, releaseRevision: 0 };
      mockPublishable(gameBlob(3));
      prismaMock.project.findUnique.mockImplementation(() =>
        Promise.resolve({
          publishedAt: row.publishedAt,
          name: 'Small',
          shortDesc: '',
          longDesc: null,
          tags: [],
        }),
      );
      txMock.$queryRaw.mockImplementation(() => Promise.resolve([{ ...row }]));
      txMock.project.update.mockImplementation(({ data }: { data: Partial<typeof row> }) => {
        row = { ...row, ...data };
        return Promise.resolve({});
      });
      s3ServiceMock.deleteFile.mockResolvedValue(undefined);
    });

    it('records a publish, then an update per content change, and nothing for a retry', async () => {
      const contentA = gameBlob(3);
      const contentB = gameBlob(4);

      await releaseWith(contentA);
      await releaseWith(contentB);
      await releaseWith(contentA);
      await releaseWith(contentB);
      await releaseWith(contentB);

      expect(recorded()).toEqual([
        { type: 'RELEASE_PUBLISHED', dedupeKey: `release:${uuidOf(1)}:1` },
        { type: 'RELEASE_UPDATED', dedupeKey: `release:${uuidOf(1)}:2` },
        { type: 'RELEASE_UPDATED', dedupeKey: `release:${uuidOf(1)}:3` },
        { type: 'RELEASE_UPDATED', dedupeKey: `release:${uuidOf(1)}:4` },
      ]);
      expect(row.releaseRevision).toBe(4);
    });

    it('records the acting collaborator and the project with each transition', async () => {
      await releaseWith(gameBlob(3));

      expect(factsMock.record).toHaveBeenCalledWith(
        txMock,
        expect.objectContaining({ actorUserId: uuidOf(9), projectId: uuidOf(1) }),
      );
    });

    it('records an unpublish only when the project was published', async () => {
      await service.unpublish(uuidOf(1), uuidOf(9));
      expect(recorded()).toEqual([]);

      await releaseWith(gameBlob(3));
      await service.unpublish(uuidOf(1), uuidOf(9));

      expect(recorded()).toEqual([
        { type: 'RELEASE_PUBLISHED', dedupeKey: `release:${uuidOf(1)}:1` },
        { type: 'RELEASE_UNPUBLISHED', dedupeKey: `release:${uuidOf(1)}:2` },
      ]);
    });

    it('treats a changed published description as an update of the same content', async () => {
      const content = gameBlob(3);
      await releaseWith(content);

      prismaMock.project.findUnique.mockImplementation(() =>
        Promise.resolve({
          publishedAt: row.publishedAt,
          name: 'Small',
          shortDesc: 'Now with a description',
          longDesc: null,
          tags: [],
        }),
      );
      await releaseWith(content);

      expect(recorded().map((fact) => fact.type)).toEqual(['RELEASE_PUBLISHED', 'RELEASE_UPDATED']);
    });
  });
});
