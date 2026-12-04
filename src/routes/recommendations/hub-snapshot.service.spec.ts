import { Logger } from '@nestjs/common';
import { HubSnapshot } from '@prisma/client';

import { uuidOf, uuidsOf as games } from '../../../test/uuid';
import { NO_RELEASE_ID } from '../../common/ids';
import { PrismaService } from '../../prisma/prisma.service';
import { CollectionsService } from '../collections/collections.service';
import { HubSnapshotService } from './hub-snapshot.service';
import { RecommendationsService } from './recommendations.service';

const NOW = new Date('2026-11-20T00:05:00Z');
const TODAY = new Date('2026-11-20T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

/** A published game as the catalogue query selects it. */
const catalogued = (id: number, overrides: object = {}): object => ({
  id: uuidOf(id),
  userId: uuidOf(100 + id),
  tags: ['draft-tag'],
  publishedTags: ['arcade'],
  publishedAt: new Date('2026-11-01T00:00:00Z'),
  firstPublishedAt: new Date('2026-10-21T00:00:00Z'),
  collaborators: [],
  ...overrides,
});

/** The author the catalogue gives a game. */
const authorOf = (game: number): string => uuidOf(100 + game);

/** The day `ageDays` before the one computed. */
const dayOf = (ageDays: number): Date => new Date(TODAY.getTime() - ageDays * DAY_MS);

/** A view of a game: who saw it, and how many days before the day computed. */
interface View {
  game: number;
  viewerKey: string;
  ageDays: number;
}

/** `count` browsers that each opened a game once, `ageDays` ago. */
const viewed = (game: number, ageDays: number, count: number): View[] =>
  Array.from({ length: count }, (_, viewer) => ({ game, viewerKey: `v:${viewer}`, ageDays }));

/** The version a row is written under. */
const VERSION = 4;

describe('HubSnapshotService', () => {
  /** The snapshot rows the table holds, by the millisecond of their day. */
  let rows: Map<number, HubSnapshot>;

  const prisma = {
    project: { findMany: jest.fn() },
    releaseView: { groupBy: jest.fn(), findMany: jest.fn() },
    analyticsAnonTally: { groupBy: jest.fn() },
    analyticsPlayDay: { findMany: jest.fn() },
    analyticsRollup: { groupBy: jest.fn() },
    like: { findMany: jest.fn() },
    comment: { findMany: jest.fn() },
    collectionItem: { findMany: jest.fn() },
    hubSnapshot: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
    },
  };
  const recommendations = { electGameOfTheWeek: jest.fn() };
  const collections = { listedWithGames: jest.fn() };
  let service: HubSnapshotService;
  /** The views the table holds. */
  let views: View[];

  beforeEach(() => {
    jest.resetAllMocks();
    rows = new Map();
    views = [...viewed(3, 1, 20), ...viewed(5, 1, 4), ...viewed(5, 4, 4)];
    prisma.project.findMany.mockResolvedValue(
      Array.from({ length: 40 }, (_, index) => catalogued(index + 1)),
    );
    // The table answers its three readings: views counted per game over some days, the views of
    // some viewers, and the last day each viewer saw each game.
    prisma.releaseView.groupBy.mockImplementation(
      async ({ by, where }: { by: string[]; where: { day: { gte: Date; lt: Date } } }) => {
        const asked = views.filter(
          ({ ageDays }) => dayOf(ageDays) >= where.day.gte && dayOf(ageDays) < where.day.lt,
        );
        const grouped = new Map<string, View[]>();
        for (const view of asked) {
          const key = by.includes('viewerKey') ? `${view.game}:${view.viewerKey}` : `${view.game}`;
          grouped.set(key, [...(grouped.get(key) ?? []), view]);
        }
        return [...grouped.values()].map((group) => ({
          projectId: uuidOf(group[0]!.game),
          viewerKey: group[0]!.viewerKey,
          _count: { _all: group.length },
          _max: { day: dayOf(Math.min(...group.map(({ ageDays }) => ageDays))) },
        }));
      },
    );
    prisma.releaseView.findMany.mockImplementation(
      async ({ where }: { where: { viewerKey: { in: string[] } } }) =>
        views
          .filter(({ viewerKey }) => where.viewerKey.in.includes(viewerKey))
          .map(({ game, viewerKey, ageDays }) => ({
            projectId: uuidOf(game),
            viewerKey,
            day: dayOf(ageDays),
          })),
    );
    prisma.analyticsAnonTally.groupBy.mockResolvedValue([]);
    prisma.analyticsPlayDay.findMany.mockResolvedValue([]);
    prisma.analyticsRollup.groupBy.mockResolvedValue([]);
    prisma.like.findMany.mockResolvedValue([]);
    prisma.comment.findMany.mockResolvedValue([]);
    prisma.collectionItem.findMany.mockResolvedValue([]);
    prisma.hubSnapshot.findUnique.mockImplementation(
      async ({ where }: { where: { day: Date } }) => rows.get(where.day.getTime()) ?? null,
    );
    prisma.hubSnapshot.upsert.mockImplementation(async ({ create }: { create: HubSnapshot }) => {
      rows.set(create.day.getTime(), create);
      return create;
    });
    prisma.hubSnapshot.deleteMany.mockResolvedValue({ count: 0 });
    collections.listedWithGames.mockResolvedValue([]);

    service = new HubSnapshotService(
      prisma as unknown as PrismaService,
      recommendations as unknown as RecommendationsService,
      collections as unknown as CollectionsService,
    );
  });

  describe('refresh', () => {
    it("writes the day's row under its UTC day, with the time it was computed", async () => {
      await service.refresh(new Date('2026-11-20T23:59:00Z'));

      expect([...rows.keys()]).toEqual([TODAY.getTime()]);
      expect(prisma.hubSnapshot.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { day: TODAY },
          create: expect.objectContaining({
            day: TODAY,
            computedAt: new Date('2026-11-20T23:59:00Z'),
          }),
        }),
      );
    });

    it('writes the same row when the day is computed again', async () => {
      await service.refresh(NOW);
      const first = rows.get(TODAY.getTime())?.payload;

      await service.refresh(new Date('2026-11-20T17:30:00Z'));

      expect(rows.size).toBe(1);
      expect(rows.get(TODAY.getTime())?.payload).toEqual(first);
      const [{ create, update }] = prisma.hubSnapshot.upsert.mock.calls[1] as [
        { create: HubSnapshot; update: Partial<HubSnapshot> },
      ];
      expect(update).toEqual({ computedAt: create.computedAt, payload: create.payload });
    });

    it('ranks the games people played over each period, the most played first', async () => {
      await service.refresh(NOW);

      const payload = rows.get(TODAY.getTime())?.payload as {
        popular: Record<string, string[]>;
        trending: string[];
      };
      expect(payload.popular).toEqual({
        '7d': games(3, 5),
        '30d': games(3, 5),
        '90d': games(3, 5),
        '365d': games(3, 5),
      });
      expect(payload.trending).toEqual(games(3, 5));
    });

    it('gives no score to a game fewer than three people played', async () => {
      views = [...viewed(3, 1, 2), ...viewed(3, 2, 2), ...viewed(3, 3, 2)];

      await service.refresh(NOW);

      const payload = rows.get(TODAY.getTime())?.payload as {
        popular: Record<string, string[]>;
        trending: string[];
      };
      expect(payload.popular['30d']).toEqual([]);
      expect(payload.trending).toEqual([]);
    });

    it('counts nothing an author did with their own game', async () => {
      const own = `u:${authorOf(3)}`;
      views = [
        ...viewed(3, 1, 2),
        ...[1, 2, 3, 4].map((ageDays) => ({ game: 3, viewerKey: own, ageDays })),
        ...viewed(5, 1, 3),
        { game: 5, viewerKey: own, ageDays: 1 },
      ];
      const yesterday = new Date('2026-11-19T12:00:00Z');
      prisma.like.findMany.mockResolvedValue([
        { projectId: uuidOf(3), userId: authorOf(3), createdAt: yesterday },
      ]);
      prisma.comment.findMany.mockResolvedValue([
        { projectId: uuidOf(3), authorId: authorOf(3), createdAt: yesterday },
      ]);
      prisma.project.findMany.mockImplementation(async ({ where }: { where: object }) =>
        'forkedFromId' in where
          ? [{ forkedFromId: uuidOf(3), userId: authorOf(3), createdAt: yesterday }]
          : [catalogued(3), catalogued(5)],
      );

      await service.refresh(NOW);

      // Without its author, game 3 has two players. The same person counts on someone else's.
      const payload = rows.get(TODAY.getTime())?.payload as { popular: Record<string, string[]> };
      expect(payload.popular['7d']).toEqual(games(5));
    });

    it('counts thirty minutes of a play at most, and none an author played', async () => {
      views = [...viewed(3, 1, 3), ...viewed(5, 1, 3)];
      const play = (game: number, minutes: number, userId: string | null = null): object => ({
        day: dayOf(1),
        activeMs: BigInt(minutes * 60_000),
        play: { releaseId: uuidOf(game), session: { visitor: { userId } } },
      });
      prisma.analyticsPlayDay.findMany.mockResolvedValue([
        play(3, 300),
        play(3, 60, authorOf(3)),
        play(5, 20),
        play(5, 20, authorOf(3)),
      ]);

      await service.refresh(NOW);

      const payload = rows.get(TODAY.getTime())?.payload as { popular: Record<string, string[]> };
      expect(payload.popular['7d']).toEqual(games(5, 3));
    });

    it('counts a comment once per person and per day', async () => {
      views = [...viewed(3, 1, 3), ...viewed(5, 1, 3)];
      const comment = (game: number, person: number, at: string): object => ({
        projectId: uuidOf(game),
        authorId: uuidOf(person),
        createdAt: new Date(at),
      });
      prisma.comment.findMany.mockResolvedValue([
        ...['08:00', '09:00', '10:00', '11:00'].map((time) =>
          comment(3, 900, `2026-11-19T${time}:00Z`),
        ),
        comment(5, 900, '2026-11-18T08:00:00Z'),
        comment(5, 900, '2026-11-19T08:00:00Z'),
      ]);

      await service.refresh(NOW);

      const payload = rows.get(TODAY.getTime())?.payload as { popular: Record<string, string[]> };
      expect(payload.popular['7d']).toEqual(games(5, 3));
    });

    it('adds the plays and the time of browsers that declined analytics', async () => {
      views = [];
      prisma.analyticsAnonTally.groupBy.mockImplementation(
        async ({ where }: { where: { minute: { gte: Date; lt: Date } } }) =>
          where.minute.gte.getTime() === dayOf(1).getTime()
            ? [{ releaseId: uuidOf(3), _sum: { playsStarted: 4, playMs: 600_000n } }]
            : [],
      );

      await service.refresh(NOW);

      const payload = rows.get(TODAY.getTime())?.payload as { popular: Record<string, string[]> };
      expect(payload.popular['7d']).toEqual(games(3));
    });

    it('reads a year of whole days before the day it computes, and raw analytics as far back as they are kept', async () => {
      await service.refresh(new Date('2026-11-20T18:00:00Z'));

      const year = { gte: new Date('2025-11-20T00:00:00Z'), lt: TODAY };
      const kept = new Date('2026-08-22T00:00:00Z');
      expect(prisma.like.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { createdAt: year } }),
      );
      expect(prisma.releaseView.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ by: ['projectId', 'viewerKey'], where: { day: year } }),
      );
      expect(prisma.analyticsPlayDay.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { day: { gte: kept, lt: TODAY } } }),
      );
      const tallied = prisma.analyticsAnonTally.groupBy.mock.calls.map(
        ([{ where }]: [{ where: { minute: { gte: Date } } }]) => where.minute.gte.getTime(),
      );
      expect(Math.min(...tallied)).toBe(kept.getTime());
      const rolledUp = prisma.analyticsRollup.groupBy.mock.calls.map(
        ([{ where }]: [{ where: { periodStart: object } }]) => where.periodStart,
      );
      expect(rolledUp).toEqual([{ gte: year.gte, lt: kept }]);
    });

    it('files a game under its released tags, else under the tags of its draft', async () => {
      prisma.project.findMany.mockResolvedValue([
        catalogued(1),
        catalogued(2),
        catalogued(3, { publishedTags: [], tags: ['arcade'] }),
        catalogued(4, { publishedTags: [], tags: ['solo'] }),
      ]);

      await service.refresh(NOW);

      const payload = rows.get(TODAY.getTime())?.payload as { tags: object[] };
      expect(payload.tags).toEqual([expect.objectContaining({ tag: 'arcade', total: 3 })]);
    });

    it('counts the days a game is out from its first publication, not from its latest release', async () => {
      prisma.project.findMany.mockResolvedValue([
        catalogued(3),
        catalogued(5, {
          firstPublishedAt: new Date('2026-09-01T00:00:00Z'),
          publishedAt: new Date('2026-11-19T00:00:00Z'),
        }),
      ]);

      await service.refresh(NOW);

      const payload = rows.get(TODAY.getTime())?.payload as {
        hero: { id: string; daysOut: number }[];
      };
      expect(payload.hero.map((game) => [game.id, game.daysOut])).toEqual([
        [uuidOf(3), 30],
        [uuidOf(5), 80],
      ]);
    });

    it('hands the vote the games that move most first', async () => {
      prisma.project.findMany.mockResolvedValue([catalogued(1), catalogued(3), catalogued(5)]);

      await service.refresh(NOW);

      expect(recommendations.electGameOfTheWeek).toHaveBeenCalledWith(games(3, 5, 1), NOW);
    });

    it('puts forward the public collections holding three games on the hub', async () => {
      collections.listedWithGames.mockResolvedValue([
        { id: 'trio', ownerId: uuidOf(1), games: games(1, 2, 3) },
        { id: 'pair', ownerId: uuidOf(2), games: games(1, 2) },
      ]);

      await service.refresh(NOW);

      const payload = rows.get(TODAY.getTime())?.payload as { collections: object };
      expect(payload.collections).toEqual({ total: 2, ids: ['trio'] });
    });

    it('leaves out the anonymous plays counted outside a game', async () => {
      await service.refresh(NOW);

      expect(prisma.analyticsAnonTally.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ releaseId: { not: NO_RELEASE_ID } }),
        }),
      );
    });

    it('drops the snapshots older than sixty days', async () => {
      await service.refresh(NOW);

      expect(prisma.hubSnapshot.deleteMany).toHaveBeenCalledWith({
        where: { day: { lt: new Date('2026-09-21T00:00:00Z') } },
      });
    });

    it('halves the weight of what opened a shelf in the row of the day before', async () => {
      collections.listedWithGames.mockResolvedValue([
        { id: 'one', ownerId: uuidOf(1), games: games(1, 2, 3) },
        { id: 'two', ownerId: uuidOf(2), games: games(1, 2, 3) },
      ]);
      const openers: unknown[] = [];

      for (let offset = 0; offset < 300; offset++) {
        await service.refresh(new Date(NOW.getTime() + offset * DAY_MS));
        const row = rows.get(TODAY.getTime() + offset * DAY_MS);
        openers.push((row?.payload as { collections: { ids: string[] } }).collections.ids[0]);
      }

      const repeats = openers.filter((opener, index) => index > 0 && opener === openers[index - 1]);
      expect(repeats.length).toBeGreaterThan(70);
      expect(repeats.length).toBeLessThan(130);
    });

    it('keeps the last snapshot and says so when the day cannot be computed', async () => {
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      prisma.project.findMany.mockRejectedValue(new Error('database away'));

      await expect(service.refresh(NOW)).resolves.toBeUndefined();

      expect(prisma.hubSnapshot.upsert).not.toHaveBeenCalled();
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('database away'));
      warned.mockRestore();
    });
  });

  describe('today', () => {
    it('answers the stored row of the day without computing anything', async () => {
      const payload = { trending: games(9), collections: { total: 1, ids: ['one'] } };
      rows.set(TODAY.getTime(), {
        day: TODAY,
        computedAt: NOW,
        payload: { version: VERSION, ...payload },
      });

      await expect(service.today(new Date('2026-11-20T15:00:00Z'))).resolves.toEqual({
        day: '2026-11-20',
        payload,
      });
      expect(prisma.project.findMany).not.toHaveBeenCalled();
      expect(recommendations.electGameOfTheWeek).not.toHaveBeenCalled();
    });

    it('draws the day again when its row is of an earlier version', async () => {
      rows.set(TODAY.getTime(), {
        day: TODAY,
        computedAt: NOW,
        payload: { popular: { total: 1, games: games(9) } },
      });

      const { payload } = await service.today(NOW);

      expect(payload.popular['30d']).toEqual(games(3, 5));
      expect(prisma.hubSnapshot.upsert).toHaveBeenCalledTimes(1);
    });

    it('answers a day it just computed as it answers one read from its row', async () => {
      const computed = await service.today(NOW);

      await expect(service.today(NOW)).resolves.toEqual(computed);
      expect(prisma.hubSnapshot.upsert).toHaveBeenCalledTimes(1);
    });

    it('computes a day that has no row yet, once for everyone asking meanwhile', async () => {
      const answers = await Promise.all([
        service.today(NOW),
        service.today(NOW),
        service.today(NOW),
      ]);

      expect(prisma.hubSnapshot.upsert).toHaveBeenCalledTimes(1);
      expect(recommendations.electGameOfTheWeek).toHaveBeenCalledTimes(1);
      expect(answers[0]?.day).toBe('2026-11-20');
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
    });

    it('computes again when the row of the day was removed', async () => {
      await service.today(NOW);
      rows.clear();

      await service.today(NOW);

      expect(prisma.hubSnapshot.upsert).toHaveBeenCalledTimes(2);
    });
  });

  describe('at start', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('computes the day when it has no snapshot', async () => {
      jest.setSystemTime(NOW);
      service.onApplicationBootstrap();

      await jest.advanceTimersByTimeAsync(60_000);

      expect([...rows.keys()]).toEqual([TODAY.getTime()]);
    });

    it('leaves a day that has its snapshot alone', async () => {
      jest.setSystemTime(NOW);
      rows.set(TODAY.getTime(), { day: TODAY, computedAt: NOW, payload: { version: VERSION } });
      service.onApplicationBootstrap();

      await jest.advanceTimersByTimeAsync(60_000);

      expect(prisma.hubSnapshot.upsert).not.toHaveBeenCalled();
    });

    it('computes nothing once the server is shutting down', async () => {
      service.onApplicationBootstrap();
      service.onApplicationShutdown();

      await jest.advanceTimersByTimeAsync(60_000);

      expect(prisma.hubSnapshot.findUnique).not.toHaveBeenCalled();
    });
  });
});
