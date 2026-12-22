import { BadRequestException } from '@nestjs/common';

import { aProject } from '../../../test/project-mocks';
import { uuidOf, uuidsOf as ids } from '../../../test/uuid';
import { NO_RELEASE_ID } from '../../common/ids';
import { PresenceService } from '../../presence/presence.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CollectionsService } from '../collections/collections.service';
import { CollectionPreviewDto } from '../collections/dto/collection.dto';
import { FriendsService } from '../friends/friends.service';
import { HubService } from '../project/hub.service';
import { publishedFor, ReleaseProject } from '../project/project-select';
import { HubFeedService } from './hub-feed.service';
import { HeroCandidate, HubSnapshotPayload } from './hub-snapshot';
import { HubSnapshotService } from './hub-snapshot.service';

const NOW = new Date('2026-11-20T12:00:00Z');
const ME = uuidOf(1);

/** A game on the hub as the project module hands it over, private fields included. */
const release = (id: number, overrides: Partial<ReleaseProject> = {}): ReleaseProject => ({
  ...aProject({
    id: uuidOf(id),
    name: `Game ${id}`,
    publishedAt: new Date('2026-10-01T00:00:00Z'),
  }),
  tags: [],
  contentBytes: 12,
  releaseContentHash: 'hash',
  releaseRevision: 3,
  commentCount: 0,
  forkCount: 0,
  coverUrl: `https://cdn.test/projects/${uuidOf(id)}/image?v=1`,
  clipUrl: null,
  disk: null,
  ...overrides,
});

/** A public collection as a list shows it, owned by someone of its own. */
const collection = (index: number, gameCount = 5): CollectionPreviewDto => ({
  id: `c${index}`,
  title: `Collection ${index}`,
  description: null,
  visibility: 'PUBLIC',
  hiddenAt: null,
  owner: { id: uuidOf(500 + index), username: `owner${index}` },
  gameCount,
  createdAt: NOW,
  updatedAt: NOW,
  games: [],
});

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

const idRange = (from: number, to: number): string[] => ids(...range(from, to));

/** A game the day kept for the hero, of an author of its own, out for `daysOut` days at midnight. */
const kept = (id: number, score: number, daysOut: number): HeroCandidate => ({
  id: uuidOf(id),
  authorId: uuidOf(1000 + id),
  score,
  daysOut,
});

describe('HubFeedService', () => {
  /** The games on the hub; an id missing from it reads as a game that left. */
  let onHub: Map<string, ReleaseProject>;
  let payload: HubSnapshotPayload;

  const prisma = {
    analyticsUserDaily: { groupBy: jest.fn() },
    project: { findMany: jest.fn() },
  };
  const snapshots = { today: jest.fn() };
  const hubService = {
    fetchReleasesByIds: jest.fn(),
    fetchPublishedGamesPaginated: jest.fn(),
    gamesHiddenFrom: jest.fn(),
  };
  const friendsService = { friendIdsOf: jest.fn() };
  const presence = { get: jest.fn() };
  /** The collections of the public list; an id missing from it reads as one that left. */
  let listed: CollectionPreviewDto[];
  const collections = { listedByIds: jest.fn(), countHiddenFrom: jest.fn() };
  let service: HubFeedService;

  /** What friends played lately, as the grouping by game and friend answers it. */
  const friendsPlayed = (...rows: [release: number, user: number, activeMs?: bigint][]): void => {
    prisma.analyticsUserDaily.groupBy.mockImplementation(async ({ by }: { by: string[] }) =>
      by.includes('userId')
        ? rows.map(([played, user, activeMs]) => ({
            releaseId: uuidOf(played),
            userId: uuidOf(user),
            _sum: { activeMs: activeMs ?? 60_000n },
          }))
        : [],
    );
  };

  beforeEach(() => {
    jest.resetAllMocks();
    onHub = new Map(range(1, 60).map((id) => [uuidOf(id), release(id)]));
    payload = {
      popular: {
        '7d': idRange(1, 8),
        '30d': idRange(1, 30),
        '90d': idRange(1, 40),
        '365d': idRange(1, 50),
      },
      trending: idRange(31, 42),
      hero: [
        ...range(51, 54).map((id) => kept(id, 500 - id, 10)),
        ...range(31, 34).map((id) => kept(id, 100 - id, 200)),
      ],
      heroBest: 449,
      tags: [
        { tag: 'arcade', total: 4, games: ids(3, 33, 35, 52) },
        { tag: 'puzzle', total: 3, games: ids(5, 6, 7) },
      ],
      collections: { total: 0, ids: [] },
    };
    listed = [];
    collections.countHiddenFrom.mockResolvedValue(0);
    hubService.gamesHiddenFrom.mockResolvedValue(new Map());
    collections.listedByIds.mockImplementation(async (_viewer: string | null, asked: string[]) =>
      asked.flatMap((id) => listed.find((one) => one.id === id) ?? []),
    );
    snapshots.today.mockImplementation(async () => ({ day: '2026-11-20', payload }));
    hubService.fetchReleasesByIds.mockImplementation(
      async (_viewer: string | null, asked: string[]) => asked.flatMap((id) => onHub.get(id) ?? []),
    );
    friendsService.friendIdsOf.mockResolvedValue([]);
    presence.get.mockReturnValue(null);
    prisma.analyticsUserDaily.groupBy.mockResolvedValue([]);
    prisma.project.findMany.mockResolvedValue([]);

    service = new HubFeedService(
      prisma as unknown as PrismaService,
      snapshots as unknown as HubSnapshotService,
      hubService as unknown as HubService,
      friendsService as unknown as FriendsService,
      presence as unknown as PresenceService,
      collections as unknown as CollectionsService,
    );
  });

  const heroOf = async (viewer: string | null): Promise<[string, string][]> =>
    (await service.feed(viewer, NOW)).hero.map((slot) => [slot.reason, slot.game.id]);

  describe('feed, signed out', () => {
    /** A game that reached the hub `hoursAgo` before now, as the hero reads it. */
    const releasedAgo = (id: number, hoursAgo: number, author = 1000 + id): object => ({
      id: uuidOf(id),
      userId: uuidOf(author),
      firstPublishedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000),
    });

    it('stacks the four games that score most for the hero', async () => {
      await expect(heroOf(null)).resolves.toEqual([
        ['NEW_AND_RISING', uuidOf(51)],
        ['NEW_AND_RISING', uuidOf(52)],
        ['NEW_AND_RISING', uuidOf(53)],
        ['NEW_AND_RISING', uuidOf(54)],
      ]);
    });

    it('says of a game long out that it trends', async () => {
      payload.hero = [kept(51, 50, 10), kept(31, 40, 200)];

      await expect(heroOf(null)).resolves.toEqual([
        ['NEW_AND_RISING', uuidOf(51)],
        ['TRENDING', uuidOf(31)],
      ]);
    });

    it('puts first the games that came out since the day was drawn, the latest ahead', async () => {
      prisma.project.findMany.mockResolvedValue([releasedAgo(59, 1), releasedAgo(60, 6)]);

      await expect(heroOf(null)).resolves.toEqual([
        ['NEW_AND_RISING', uuidOf(59)],
        ['NEW_AND_RISING', uuidOf(60)],
        ['NEW_AND_RISING', uuidOf(51)],
        ['NEW_AND_RISING', uuidOf(52)],
      ]);
      expect(prisma.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            publishedAt: { not: null },
            hiddenAt: null,
            firstPublishedAt: { gte: new Date('2026-11-20T00:00:00Z') },
          },
        }),
      );
    });

    it('counts once a game the day kept that came out since', async () => {
      payload.hero = [kept(59, 0, -0.25), kept(51, 300, 10)];
      prisma.project.findMany.mockResolvedValue([releasedAgo(59, 6)]);

      await expect(heroOf(null)).resolves.toEqual([
        ['NEW_AND_RISING', uuidOf(59)],
        ['NEW_AND_RISING', uuidOf(51)],
      ]);
    });

    it('keeps ahead a game nobody played that came out the night before', async () => {
      payload.hero = [kept(59, 0, 0), kept(51, 600, 10), kept(52, 400, 10)];
      payload.heroBest = 600;

      expect((await heroOf(null)).map(([, id]) => id)).toEqual(ids(59, 51, 52));
    });

    it('gives a game less for its release as the days pass', async () => {
      // Three days out at noon: an eighth of the points of its release are left.
      payload.hero = [kept(59, 0, 2.5), kept(51, 600, 10), kept(52, 400, 10)];
      payload.heroBest = 600;

      expect((await heroOf(null)).map(([, id]) => id)).toEqual(ids(51, 52, 59));
    });

    it('counts the points of a release in the best score the day kept, not in the best of its page', async () => {
      // The best game of the day is not on the page: its author had two ahead of it.
      payload.hero = [kept(51, 100, 10), kept(59, 0, 2.5)];
      payload.heroBest = 1000;

      expect((await heroOf(null)).map(([, id]) => id)).toEqual(ids(59, 51));
    });

    it('leaves the games nothing is said of in the order the day kept them in', async () => {
      payload.hero = [kept(51, 5, 60), kept(45, 0, 60), kept(41, 0, 60)];

      expect((await heroOf(null)).map(([, id]) => id)).toEqual(ids(51, 45, 41));
    });

    it('stacks one game of an author while other authors have one', async () => {
      prisma.project.findMany.mockResolvedValue([
        releasedAgo(57, 1, 7),
        releasedAgo(58, 2, 7),
        releasedAgo(59, 3, 7),
      ]);

      expect((await heroOf(null)).map(([, id]) => id)).toEqual(ids(57, 51, 52, 53));
    });

    it('gives the place of a game that left the hub since the day was drawn to the next one', async () => {
      onHub.delete(uuidOf(52));

      await expect(heroOf(null)).resolves.toEqual([
        ['NEW_AND_RISING', uuidOf(51)],
        ['NEW_AND_RISING', uuidOf(53)],
        ['NEW_AND_RISING', uuidOf(54)],
        ['TRENDING', uuidOf(31)],
      ]);
    });

    it('opens on popular then trending, a page each, and names the tag shelves to fetch', async () => {
      const feed = await service.feed(null, NOW);

      expect(feed.day).toBe('2026-11-20');
      expect(feed.shelves.map(({ key, kind, total }) => [key, kind, total])).toEqual([
        ['popular', 'POPULAR', 30],
        ['trending', 'TRENDING', 12],
      ]);
      expect(feed.shelves[0]?.games.map((game) => game.id)).toEqual(idRange(1, 24));
      expect(feed.more).toEqual(['tag:arcade', 'tag:puzzle']);
    });

    it('says popular is ranked over the month, and no period of another shelf', async () => {
      const [popular, trending] = (await service.feed(null, NOW)).shelves;

      expect(popular?.period).toBe('30d');
      expect(trending).not.toHaveProperty('period');
    });

    it('leaves out a shelf with nothing to show', async () => {
      payload.trending = [];

      const feed = await service.feed(null, NOW);

      expect(feed.shelves.map((shelf) => shelf.key)).toEqual(['popular']);
    });

    it('leaves out a shelf whose games all left the hub since the day was drawn', async () => {
      payload.trending.forEach((id) => onHub.delete(id));
      onHub.delete(uuidOf(2));

      const feed = await service.feed(null, NOW);

      expect(feed.shelves.map((shelf) => shelf.key)).toEqual(['popular']);
      expect(feed.shelves[0]?.games.map((game) => game.id)).not.toContain(uuidOf(2));
    });

    describe('collections', () => {
      const putForward = (...drawn: CollectionPreviewDto[]): void => {
        listed = drawn;
        payload.collections = { total: 40, ids: drawn.map((one) => one.id) };
      };

      it('follow trending as one shelf of collections, in the order of the day', async () => {
        putForward(collection(2), collection(1));

        const feed = await service.feed(null, NOW);

        expect(feed.shelves.map((shelf) => shelf.key)).toEqual([
          'popular',
          'trending',
          'collections',
        ]);
        expect(feed.shelves[2]).toEqual({
          key: 'collections',
          kind: 'COLLECTIONS',
          total: 40,
          games: [],
          collections: [collection(2), collection(1)],
        });
      });

      it('have no shelf on a day without any', async () => {
        const feed = await service.feed(null, NOW);

        expect(feed.shelves.map((shelf) => shelf.kind)).not.toContain('COLLECTIONS');
      });

      it('leave out one that left the public list since the day was drawn', async () => {
        putForward(collection(1), collection(2));
        listed = [collection(2)];

        const feed = await service.feed(null, NOW);

        expect(feed.shelves[2]?.collections?.map((one) => one.id)).toEqual(['c2']);
      });

      it('leave out one that fell under three games on the hub', async () => {
        putForward(collection(1, 2), collection(2, 3));

        const feed = await service.feed(null, NOW);

        expect(feed.shelves[2]?.collections?.map((one) => one.id)).toEqual(['c2']);
      });

      it('have no shelf once every one drawn is gone', async () => {
        putForward(collection(1, 2));

        const feed = await service.feed(null, NOW);

        expect(feed.shelves.map((shelf) => shelf.key)).toEqual(['popular', 'trending']);
      });

      it('show twelve at most, the spare ones standing in for those that left', async () => {
        putForward(...range(1, 24).map((index) => collection(index, index === 3 ? 0 : 5)));

        const feed = await service.feed(null, NOW);

        expect(feed.shelves[2]?.collections?.map((one) => one.id)).toEqual(
          [1, 2, ...range(4, 13)].map((index) => `c${index}`),
        );
      });
    });

    it('reads nothing about anyone', async () => {
      await service.feed(null, NOW);

      expect(prisma.analyticsUserDaily.groupBy).not.toHaveBeenCalled();
      expect(friendsService.friendIdsOf).not.toHaveBeenCalled();
      expect(presence.get).not.toHaveBeenCalled();
    });

    it('hands out the card of a game, not what only its authors may read', async () => {
      const feed = await service.feed(null, NOW);
      const cards = [
        ...feed.hero.map((slot) => slot.game),
        ...feed.shelves.flatMap((shelf) => shelf.games),
      ];

      expect(cards).not.toHaveLength(0);
      for (const card of cards) {
        expect(card).not.toHaveProperty('contentBytes');
        expect(card).not.toHaveProperty('releaseContentHash');
        expect(card).not.toHaveProperty('releaseRevision');
        expect(card.coverUrl).toBe(`https://cdn.test/projects/${card.id}/image?v=1`);
      }
    });

    it('hands out the disk and the clip a game was given, and none for a game without', async () => {
      onHub.set(
        uuidOf(1),
        release(1, {
          disk: { color: '#ffd100', finish: 'gold' },
          clipUrl: `https://cdn.test/projects/${uuidOf(1)}/clip?v=2`,
        }),
      );

      const [popular] = (await service.feed(null, NOW)).shelves;

      expect(popular?.games.find((game) => game.id === uuidOf(1))).toMatchObject({
        disk: { color: '#ffd100', finish: 'gold' },
        clipUrl: `https://cdn.test/projects/${uuidOf(1)}/clip?v=2`,
      });
      expect(popular?.games.find((game) => game.id === uuidOf(2))).toMatchObject({
        disk: null,
        clipUrl: null,
      });
    });
  });

  describe('feed, signed in', () => {
    it('stacks the hero anyone gets', async () => {
      await expect(heroOf(ME)).resolves.toEqual(await heroOf(null));
    });

    it('puts what friends play on a shelf of its own, the most shared first', async () => {
      friendsService.friendIdsOf.mockResolvedValue(ids(2, 3, 4));
      friendsPlayed([12, 2], [14, 2], [14, 3], [14, 4], [12, 3], [16, 4, 999_000n]);

      const feed = await service.feed(ME, NOW);

      expect(feed.shelves.map((shelf) => shelf.key)).toEqual(['popular', 'friends', 'trending']);
      expect(feed.shelves[1]).toMatchObject({ kind: 'FRIENDS', total: 3 });
      expect(feed.shelves[1]?.games.map((game) => game.id)).toEqual(ids(14, 12, 16));
    });

    it('puts first the games friends are in right now', async () => {
      friendsService.friendIdsOf.mockResolvedValue(ids(2, 3));
      friendsPlayed([14, 2], [14, 3]);
      presence.get.mockImplementation((userId: string) =>
        userId === uuidOf(3)
          ? { kind: 'PLAYING', releaseId: uuidOf(20) }
          : { kind: 'BUILDING', releaseId: null },
      );

      const feed = await service.feed(ME, NOW);

      expect(feed.shelves[1]?.games.map((game) => game.id)).toEqual(ids(20, 14));
    });

    it('reads the play history of friends only, over two weeks', async () => {
      friendsService.friendIdsOf.mockResolvedValue(ids(2, 3));

      await service.feed(ME, NOW);

      expect(friendsService.friendIdsOf).toHaveBeenCalledWith(ME, 'activity');
      expect(prisma.analyticsUserDaily.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ['releaseId', 'userId'],
          where: {
            userId: { in: ids(2, 3) },
            releaseId: { not: NO_RELEASE_ID },
            day: { gte: new Date('2026-11-06T12:00:00Z') },
          },
        }),
      );
    });

    it('shows no friends shelf when no friend has a play history, which only consent creates', async () => {
      friendsService.friendIdsOf.mockResolvedValue(ids(2, 3));

      const feed = await service.feed(ME, NOW);

      expect(feed.shelves.map((shelf) => shelf.key)).toEqual(['popular', 'trending']);
    });

    it('asks for the games that came out since as the reader is shown them', async () => {
      await service.feed(uuidOf(9), NOW);

      expect(prisma.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining(publishedFor(uuidOf(9))) }),
      );
    });
  });

  describe('shelves', () => {
    it('answers the shelves asked for, in the order asked, a page each', async () => {
      const shelves = await service.shelves(['tag:puzzle', 'trending', 'tag:arcade'], null, NOW);

      expect(shelves).toEqual([
        expect.objectContaining({ key: 'tag:puzzle', kind: 'TAG', tag: 'puzzle', total: 3 }),
        expect.objectContaining({ key: 'trending', kind: 'TRENDING', total: 12 }),
        expect.objectContaining({ key: 'tag:arcade', kind: 'TAG', tag: 'arcade', total: 4 }),
      ]);
      expect(shelves[0]?.games.map((game) => game.id)).toEqual(ids(5, 6, 7));
      expect(shelves[1]).not.toHaveProperty('tag');
      expect(hubService.fetchReleasesByIds).toHaveBeenCalledTimes(1);
    });

    it('leaves out a tag the day has no shelf for, and the friends of nobody', async () => {
      const shelves = await service.shelves(['tag:unknown', 'friends', 'popular'], null, NOW);

      expect(shelves.map((shelf) => shelf.key)).toEqual(['popular']);
    });

    it('answers the friends shelf to a reader who has one', async () => {
      friendsService.friendIdsOf.mockResolvedValue(ids(2));
      friendsPlayed([14, 2]);

      const shelves = await service.shelves(['friends'], ME, NOW);

      expect(shelves).toEqual([expect.objectContaining({ key: 'friends', total: 1 })]);
    });

    it('refuses a key that names no shelf', async () => {
      await expect(service.shelves(['popular', 'tag:'], null, NOW)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.shelves(['staff-picks'], null, NOW)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('refuses the shelf of collections, which the public list of collections serves', async () => {
      await expect(service.shelves(['collections'], null, NOW)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('shelfPage', () => {
    const page = { projects: [release(4), release(8)], total: 57, page: 2, limit: 2 };

    beforeEach(() => hubService.fetchPublishedGamesPaginated.mockResolvedValue(page));

    it('pages the ranking of the month for popular', async () => {
      const result = await service.shelfPage('popular', null, { page: 2, limit: 5 }, NOW);

      expect(result).toMatchObject({
        key: 'popular',
        kind: 'POPULAR',
        period: '30d',
        total: 30,
        page: 2,
        limit: 5,
      });
      expect(result.games.map((game) => game.id)).toEqual(idRange(6, 10));
      expect(hubService.fetchPublishedGamesPaginated).not.toHaveBeenCalled();
    });

    it('pages the ranking of the period asked', async () => {
      const result = await service.shelfPage('popular', null, { period: '7d' }, NOW);

      expect(result).toMatchObject({ key: 'popular', period: '7d', total: 8 });
      expect(result.games.map((game) => game.id)).toEqual(idRange(1, 8));
    });

    it('pages every game on the hub for popular once a sort is asked', async () => {
      const result = await service.shelfPage(
        'popular',
        null,
        { page: 2, limit: 2, sort: 'popular' },
        NOW,
      );

      expect(hubService.fetchPublishedGamesPaginated).toHaveBeenCalledWith(
        null,
        2,
        2,
        {},
        'popular',
      );
      expect(result).toMatchObject({
        key: 'popular',
        kind: 'POPULAR',
        total: 57,
        page: 2,
        limit: 2,
      });
      expect(result).not.toHaveProperty('period');
      expect(result.games.map((game) => game.id)).toEqual(ids(4, 8));
      expect(result.games[0]).not.toHaveProperty('releaseContentHash');
      expect(snapshots.today).not.toHaveBeenCalled();
    });

    it('refuses a period on a shelf that has none, and beside a sort', async () => {
      await expect(
        service.shelfPage('trending', null, { period: '7d' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.shelfPage('popular', null, { period: '7d', sort: 'fresh' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('takes what a reader is not shown out before it cuts a page', async () => {
      const everyone = structuredClone(payload);
      hubService.gamesHiddenFrom.mockResolvedValue(new Map([[uuidOf(32), ['arcade']]]));

      const result = await service.shelfPage('trending', uuidOf(9), { page: 1, limit: 5 }, NOW);

      expect(result.total).toBe(11);
      expect(result.games.map((game) => game.id)).toEqual(ids(31, 33, 34, 35, 36));
      expect(payload).toEqual(everyone);
    });

    it('pages every game carrying the tag for a tag, in the order asked', async () => {
      const result = await service.shelfPage('tag:Action RPG', null, { sort: 'fresh' }, NOW);

      expect(hubService.fetchPublishedGamesPaginated).toHaveBeenCalledWith(
        null,
        undefined,
        24,
        { tags: ['Action RPG'] },
        'fresh',
      );
      expect(result).toMatchObject({ key: 'tag:Action RPG', kind: 'TAG', tag: 'Action RPG' });
    });

    it('pages the ranking of the day for trending', async () => {
      const result = await service.shelfPage('trending', null, { page: 2, limit: 5 }, NOW);

      expect(result).toMatchObject({ key: 'trending', total: 12, page: 2, limit: 5 });
      expect(result).not.toHaveProperty('period');
      expect(result.games.map((game) => game.id)).toEqual(idRange(36, 40));
      expect(hubService.fetchPublishedGamesPaginated).not.toHaveBeenCalled();
    });

    it('orders the games of the ranking as asked when a sort is given', async () => {
      await service.shelfPage('trending', null, { sort: 'name' }, NOW);

      expect(hubService.fetchPublishedGamesPaginated).toHaveBeenCalledWith(
        null,
        undefined,
        24,
        { ids: idRange(31, 42) },
        'name',
      );
    });

    it('answers an empty friends page to a reader who is signed out', async () => {
      const result = await service.shelfPage('friends', null, {}, NOW);

      expect(result).toMatchObject({ key: 'friends', kind: 'FRIENDS', total: 0, games: [] });
      expect(friendsService.friendIdsOf).not.toHaveBeenCalled();
    });

    it('refuses a key that names no shelf', async () => {
      await expect(service.shelfPage('nope', null, {}, NOW)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });
});
