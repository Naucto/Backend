import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { TestingModule } from '@nestjs/testing';
import { ProjectStatus } from '@prisma/client';
import { Readable } from 'stream';

import { withEnv } from '../../../test/env';
import { draft, knownError, ProjectMocks, released } from '../../../test/project-mocks';
import { uuidOf } from '../../../test/uuid';
import { PROJECT_NAME_MAX_LENGTH } from './dto/project-field-limits';
import { HubService } from './hub.service';
import { ProjectHiddenException } from './project.error';
import { COLLABORATOR_SELECT, CREATOR_SELECT } from './project-select';

describe('HubService', () => {
  let service: HubService;

  const mocks = new ProjectMocks();
  const { prismaMock, txMock, s3ServiceMock } = mocks;

  beforeEach(async () => {
    withEnv({
      JWT_SECRET: 'jwt-secret',
      S3_MAX_AUTO_HISTORY_VERSION: '5',
      S3_AUTO_HISTORY_DELAY: '10',
      S3_MAX_CHECKPOINTS: '5',
    });

    const module: TestingModule = await mocks.compile();
    service = module.get<HubService>(HubService);

    jest.clearAllMocks();
  });

  describe('likeProject / unlikeProject', () => {
    const stored = { likes: 4, updatedAt: new Date('2026-01-01T00:00:00Z') };

    beforeEach(() => {
      prismaMock.project.findFirst.mockResolvedValue(stored);
      prismaMock.project.findUnique.mockResolvedValue(stored);
    });

    it('moves the counter by one for a first like, without touching the edit time, on one transaction', async () => {
      prismaMock.tx.like.create.mockResolvedValue({});
      prismaMock.tx.project.update.mockResolvedValue({ likes: 5 });

      await expect(service.likeProject(uuidOf(1), uuidOf(7))).resolves.toEqual({
        likes: 5,
        liked: true,
      });

      expect(prismaMock.tx.like.create).toHaveBeenCalledWith({
        data: { userId: uuidOf(7), projectId: uuidOf(1) },
      });
      expect(prismaMock.tx.project.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: uuidOf(1) },
          data: { likes: { increment: 1 }, updatedAt: stored.updatedAt },
        }),
      );
      expect(prismaMock.like.create).not.toHaveBeenCalled();
      expect(prismaMock.project.update).not.toHaveBeenCalled();
    });

    it('moves nothing when the like already exists', async () => {
      prismaMock.tx.like.create.mockRejectedValue(knownError('P2002'));

      await expect(service.likeProject(uuidOf(1), uuidOf(7))).resolves.toEqual({
        likes: 4,
        liked: true,
      });

      expect(prismaMock.tx.project.update).not.toHaveBeenCalled();
    });

    it('counts both of two likes that land together', async () => {
      const liked = new Set<number>();
      let likes = 0;
      let releaseFirstWrite = (): void => undefined;
      const firstWriteHeld = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
      let writes = 0;
      prismaMock.project.findFirst.mockImplementation(async () => ({
        likes,
        updatedAt: stored.updatedAt,
      }));
      prismaMock.tx.like.create.mockImplementation(
        async ({ data }: { data: { userId: number } }) => {
          liked.add(data.userId);
        },
      );
      prismaMock.tx.project.update.mockImplementation(
        async ({ data }: { data: { likes: { increment: number } } }) => {
          if (writes++ === 0) {
            await firstWriteHeld;
          }
          likes += data.likes.increment;
          return { likes };
        },
      );

      const first = service.likeProject(uuidOf(1), uuidOf(7));
      await new Promise((resolve) => setImmediate(resolve));
      await service.likeProject(uuidOf(1), uuidOf(8));
      releaseFirstWrite();
      await first;

      expect(likes).toBe(liked.size);
    });

    it('tells a withheld game apart from one that does not exist', async () => {
      prismaMock.project.findFirst.mockResolvedValue(null);
      prismaMock.project.count.mockResolvedValueOnce(1);

      await expect(service.likeProject(uuidOf(12), uuidOf(7))).rejects.toBeInstanceOf(
        ProjectHiddenException,
      );

      expect(prismaMock.project.count).toHaveBeenCalledWith({
        where: { id: uuidOf(12), publishedAt: { not: null }, hiddenAt: { not: null } },
      });
      expect(prismaMock.tx.like.create).not.toHaveBeenCalled();
    });

    it('refuses a like on a project the hub does not carry', async () => {
      prismaMock.project.findFirst.mockResolvedValue(null);

      await expect(service.likeProject(uuidOf(999), uuidOf(7))).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(prismaMock.project.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: uuidOf(999), publishedAt: { not: null }, hiddenAt: null },
        }),
      );
      expect(prismaMock.tx.like.create).not.toHaveBeenCalled();
    });

    it('takes a like back, and the count with it, on one transaction', async () => {
      prismaMock.tx.like.deleteMany.mockResolvedValue({ count: 1 });
      prismaMock.tx.project.update.mockResolvedValue({ likes: 3 });

      await expect(service.unlikeProject(uuidOf(1), uuidOf(7))).resolves.toEqual({
        likes: 3,
        liked: false,
      });

      expect(prismaMock.tx.like.deleteMany).toHaveBeenCalledWith({
        where: { userId: uuidOf(7), projectId: uuidOf(1) },
      });
      expect(prismaMock.tx.project.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: uuidOf(1) },
          data: { likes: { decrement: 1 }, updatedAt: stored.updatedAt },
        }),
      );
      expect(prismaMock.like.deleteMany).not.toHaveBeenCalled();
      expect(prismaMock.project.update).not.toHaveBeenCalled();
    });

    it('moves nothing when there was no like to take back', async () => {
      prismaMock.tx.like.deleteMany.mockResolvedValue({ count: 0 });

      await expect(service.unlikeProject(uuidOf(1), uuidOf(7))).resolves.toEqual({
        likes: 4,
        liked: false,
      });

      expect(prismaMock.tx.project.update).not.toHaveBeenCalled();
    });
  });

  describe('getLikeStatus', () => {
    it('reports the count and whether this reader is in it', async () => {
      prismaMock.project.findUnique.mockResolvedValue({ likes: 3 });
      prismaMock.like.findUnique.mockResolvedValue({ id: uuidOf(10) });

      await expect(service.getLikeStatus(uuidOf(1), uuidOf(7))).resolves.toEqual({
        likes: 3,
        liked: true,
      });
    });

    it('rejects a project that does not exist', async () => {
      prismaMock.project.findUnique.mockResolvedValue(null);

      await expect(service.getLikeStatus(uuidOf(999), uuidOf(7))).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('fetchRelease', () => {
    const counts = { _count: { forks: 0, comments: 0 } };

    it('names the people on a project without their addresses', async () => {
      prismaMock.project.findMany.mockResolvedValue([{ ...released, ...counts }]);

      const result = await service.fetchRelease(uuidOf(2));

      expect(result.creator).not.toHaveProperty('email');
      for (const collaborator of result.collaborators) {
        expect(collaborator).not.toHaveProperty('email');
      }
    });

    it('shows the draft fields of a release whose snapshot was never taken', async () => {
      prismaMock.project.findMany.mockResolvedValue([
        { ...draft, publishedAt: new Date(), ...counts },
      ]);

      await expect(service.fetchRelease(uuidOf(1))).resolves.toMatchObject({
        name: 'Project A',
        shortDesc: 'Short A',
        longDesc: 'Long A',
        tags: ['Action'],
      });
    });

    it('keeps a summary published empty, whatever the draft says since', async () => {
      prismaMock.project.findMany.mockResolvedValue([
        {
          ...released,
          publishedShortDesc: '',
          shortDesc: 'Typed after the release',
          ...counts,
        },
      ]);

      const result = await service.fetchRelease(uuidOf(2));

      expect(result.shortDesc).toBe('');
    });

    it('answers a draft as it answers a gap, and asks only for what the hub carries', async () => {
      prismaMock.project.findMany.mockResolvedValue([]);

      await expect(service.fetchRelease(uuidOf(1))).rejects.toBeInstanceOf(NotFoundException);
      expect(prismaMock.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: [uuidOf(1)] }, publishedAt: { not: null }, hiddenAt: null },
        }),
      );
    });

    it('tells a withheld game apart from one that does not exist', async () => {
      prismaMock.project.findMany.mockResolvedValue([]);
      prismaMock.project.count.mockResolvedValueOnce(1);

      await expect(service.fetchRelease(uuidOf(12))).rejects.toBeInstanceOf(ProjectHiddenException);
    });
  });

  // A release row is answered as it stands: the number a project once had reaches no answer
  // because no row carries it.
  describe('the number of an old link', () => {
    const row = { ...released, _count: { comments: 0, forks: 0 } };

    it.each<[string, () => Promise<unknown>, () => jest.Mock]>([
      [
        'releases by id',
        (): Promise<unknown> => {
          prismaMock.project.findMany.mockResolvedValueOnce([row]);
          return service.fetchReleasesByIds([released.id]);
        },
        (): jest.Mock => prismaMock.project.findMany,
      ],
      [
        'the project a person last worked on',
        (): Promise<unknown> => {
          prismaMock.project.findFirst.mockResolvedValueOnce(row);
          return service.fetchLastEdited(uuidOf(1));
        },
        (): jest.Mock => prismaMock.project.findFirst,
      ],
      [
        'a page of the hub',
        (): Promise<unknown> => {
          prismaMock.project.count.mockResolvedValueOnce(1);
          prismaMock.project.findMany.mockResolvedValueOnce([row]);
          return service.fetchPublishedGamesPaginated();
        },
        (): jest.Mock => prismaMock.project.findMany,
      ],
      [
        'the releases of a person',
        (): Promise<unknown> => {
          prismaMock.project.findMany.mockResolvedValueOnce([row]);
          return service.fetchPublishedGamesByUser(uuidOf(1));
        },
        (): jest.Mock => prismaMock.project.findMany,
      ],
      [
        'a fork',
        (): Promise<unknown> => {
          prismaMock.project.findUnique.mockResolvedValueOnce(released);
          prismaMock.user.findUnique.mockResolvedValueOnce({ id: uuidOf(9) });
          prismaMock.project.create.mockResolvedValueOnce(draft);
          s3ServiceMock.downloadFile.mockResolvedValueOnce({
            body: Readable.from(['blob']),
            contentType: 'application/octet-stream',
            contentLength: 4,
          });
          return service.fork(released.id, uuidOf(9));
        },
        (): jest.Mock => prismaMock.project.create,
      ],
    ])('stays in the database when it reads %s', async (_what, read, query) => {
      await read();

      expect(query()).toHaveBeenCalledWith(expect.objectContaining({ omit: { legacyId: true } }));
    });
  });

  describe('fetchReleasesByIds', () => {
    it('keeps the order asked for and leaves out what the hub no longer carries', async () => {
      const counts = { _count: { forks: 0, comments: 0 } };
      prismaMock.project.findMany.mockResolvedValue([
        { ...released, id: uuidOf(5), ...counts },
        { ...released, id: uuidOf(9), ...counts },
      ]);

      const result = await service.fetchReleasesByIds([uuidOf(9), uuidOf(7), uuidOf(5)]);

      expect(result.map((release) => release.id)).toEqual([uuidOf(9), uuidOf(5)]);
    });
  });

  describe('cover address of a listed game', () => {
    const counts = { _count: { forks: 0, comments: 0 } };

    it('is versioned from the row, without asking the store', async () => {
      prismaMock.project.findMany.mockResolvedValue([
        {
          ...released,
          iconUrl: `https://old.cdn/projects/${uuidOf(2)}/image`,
          coverVersion: '"abc"',
          ...counts,
        },
      ]);

      const [release] = await service.fetchReleasesByIds([uuidOf(2)]);

      expect(release?.coverUrl).toBe(`https://cdn.test/projects/${uuidOf(2)}/image?v=abc`);
      expect(s3ServiceMock.getFileMetadataOrNull).not.toHaveBeenCalled();
    });

    it('is the bare address for a cover stored before its version was kept', async () => {
      prismaMock.project.findMany.mockResolvedValue([
        { ...released, iconUrl: `https://cdn.test/projects/${uuidOf(2)}/image`, ...counts },
      ]);

      const [release] = await service.fetchReleasesByIds([uuidOf(2)]);

      expect(release?.coverUrl).toBe(`https://cdn.test/projects/${uuidOf(2)}/image`);
    });

    it('is null for a game without a cover', async () => {
      prismaMock.project.findMany.mockResolvedValue([{ ...released, ...counts }]);

      const [release] = await service.fetchReleasesByIds([uuidOf(2)]);

      expect(release?.coverUrl).toBeNull();
    });
  });

  describe('clip address of a listed game', () => {
    const counts = { _count: { forks: 0, comments: 0 } };

    it('is versioned from the row, without asking the store', async () => {
      prismaMock.project.findMany.mockResolvedValue([
        { ...released, clipVersion: '"c11p"', ...counts },
      ]);

      const [release] = await service.fetchReleasesByIds([uuidOf(2)]);

      expect(release?.clipUrl).toBe(`https://cdn.test/projects/${uuidOf(2)}/clip?v=c11p`);
      expect(s3ServiceMock.getFileMetadataOrNull).not.toHaveBeenCalled();
    });

    it('is null for a game without a clip', async () => {
      prismaMock.project.findMany.mockResolvedValue([{ ...released, ...counts }]);

      const [release] = await service.fetchReleasesByIds([uuidOf(2)]);

      expect(release?.clipUrl).toBeNull();
    });
  });

  describe('disk of a listed game', () => {
    const counts = { _count: { forks: 0, comments: 0 } };

    it('is the one its author chose, without the parts they left out', async () => {
      prismaMock.project.findMany.mockResolvedValue([
        { ...released, diskColor: '#10d275', diskFinish: 'stripes', ...counts },
      ]);

      const [release] = await service.fetchReleasesByIds([uuidOf(2)]);

      expect(release?.disk).toEqual({ color: '#10d275', finish: 'stripes' });
    });

    it('is null for a game nobody styled', async () => {
      prismaMock.project.findMany.mockResolvedValue([{ ...released, ...counts }]);

      const [release] = await service.fetchReleasesByIds([uuidOf(2)]);

      expect(release?.disk).toBeNull();
    });
  });

  describe('publishedCoverUrl', () => {
    it('rejects a project the hub does not carry', async () => {
      prismaMock.project.findFirst.mockResolvedValue(null);

      await expect(service.publishedCoverUrl(uuidOf(1))).rejects.toBeInstanceOf(NotFoundException);
      expect(prismaMock.project.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: uuidOf(1), publishedAt: { not: null }, hiddenAt: null },
        }),
      );
    });
  });

  describe('registerReleaseView', () => {
    const VISITOR = '11111111-1111-4111-8111-111111111111';
    const updatedAt = new Date('2026-01-01T00:00:00Z');
    const NOW = new Date('2026-10-08T12:00:00Z');

    beforeEach(() => {
      prismaMock.project.findFirst.mockResolvedValue({ id: uuidOf(1), viewCount: 10, updatedAt });
      txMock.project.update.mockResolvedValue({ viewCount: 11 });
      txMock.analyticsVisitorTombstone.findUnique.mockResolvedValue(null);
      txMock.analyticsVisitor.findUnique.mockResolvedValue({ userId: null });
      txMock.releaseView.count.mockResolvedValue(0);
      txMock.releaseView.createMany.mockResolvedValue({ count: 1 });
    });

    const viewAs = (
      visitorId: string | null,
      address = '203.0.113.9',
    ): Promise<{ viewCount: number }> =>
      service.registerReleaseView(uuidOf(1), { visitorId, address }, NOW);

    it("counts a consenting browser's first view of the day, and a first viewer twice over", async () => {
      await expect(viewAs(VISITOR)).resolves.toEqual({ viewCount: 11 });

      expect(txMock.releaseView.createMany).toHaveBeenCalledWith({
        data: [
          {
            projectId: uuidOf(1),
            viewerKey: `v:${VISITOR}`,
            day: new Date('2026-10-08T00:00:00Z'),
          },
        ],
        skipDuplicates: true,
      });
      expect(txMock.project.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { viewCount: { increment: 1 }, uniquePlayers: { increment: 1 }, updatedAt },
        }),
      );
    });

    it('keys a browser linked to an account by the account, so its devices count once', async () => {
      txMock.analyticsVisitor.findUnique.mockResolvedValue({ userId: uuidOf(7) });

      await viewAs(VISITOR);

      expect(txMock.releaseView.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [expect.objectContaining({ viewerKey: `u:${uuidOf(7)}` })],
        }),
      );
    });

    it("reads the visitor under its shared identity lock, so an erasure can't be undone", async () => {
      await viewAs(VISITOR);

      const [lock] = txMock.$executeRaw.mock.calls;
      expect((lock?.[0] as TemplateStringsArray).join('?')).toContain(
        'pg_advisory_xact_lock_shared(',
      );
      expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.releaseView.createMany.mock.invocationCallOrder[0] ?? 0,
      );
    });

    it('moves nothing on a second view the same day', async () => {
      txMock.releaseView.count.mockResolvedValue(1);
      txMock.releaseView.createMany.mockResolvedValue({ count: 0 });

      await expect(viewAs(VISITOR)).resolves.toEqual({ viewCount: 10 });

      expect(txMock.project.update).not.toHaveBeenCalled();
    });

    it("counts a returning viewer's view without counting them as new", async () => {
      txMock.releaseView.count.mockResolvedValue(1);

      await viewAs(VISITOR);

      expect(txMock.project.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { viewCount: { increment: 1 }, updatedAt } }),
      );
    });

    it('counts a view without a viewer, keeping no row and no key at all', async () => {
      await expect(viewAs(null)).resolves.toEqual({ viewCount: 11 });

      expect(txMock.releaseView.createMany).not.toHaveBeenCalled();
      expect(txMock.analyticsVisitor.findUnique).not.toHaveBeenCalled();
      expect(txMock.project.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { viewCount: { increment: 1 }, updatedAt } }),
      );
    });

    it('treats an erased visitor as a view without a viewer', async () => {
      txMock.analyticsVisitorTombstone.findUnique.mockResolvedValue({ id: VISITOR });

      await viewAs(VISITOR);

      expect(txMock.releaseView.createMany).not.toHaveBeenCalled();
      expect(txMock.project.update).toHaveBeenCalled();
    });

    it('lets a whole class count from one address, then stops counting it', async () => {
      for (let i = 0; i < 30; i++) {
        await viewAs(null, '198.51.100.1');
      }
      txMock.project.update.mockClear();

      await expect(viewAs(null, '198.51.100.1')).resolves.toEqual({ viewCount: 10 });
      expect(txMock.project.update).not.toHaveBeenCalled();

      await viewAs(null, '198.51.100.2');
      expect(txMock.project.update).toHaveBeenCalledTimes(1);
    });

    it('counts nothing for a project the hub does not carry', async () => {
      prismaMock.project.findFirst.mockResolvedValue(null);

      await expect(viewAs(VISITOR)).rejects.toBeInstanceOf(NotFoundException);
      expect(txMock.releaseView.createMany).not.toHaveBeenCalled();
    });
  });

  describe('fetchPublishedGamesPaginated', () => {
    const publishedProject = {
      ...released,
      _count: {
        comments: 3,
        forks: 5,
      },
    };

    it('should return paginated published projects with counts', async () => {
      prismaMock.project.count.mockResolvedValue(1);
      prismaMock.project.findMany.mockResolvedValue([publishedProject]);

      const result = await service.fetchPublishedGamesPaginated(2, 1);

      expect(prismaMock.project.count).toHaveBeenCalledWith({
        where: { publishedAt: { not: null }, hiddenAt: null },
      });
      expect(prismaMock.project.findMany).toHaveBeenCalledWith({
        where: { publishedAt: { not: null }, hiddenAt: null },
        include: {
          collaborators: { select: COLLABORATOR_SELECT },
          creator: { select: CREATOR_SELECT },
          _count: {
            select: {
              forks: true,
              comments: { where: { deleted: false, hiddenAt: null } },
            },
          },
        },
        omit: { legacyId: true },
        orderBy: [{ firstPublishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        skip: 1,
        take: 1,
      });
      expect(result).toEqual({
        projects: [
          expect.objectContaining({
            id: publishedProject.id,
            name: publishedProject.publishedName,
            commentCount: 3,
            forkCount: 5,
          }),
        ],
        total: 1,
        page: 2,
        limit: 1,
      });
    });

    it('should normalize invalid page and cap large limits', async () => {
      prismaMock.project.count.mockResolvedValue(1);
      prismaMock.project.findMany.mockResolvedValue([publishedProject]);

      const result = await service.fetchPublishedGamesPaginated(0, 500);

      expect(prismaMock.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0,
          take: 100,
        }),
      );
      expect(result.page).toBe(1);
      expect(result.limit).toBe(100);
    });

    it('should order by the requested shelf sort', async () => {
      prismaMock.project.count.mockResolvedValue(1);
      prismaMock.project.findMany.mockResolvedValue([publishedProject]);

      await service.fetchPublishedGamesPaginated(1, 10, {}, 'popular');

      expect(prismaMock.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ viewCount: 'desc' }, { id: 'desc' }],
        }),
      );
    });

    it('should rank the most discussed by the comments still standing, then the silent ones', async () => {
      prismaMock.project.count.mockResolvedValueOnce(5).mockResolvedValueOnce(2);
      prismaMock.comment.groupBy.mockResolvedValue([
        { projectId: uuidOf(8) },
        { projectId: uuidOf(3) },
      ]);
      prismaMock.project.findMany
        .mockResolvedValueOnce([{ id: uuidOf(9) }])
        .mockResolvedValueOnce(
          [uuidOf(3), uuidOf(8), uuidOf(9)].map((id) => ({ ...publishedProject, id })),
        );

      const result = await service.fetchPublishedGamesPaginated(1, 3, {}, 'discussed');

      expect(prismaMock.comment.groupBy).toHaveBeenCalledWith({
        by: ['projectId'],
        where: {
          deleted: false,
          hiddenAt: null,
          project: { publishedAt: { not: null }, hiddenAt: null },
        },
        orderBy: [{ _count: { projectId: 'desc' } }, { projectId: 'desc' }],
        skip: 0,
        take: 3,
      });
      expect(prismaMock.project.findMany).toHaveBeenNthCalledWith(1, {
        where: {
          AND: [
            { publishedAt: { not: null }, hiddenAt: null },
            { comments: { none: { deleted: false, hiddenAt: null } } },
          ],
        },
        select: { id: true },
        orderBy: [{ firstPublishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        skip: 0,
        take: 1,
      });
      expect(result.projects.map((project) => project.id)).toEqual([
        uuidOf(8),
        uuidOf(3),
        uuidOf(9),
      ]);
      expect(result.total).toBe(5);
    });

    it('should start the silent games where a later page of the most discussed left them', async () => {
      prismaMock.project.count.mockResolvedValueOnce(9).mockResolvedValueOnce(2);
      prismaMock.comment.groupBy.mockResolvedValue([]);
      prismaMock.project.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

      await service.fetchPublishedGamesPaginated(3, 3, {}, 'discussed');

      expect(prismaMock.project.findMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ skip: 4, take: 3 }),
      );
    });

    it('should apply the search filter to both the page and its total', async () => {
      prismaMock.project.count.mockResolvedValue(0);
      prismaMock.project.findMany.mockResolvedValue([]);

      await service.fetchPublishedGamesPaginated(1, 10, { search: 'snake' });

      const where = prismaMock.project.count.mock.calls[0]![0]!.where;
      expect(where).toEqual(
        expect.objectContaining({
          publishedAt: { not: null },
          hiddenAt: null,
          AND: expect.any(Array),
        }),
      );
      // The same filter has to reach findMany, or page 1 of a search shows unfiltered games.
      expect(prismaMock.project.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    });

    it("should look for a search term beyond the game's name", async () => {
      prismaMock.project.count.mockResolvedValue(0);
      prismaMock.project.findMany.mockResolvedValue([]);

      await service.fetchPublishedGamesPaginated(1, 10, { search: 'snake' });

      const where = prismaMock.project.count.mock.calls[0]![0]!.where as {
        AND: { OR?: unknown[] }[];
      };
      const or = where.AND.find((clause) => clause.OR)!.OR!;

      expect(or).toEqual(
        expect.arrayContaining([
          { publishedShortDesc: { contains: 'snake', mode: 'insensitive' } },
          { publishedTags: { hasSome: ['snake', 'snake'] } },
          { creator: { username: { contains: 'snake', mode: 'insensitive' } } },
        ]),
      );
    });

    it('should keep a release window to games first published inside it', async () => {
      prismaMock.project.count.mockResolvedValue(0);
      prismaMock.project.findMany.mockResolvedValue([]);
      const week = 7 * 24 * 60 * 60 * 1000;
      const asked = Date.now();

      await service.fetchPublishedGamesPaginated(1, 10, { releaseWindow: '7d' });

      const where = prismaMock.project.count.mock.calls[0]![0]!.where as {
        AND: [{ firstPublishedAt: { gte: Date } }];
      };
      const threshold = where.AND[0].firstPublishedAt.gte.getTime();
      expect(threshold).toBeGreaterThanOrEqual(asked - week);
      expect(threshold).toBeLessThanOrEqual(Date.now() - week);
    });

    it('should not narrow by date when every release is asked for', async () => {
      prismaMock.project.count.mockResolvedValue(0);
      prismaMock.project.findMany.mockResolvedValue([]);

      await service.fetchPublishedGamesPaginated(1, 10, { releaseWindow: 'all' });

      expect(prismaMock.project.count).toHaveBeenCalledWith({
        where: { publishedAt: { not: null }, hiddenAt: null },
      });
    });

    it('should match a tag on the published tags, or on the draft ones of a game that has none', async () => {
      prismaMock.project.count.mockResolvedValue(0);
      prismaMock.project.findMany.mockResolvedValue([]);

      await service.fetchPublishedGamesPaginated(1, 10, {
        tags: [' Action ', 'action', ''],
      });

      expect(prismaMock.project.count).toHaveBeenCalledWith({
        where: {
          publishedAt: { not: null },
          hiddenAt: null,
          AND: [
            {
              OR: [
                { publishedTags: { hasEvery: ['Action'] } },
                {
                  AND: [{ publishedTags: { isEmpty: true } }, { tags: { hasEvery: ['Action'] } }],
                },
              ],
            },
          ],
        },
      });
    });
  });

  describe('profile shelves', () => {
    it('should exclude games the person owns from their collaborations', async () => {
      prismaMock.project.findMany.mockResolvedValue([]);

      await service.fetchCollaborationsByUser(uuidOf(7));

      expect(prismaMock.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            publishedAt: { not: null },
            hiddenAt: null,
            userId: { not: uuidOf(7) },
            collaborators: { some: { id: uuidOf(7) } },
          },
        }),
      );
    });

    it('should list remixes by the owner of what they were forked from', async () => {
      prismaMock.project.findMany.mockResolvedValue([]);

      await service.fetchRemixesOfUser(uuidOf(7));

      expect(prismaMock.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            publishedAt: { not: null },
            hiddenAt: null,
            userId: { not: uuidOf(7) },
            forkedFrom: { userId: uuidOf(7) },
          },
        }),
      );
    });

    it('should sum plays and likes over owned published games', async () => {
      prismaMock.project.count.mockResolvedValue(3);
      prismaMock.project.aggregate.mockResolvedValue({
        _sum: { viewCount: 1240, likes: 318 },
      });

      await expect(service.fetchUserTotals(uuidOf(7))).resolves.toEqual({
        gameCount: 3,
        totalPlays: 1240,
        totalLikes: 318,
      });
    });

    it('should report zeroes when a person has published nothing', async () => {
      prismaMock.project.count.mockResolvedValue(0);
      prismaMock.project.aggregate.mockResolvedValue({
        _sum: { viewCount: null, likes: null },
      });

      await expect(service.fetchUserTotals(uuidOf(7))).resolves.toEqual({
        gameCount: 0,
        totalPlays: 0,
        totalLikes: 0,
      });
    });
  });

  describe('fork', () => {
    const source = {
      ...released,
      name: 'Unreleased rename',
      shortDesc: 'Draft blurb',
      longDesc: 'Draft text',
      publishedName: 'Snake',
      publishedShortDesc: 'Public blurb',
      publishedLongDesc: 'Public text',
    };
    const forked = { ...draft, id: uuidOf(50) };

    beforeEach(() => {
      prismaMock.project.findUnique.mockResolvedValue(source);
      prismaMock.user.findUnique.mockResolvedValue({ id: uuidOf(9) });
      prismaMock.project.create.mockResolvedValue(forked);
      prismaMock.project.update.mockResolvedValue({});
      prismaMock.project.delete.mockResolvedValue({});
      s3ServiceMock.downloadFile.mockImplementation(async () => ({
        body: Readable.from(['blob']),
        contentType: 'application/octet-stream',
        contentLength: 4,
      }));
      s3ServiceMock.uploadFile.mockResolvedValue(undefined);
      s3ServiceMock.setObjectPublicRead.mockResolvedValue(undefined);
      s3ServiceMock.fileExists.mockResolvedValue(false);
    });

    it('refuses to fork a project the hub does not carry, whatever its status says', async () => {
      prismaMock.project.findUnique.mockResolvedValue({
        ...draft,
        status: ProjectStatus.COMPLETED,
        publishedAt: null,
      });

      await expect(service.fork(uuidOf(1), uuidOf(2))).rejects.toBeInstanceOf(BadRequestException);
    });

    it('starts the fork from the release of its source', async () => {
      await expect(service.fork(uuidOf(2), uuidOf(9))).resolves.toBe(forked);

      expect(s3ServiceMock.downloadFile).toHaveBeenCalledWith({
        key: `release/${uuidOf(2)}`,
      });
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          keyName: expect.stringMatching(/^save\/[0-9a-f-]{36}\/\d+$/),
        }),
      );
    });

    it('describes the fork as the hub shows its source, not as the draft reads', async () => {
      await service.fork(uuidOf(2), uuidOf(9));

      expect(prismaMock.project.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: 'Fork of Snake',
            shortDesc: 'Public blurb',
            longDesc: 'Public text',
          }),
        }),
      );
    });

    it('files the fork under the tags the hub shows for its source', async () => {
      prismaMock.project.findUnique.mockResolvedValue({
        ...source,
        tags: ['Draft tag'],
        publishedTags: ['Shooter', 'Adventure'],
      });

      await service.fork(uuidOf(2), uuidOf(9));

      expect(prismaMock.project.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ tags: ['Shooter', 'Adventure'] }),
        }),
      );
    });

    it('gives the fork the palette of its source', async () => {
      prismaMock.project.findUnique.mockResolvedValue({
        ...source,
        palette: ['#16171a', '#fafdff'],
      });

      await service.fork(uuidOf(2), uuidOf(9));

      expect(prismaMock.project.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ palette: ['#16171a', '#fafdff'] }),
        }),
      );
    });

    it("keeps the fork's name within the limit a later update enforces", async () => {
      const longest = 'N'.repeat(PROJECT_NAME_MAX_LENGTH);
      prismaMock.project.findUnique.mockResolvedValue({
        ...source,
        name: longest,
        publishedName: longest,
      });

      await service.fork(uuidOf(2), uuidOf(9));

      const { name } = prismaMock.project.create.mock.calls[0]![0].data as {
        name: string;
      };
      expect(name).toHaveLength(PROJECT_NAME_MAX_LENGTH);
    });

    it('leaves no project behind when the release cannot be copied', async () => {
      const failure = new Error('store down');
      s3ServiceMock.uploadFile.mockRejectedValue(failure);

      await expect(service.fork(uuidOf(2), uuidOf(9))).rejects.toBe(failure);

      expect(prismaMock.project.delete).toHaveBeenCalledWith({
        where: { id: uuidOf(50) },
      });
    });

    it('copies the cover and records where it landed, under the version the store gave it', async () => {
      s3ServiceMock.fileExists.mockResolvedValue(true);
      s3ServiceMock.getFileMetadataOrNull.mockResolvedValue({ ETag: '"copied"' });

      await service.fork(uuidOf(2), uuidOf(9));

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `projects/${uuidOf(50)}/image` }),
      );
      expect(prismaMock.project.update).toHaveBeenCalledWith({
        where: { id: uuidOf(50) },
        data: {
          iconUrl: `https://cdn.test/projects/${uuidOf(50)}/image`,
          coverVersion: '"copied"',
        },
      });
    });

    it('copies the clip and records the version the store gave it', async () => {
      s3ServiceMock.fileExists.mockImplementation(
        async (key: string) => key === `projects/${uuidOf(2)}/clip`,
      );
      s3ServiceMock.getFileMetadataOrNull.mockResolvedValue({ ETag: '"copied"' });

      await service.fork(uuidOf(2), uuidOf(9));

      expect(s3ServiceMock.downloadFile).toHaveBeenCalledWith({
        key: `projects/${uuidOf(2)}/clip`,
      });
      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `projects/${uuidOf(50)}/clip` }),
      );
      expect(s3ServiceMock.setObjectPublicRead).toHaveBeenCalledWith(`projects/${uuidOf(50)}/clip`);
      expect(prismaMock.project.update).toHaveBeenCalledWith({
        where: { id: uuidOf(50) },
        data: { clipVersion: '"copied"' },
      });
    });

    it('gives the fork no clip when its source has none', async () => {
      await service.fork(uuidOf(2), uuidOf(9));

      expect(s3ServiceMock.uploadFile).not.toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `projects/${uuidOf(50)}/clip` }),
      );
    });

    it('still forks, and says so in the log, when the cover and the clip cannot be copied', async () => {
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      s3ServiceMock.fileExists.mockRejectedValue(new Error('store down'));

      await expect(service.fork(uuidOf(2), uuidOf(9))).resolves.toBe(forked);

      expect(warned.mock.calls.map(([message]) => String(message).split(' ')[0])).toEqual([
        'Cover',
        'Clip',
      ]);
      warned.mockRestore();
    });

    it('still copies the clip when the cover cannot be copied', async () => {
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      s3ServiceMock.fileExists.mockImplementation(async (key: string) => {
        if (key === `projects/${uuidOf(2)}/image`) {
          throw new Error('store down');
        }
        return true;
      });

      await service.fork(uuidOf(2), uuidOf(9));

      expect(s3ServiceMock.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: `projects/${uuidOf(50)}/clip` }),
      );
      warned.mockRestore();
    });
  });
});
