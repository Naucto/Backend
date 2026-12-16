import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { HubSnapshot, Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { releaseViewKeyOfUser } from '../analytics/analytics-erasure.service';
import { RAW_RETENTION_DAYS } from '../analytics/analytics-purge.service';
import { CollectionsService } from '../collections/collections.service';
import { hubTags } from '../project/hub-fields';
import { LIVE_COMMENT, PUBLISHED } from '../project/project-select';
import { HUB_PERIODS, HubPeriod, PERIOD_DAYS } from './hub-period';
import {
  activity,
  AgedSignals,
  engagement,
  PLAY_MS_MAX,
  popularity,
  Signals,
  total,
  trending,
  TRENDING_WINDOW_DAYS,
  USUAL_DEPTH_DAYS,
  within,
} from './hub-scoring';
import { composeSnapshot, HubCandidate, HubSnapshotPayload } from './hub-snapshot';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days a snapshot is kept: what the hub showed stays answerable for two months. */
const RETENTION_DAYS = 60;

/** Lets the server finish starting before a day without a snapshot is computed. */
const CATCH_UP_DELAY_MS = 10_000;

/**
 * Bumped when a day is drawn by other rules or kept in another shape. A row of an earlier version
 * is not read: the day in progress is drawn again, and the day before it rests no opener.
 */
const SNAPSHOT_VERSION = 5;

/** Every span the distinct players of a game are counted over. */
const SPANS = [...new Set([...Object.values(PERIOD_DAYS), TRENDING_WINDOW_DAYS])];

/** The longest of them: how far back a day is read. */
const DEPTH_DAYS = Math.max(...SPANS);

/** Whole days before the day computed that are added up together, the oldest `ageDays` back. */
interface AgeRange {
  ageDays: number;
  from: Date;
  to: Date;
}

/** Something a person did with a game at some instant. */
interface Gesture {
  projectId: string;
  personId: string;
  at: Date;
}

/** What the days before the one computed say of the games on the hub. */
interface HubSignals {
  /** The rows of each game, one per stretch of days something happened in. */
  aged: Map<string, AgedSignals[]>;
  /** How many players opened a game over a span, by `playersKey`. */
  players: Map<string, number>;
  /** What the authors of a game hold of its counters since it came out. */
  own: Map<string, Signals>;
}

const playersKey = (projectId: string, span: number): string => `${projectId}:${span}`;

const daysBefore = (day: Date, days: number): Date => new Date(day.getTime() - days * DAY_MS);

/**
 * The stretches the signals of a day are added up over: each day of the trending window on its
 * own, then what completes the weeks trending is compared with, then each longer span.
 */
function ageRanges(day: Date): AgeRange[] {
  const ages = [
    ...Array.from({ length: TRENDING_WINDOW_DAYS }, (_, index) => index + 1),
    ...[...new Set([USUAL_DEPTH_DAYS, ...SPANS])]
      .filter((span) => span > TRENDING_WINDOW_DAYS)
      .sort((a, b) => a - b),
  ];

  return ages.map((ageDays, index) => ({
    ageDays,
    from: daysBefore(day, ageDays),
    to: daysBefore(day, ages[index - 1] ?? 0),
  }));
}

/** The UTC day of an instant, at its midnight. */
function utcDay(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

/** What a row holds, or nothing for a row of an earlier version. */
function payloadOf(snapshot: HubSnapshot | null): HubSnapshotPayload | null {
  const { version, ...payload } = (snapshot?.payload ?? {}) as Partial<HubSnapshotPayload> & {
    version?: number;
  };

  return version === SNAPSHOT_VERSION ? (payload as HubSnapshotPayload) : null;
}

/**
 * Computes the hub once per UTC day and keeps it: the shelves a day shows are drawn when the day
 * starts and read from its row afterwards, so every visitor of a day sees the same hub. Only whole
 * days before the one computed feed it, which makes computing a day again write the same row.
 */
@Injectable()
export class HubSnapshotService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(HubSnapshotService.name);
  private catchUp: NodeJS.Timeout | null = null;
  private computing: { day: number; payload: Promise<HubSnapshotPayload> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly collections: CollectionsService,
  ) {}

  onApplicationBootstrap(): void {
    this.catchUp = setTimeout(
      () =>
        void this.today().catch((error: unknown) =>
          this.logger.warn(`Hub snapshot not computed at start: ${String(error)}`),
        ),
      CATCH_UP_DELAY_MS,
    );
    this.catchUp.unref();
  }

  onApplicationShutdown(): void {
    if (this.catchUp) {
      clearTimeout(this.catchUp);
    }
  }

  /**
   * What the whole days before `day` say of the games `authorsOf` names, a year back, and what
   * their authors did with them at any time. Nothing an author did with their own game is counted,
   * nor anything a browser that declined analytics did. Time played is read as far back as the
   * plays are kept: the rollups that outlive them add up authors, plays of any length and
   * browsers nobody is behind, so they are not read.
   */
  private async readSignals(day: Date, authorsOf: Map<string, Set<string>>): Promise<HubSignals> {
    const from = daysBefore(day, DEPTH_DAYS);
    const rawFrom = daysBefore(day, Math.min(RAW_RETENTION_DAYS, DEPTH_DAYS));
    const year = { gte: from, lt: day };
    const ranges = ageRanges(day);
    const authorKeys = new Map(
      [...authorsOf].map(([projectId, authors]) => [
        projectId,
        new Set([...authors].map(releaseViewKeyOfUser)),
      ]),
    );

    const everyAuthor = [...new Set([...authorsOf.values()].flatMap((authors) => [...authors]))];

    const [
      views,
      ownViews,
      viewers,
      played,
      likes,
      comments,
      saves,
      forks,
      ownLikes,
      ownComments,
      ownForks,
    ] = await Promise.all([
      Promise.all(
        ranges.map(async (range) => ({
          range,
          rows: await this.prisma.releaseView.groupBy({
            by: ['projectId'],
            where: { day: { gte: range.from, lt: range.to } },
            _count: { _all: true },
          }),
        })),
      ),
      this.prisma.releaseView.findMany({
        where: { viewerKey: { in: everyAuthor.map(releaseViewKeyOfUser) } },
        select: { projectId: true, viewerKey: true, day: true },
      }),
      this.prisma.releaseView.groupBy({
        by: ['projectId', 'viewerKey'],
        where: { day: year },
        _max: { day: true },
      }),
      this.prisma.analyticsPlayDay.findMany({
        where: { day: { gte: rawFrom, lt: day } },
        select: {
          day: true,
          activeMs: true,
          play: {
            select: {
              releaseId: true,
              session: { select: { visitor: { select: { userId: true } } } },
            },
          },
        },
      }),
      this.prisma.like.findMany({
        where: { createdAt: year },
        select: { projectId: true, userId: true, createdAt: true },
      }),
      this.prisma.comment.findMany({
        where: { ...LIVE_COMMENT, createdAt: year },
        select: { projectId: true, authorId: true, createdAt: true },
      }),
      this.prisma.collectionItem.findMany({
        where: { addedAt: year, collection: { hiddenAt: null } },
        select: { projectId: true, addedAt: true, collection: { select: { ownerId: true } } },
      }),
      this.prisma.project.findMany({
        where: { forkedFromId: { not: null }, createdAt: year },
        select: { forkedFromId: true, userId: true, createdAt: true },
      }),
      this.prisma.like.findMany({
        where: { userId: { in: everyAuthor } },
        select: { projectId: true, userId: true },
      }),
      this.prisma.comment.findMany({
        where: { ...LIVE_COMMENT, authorId: { in: everyAuthor } },
        select: { projectId: true, authorId: true },
      }),
      this.prisma.project.findMany({
        where: { forkedFromId: { not: null }, userId: { in: everyAuthor } },
        select: { forkedFromId: true, userId: true },
      }),
    ]);

    const sums = new Map<string, Map<number, Signals>>();
    const add = (
      projectId: string,
      at: AgeRange | Date,
      signal: keyof Signals,
      amount: number,
    ): void => {
      const range = at instanceof Date ? ranges.find(({ from, to }) => at >= from && at < to) : at;
      if (!range || !authorsOf.has(projectId)) {
        return;
      }
      const ofGame = sums.get(projectId) ?? new Map<number, Signals>();
      const held = ofGame.get(range.ageDays) ?? total([]);
      held[signal] += amount;
      sums.set(projectId, ofGame.set(range.ageDays, held));
    };
    /** Counts a gesture once per person and per day, unless an author of the game made it. */
    const seen = new Set<string>();
    const addGestures = (signal: keyof Signals, gestures: Gesture[]): void => {
      for (const { projectId, personId, at } of gestures) {
        const once = `${signal}:${projectId}:${personId}:${utcDay(at).getTime()}`;
        if (!seen.has(once) && !authorsOf.get(projectId)?.has(personId)) {
          seen.add(once);
          add(projectId, at, signal, 1);
        }
      }
    };

    for (const { range, rows } of views) {
      for (const row of rows) {
        add(row.projectId, range, 'visits', row._count._all);
      }
    }
    const own = new Map<string, Signals>();
    const addOwn = (projectId: string, signal: keyof Signals): void => {
      const held = own.get(projectId) ?? total([]);
      held[signal] += 1;
      own.set(projectId, held);
    };
    const ownViewers = new Set<string>();
    for (const view of ownViews) {
      if (authorKeys.get(view.projectId)?.has(view.viewerKey)) {
        add(view.projectId, view.day, 'visits', -1);
        const viewer = `${view.projectId}:${view.viewerKey}`;
        if (!ownViewers.has(viewer)) {
          ownViewers.add(viewer);
          addOwn(view.projectId, 'visits');
        }
      }
    }
    for (const like of ownLikes) {
      if (authorsOf.get(like.projectId)?.has(like.userId)) {
        addOwn(like.projectId, 'likes');
      }
    }
    for (const comment of ownComments) {
      if (authorsOf.get(comment.projectId)?.has(comment.authorId)) {
        addOwn(comment.projectId, 'comments');
      }
    }
    for (const fork of ownForks) {
      if (fork.forkedFromId && authorsOf.get(fork.forkedFromId)?.has(fork.userId)) {
        addOwn(fork.forkedFromId, 'forks');
      }
    }
    for (const { day: playedOn, activeMs, play } of played) {
      const player = play.session.visitor.userId;
      if (player === null || !authorsOf.get(play.releaseId)?.has(player)) {
        add(play.releaseId, playedOn, 'playMs', Math.min(Number(activeMs), PLAY_MS_MAX));
      }
    }
    addGestures(
      'likes',
      likes.map((like) => ({
        projectId: like.projectId,
        personId: like.userId,
        at: like.createdAt,
      })),
    );
    addGestures(
      'comments',
      comments.map((comment) => ({
        projectId: comment.projectId,
        personId: comment.authorId,
        at: comment.createdAt,
      })),
    );
    addGestures(
      'saves',
      saves.map((item) => ({
        projectId: item.projectId,
        personId: item.collection.ownerId,
        at: item.addedAt,
      })),
    );
    addGestures(
      'forks',
      forks.flatMap((fork) =>
        fork.forkedFromId
          ? [{ projectId: fork.forkedFromId, personId: fork.userId, at: fork.createdAt }]
          : [],
      ),
    );

    const players = new Map<string, number>();
    for (const { projectId, viewerKey, _max } of viewers) {
      if (!_max.day || authorKeys.get(projectId)?.has(viewerKey)) {
        continue;
      }
      for (const span of SPANS) {
        if (_max.day >= daysBefore(day, span)) {
          const key = playersKey(projectId, span);
          players.set(key, (players.get(key) ?? 0) + 1);
        }
      }
    }

    return {
      aged: new Map(
        [...sums].map(([projectId, ofGame]) => [
          projectId,
          [...ofGame].map(([ageDays, signals]) => ({ ...signals, ageDays })),
        ]),
      ),
      players,
      own,
    };
  }

  /** The games on the hub with what the whole days before `day` say of them. */
  private async readCandidates(day: Date): Promise<HubCandidate[]> {
    const games = await this.prisma.project.findMany({
      where: PUBLISHED,
      select: {
        id: true,
        userId: true,
        tags: true,
        publishedTags: true,
        publishedAt: true,
        firstPublishedAt: true,
        uniquePlayers: true,
        likes: true,
        collaborators: { select: { id: true } },
        _count: { select: { forks: true, comments: { where: LIVE_COMMENT } } },
      },
    });
    const signals = await this.readSignals(
      day,
      new Map(
        games.map((game) => [
          game.id,
          new Set([game.userId, ...game.collaborators.map((author) => author.id)]),
        ]),
      ),
    );

    return games.map((game) => {
      const aged = signals.aged.get(game.id) ?? [];
      const own = signals.own.get(game.id) ?? total([]);
      const playersOver = (span: number): number =>
        signals.players.get(playersKey(game.id, span)) ?? 0;

      return {
        id: game.id,
        authorId: game.userId,
        tags: hubTags(game),
        popularity: Object.fromEntries(
          HUB_PERIODS.map((period) => {
            const span = PERIOD_DAYS[period];

            return [
              period,
              popularity({ ...total(within(aged, span)), players: playersOver(span) }),
            ];
          }),
        ) as Record<HubPeriod, number>,
        activity: activity(within(aged, TRENDING_WINDOW_DAYS)),
        trending: trending(aged, playersOver(TRENDING_WINDOW_DAYS)),
        allTime: engagement({
          ...total([]),
          visits: Math.max(game.uniquePlayers - own.visits, 0),
          likes: Math.max(game.likes - own.likes, 0),
          comments: Math.max(game._count.comments - own.comments, 0),
          forks: Math.max(game._count.forks - own.forks, 0),
        }),
        daysOut:
          (day.getTime() - (game.firstPublishedAt ?? game.publishedAt ?? day).getTime()) / DAY_MS,
      };
    });
  }

  /** Computes `day`, writes its row over any it already has, and drops the rows past retention. */
  private async write(day: Date, now: Date): Promise<HubSnapshotPayload> {
    const [candidates, collections] = await Promise.all([
      this.readCandidates(day),
      this.collections.listedWithGames(),
    ]);

    const yesterday = await this.prisma.hubSnapshot.findUnique({
      where: { day: new Date(day.getTime() - DAY_MS) },
    });
    const payload = composeSnapshot(
      candidates,
      collections,
      day.toISOString().slice(0, 10),
      payloadOf(yesterday),
    );
    const stored = { version: SNAPSHOT_VERSION, ...payload } as unknown as Prisma.InputJsonObject;

    await this.prisma.hubSnapshot.upsert({
      where: { day },
      create: { day, computedAt: now, payload: stored },
      update: { computedAt: now, payload: stored },
    });
    await this.prisma.hubSnapshot.deleteMany({
      where: { day: { lt: new Date(day.getTime() - RETENTION_DAYS * DAY_MS) } },
    });

    return payload;
  }

  /**
   * One computation of a day at a time, joined by whoever asks while it runs: a day reads a year
   * of signals, which every reader of a hub without a row would otherwise start again. Holds
   * while the backend runs as one instance.
   */
  private compute(day: Date, now: Date): Promise<HubSnapshotPayload> {
    if (this.computing?.day === day.getTime()) {
      return this.computing.payload;
    }

    const payload = this.write(day, now).finally(() => {
      if (this.computing?.day === day.getTime()) {
        this.computing = null;
      }
    });
    this.computing = { day: day.getTime(), payload };

    return payload;
  }

  @Cron('0 5 0 * * *', { timeZone: 'UTC' })
  async refresh(now = new Date()): Promise<void> {
    try {
      await this.compute(utcDay(now), now);
    } catch (error) {
      this.logger.warn(`Hub snapshot not refreshed: ${String(error)}`);
    }
  }

  /**
   * The snapshot of the day `now` falls in, computed first when that day has none, or only one of
   * an earlier version.
   */
  async today(now = new Date()): Promise<{ day: string; payload: HubSnapshotPayload }> {
    const day = utcDay(now);
    const payload =
      payloadOf(await this.prisma.hubSnapshot.findUnique({ where: { day } })) ??
      (await this.compute(day, now));

    return { day: day.toISOString().slice(0, 10), payload };
  }
}
