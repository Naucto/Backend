import { BadRequestException, Injectable } from '@nestjs/common';
import {
  AnalyticsAnonConsent,
  AnalyticsGrain,
  AnalyticsLiveState,
  AnalyticsRetentionKind,
  Prisma,
} from '@prisma/client';
import { isUUID } from 'class-validator';

import { NO_RELEASE_ID } from '../../common/ids';
import { PresenceService } from '../../presence/presence.service';
import { PrismaService } from '../../prisma/prisma.service';
import { metricsOf, truncateDimensions } from './analytics-finalize.service';
import {
  ERASURE_CONTRACT,
  METRIC_NAMES,
  MetricName,
  METRICS,
  OTHER_DIMENSION_VALUE,
  RETENTION_OFFSETS,
  RETENTION_VERSION,
  TRUNCATED_DIMENSIONS,
} from './analytics-metrics';
import { Period, periodOf, ROLLUP_CLASSES, RollupClass } from './analytics-periods';
import { RAW_RETENTION_DAYS } from './analytics-purge.service';
import {
  activityMetrics,
  DayRange,
  earliestRawDay,
  factMetrics,
  ingestErrorRate,
  MetricValue,
  multiplayerMetrics,
  NONE_DIMENSION_VALUE,
  presenceMetrics,
  samplerCoverage,
  sessionMetrics,
} from './analytics-rollup.queries';
import { DAY_MS, MINUTE_MS, minuteStart, utcDay } from './analytics-time';
import {
  AnalyticsBreakdownQueryDto,
  AnalyticsGamesQueryDto,
  AnalyticsPeriodQueryDto,
  AnalyticsPresenceQueryDto,
  AnalyticsRangeQueryDto,
  AnalyticsRetentionQueryDto,
  AnalyticsSeriesQueryDto,
  GameSort,
} from './dto/admin-analytics-query.dto';
import {
  AnalyticsBreakdownDto,
  AnalyticsDropOffDto,
  AnalyticsFirstActionDto,
  AnalyticsFunnelDto,
  AnalyticsGamesDto,
  AnalyticsHealthDto,
  AnalyticsLiveDto,
  AnalyticsMetricsResponseDto,
  AnalyticsOverviewDto,
  AnalyticsPointDto,
  AnalyticsPresenceDto,
  AnalyticsPresenceSampleDto,
  AnalyticsRetentionDto,
  AnalyticsSeriesDto,
  DROP_OFF_STAGES,
  DropOffStage,
  FIRST_ACTION_KINDS,
  FirstActionKind,
} from './dto/admin-analytics-response.dto';

const MAX_POINTS = 400;
const MAX_RAW_RANGE_DAYS = 90;
/** Seconds: tight where most first actions fall, then a session, a day and beyond. */
const FIRST_ACTION_BUCKET_EDGES = [10, 30, 60, 120, 300, 900, 3_600, 86_400];
const MAX_PRESENCE_MS = 7 * DAY_MS;
/** Days without a sighting after which a browser is taken to have left, as a weekly visitor would not. */
const DROP_OFF_INACTIVE_DAYS = 7;
/** Seconds: within a first visit up to an hour, then a day and a week. */
const DROP_OFF_BUCKET_EDGES = [10, 60, 300, 900, 3_600, 86_400, 604_800];
const DROP_OFF_LAST_PAGES = 12;
const PROVISIONAL_TTL_MS = 60_000;
const PROVISIONAL_CACHE_SIZE = 200;

const OVERVIEW_METRICS: readonly MetricName[] = [
  'visitors',
  'sessions',
  'pageviews',
  'plays',
  'playtime_ms',
  'players',
  'signups',
  'releases_published',
  'mp_sessions',
  'active_browsers_peak',
];

const COMPUTE: Record<RollupClass, typeof activityMetrics> = {
  ACTIVITY: activityMetrics,
  SESSION: sessionMetrics,
  FACT: factMetrics,
  MULTIPLAYER: multiplayerMetrics,
  PRESENCE: presenceMetrics,
};

const GAME_SORT_FIELDS = {
  plays: 'plays',
  playtime_ms: 'playtimeMs',
  players: 'players',
  mp_sessions: 'mpSessions',
} as const satisfies Record<GameSort, string>;

interface GameTotals {
  plays: number;
  playtimeMs: number;
  players: number | null;
  mpSessions: number;
}

interface RangeSplit {
  status: AnalyticsPointDto['status'];
  /** Days neither final nor computable any more, left out of the values. */
  missingDays: number;
  /** By dimension value, without the dimension's name. */
  values: Map<string, number>;
}

interface DropOffTotals {
  stage: DropOffStage | null;
  arrived: number;
  left: number;
  leftAfterOneVisit: number;
  medianSeconds: number | null;
}

interface FirstActionTotals {
  kind: FirstActionKind | null;
  visitors: number;
  medianSeconds: number | null;
  firstCount: number;
  firstMedianSeconds: number | null;
}

interface Provisional {
  at: number;
  values: MetricValue[];
  coverage: number;
  errorRate: number;
}

const toDay = (at: Date): string => utcDay(at);
const dayDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const nextDay = (day: string): string => utcDay(new Date(dayDate(day).getTime() + DAY_MS));
const previousDay = (day: string): string => utcDay(new Date(dayDate(day).getTime() - DAY_MS));

/** A peak or a median of nothing has no value; anything else counted nothing. */
export const emptyValueOf = (metric: MetricName): number | null =>
  METRICS[metric].kind === 'max' || metric === 'session_seconds_median' ? null : 0;

/**
 * Answers the admin panel. A period final at the metric's version reads its frozen values; a
 * period not final yet is computed from raw data on read and marked provisional; one whose raw
 * data is already gone is unavailable. Nothing is filled with zeroes it did not count.
 */
@Injectable()
export class AnalyticsQueryService {
  private readonly provisionalCache = new Map<string, Provisional>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly presenceService: PresenceService,
  ) {}

  metrics(): AnalyticsMetricsResponseDto {
    return {
      metrics: METRIC_NAMES.map((name) => ({
        name,
        population: METRICS[name].population,
        kind: METRICS[name].kind,
        finalization: METRICS[name].finalization,
        version: METRICS[name].version,
        dimensions: [...METRICS[name].dimensions],
        definition: METRICS[name].definition,
      })),
      truncatedDimensions: Object.keys(TRUNCATED_DIMENSIONS),
      erasureContract: ERASURE_CONTRACT,
    };
  }

  async series(query: AnalyticsSeriesQueryDto, now = new Date()): Promise<AnalyticsSeriesDto> {
    this.assertRange(query);
    const periods = this.periodsBetween(query.grain, query.from, query.to);
    if (periods.length > MAX_POINTS) {
      throw new BadRequestException(`At most ${String(MAX_POINTS)} periods per series`);
    }
    const dimension = query.dimension ?? '';
    const points = await Promise.all(
      periods.map((period) => this.pointOf(query.metric, dimension, period, now)),
    );
    return {
      metric: query.metric,
      dimension,
      grain: query.grain,
      definitionVersion: METRICS[query.metric].version,
      points,
    };
  }

  async breakdown(
    query: AnalyticsBreakdownQueryDto,
    now = new Date(),
  ): Promise<AnalyticsBreakdownDto> {
    const metric = METRICS[query.metric];
    if (!(metric.dimensions as readonly string[]).includes(query.dimension)) {
      throw new BadRequestException(`${query.metric} is not split by ${query.dimension}`);
    }
    const split = await this.splitOver(query.metric, query.dimension, this.daysOf(query), now);
    return {
      metric: query.metric,
      dimension: query.dimension,
      from: query.from,
      to: query.to,
      status: split.status,
      missingDays: split.missingDays,
      truncated: split.values.has(OTHER_DIMENSION_VALUE),
      values: [...split.values]
        .map(([key, value]) => ({ key, value }))
        .sort((a, b) => b.value - a.value),
    };
  }

  async overview(query: AnalyticsPeriodQueryDto, now = new Date()): Promise<AnalyticsOverviewDto> {
    const period = periodOf(query.grain, query.day);
    const before = periodOf(query.grain, previousDay(period.start));
    const tiles = await Promise.all(
      OVERVIEW_METRICS.map(async (metric) => ({
        metric,
        current: await this.pointOf(metric, '', period, now),
        previous: await this.pointOf(metric, '', before, now),
      })),
    );
    return { grain: query.grain, periodStart: period.start, tiles };
  }

  async live(now = new Date()): Promise<AnalyticsLiveDto> {
    const minute = minuteStart(now);
    const previous = new Date(minute.getTime() - MINUTE_MS);
    const samples = await this.prisma.concurrencySample.findMany({
      where: { at: { gte: new Date(minute.getTime() - 61 * MINUTE_MS) } },
      orderBy: { at: 'asc' },
    });

    const browsers = await this.prisma.analyticsLiveMinute.groupBy({
      by: ['state'],
      where: { minute },
      _count: { _all: true },
    });
    const anonymous = await this.prisma.analyticsAnonTally.groupBy({
      by: ['state'],
      where: { minute },
      _sum: { beats: true },
    });
    const answers = await this.prisma.analyticsAnonTally.groupBy({
      by: ['consent'],
      where: { minute },
      _sum: { beats: true },
    });
    const answerOf = (consent: AnalyticsAnonConsent): number =>
      answers.find((row) => row.consent === consent)?._sum.beats ?? 0;
    const accounts = this.presenceService.countsByKind();
    const browserOf = (state: AnalyticsLiveState): number =>
      browsers.find((row) => row.state === state)?._count._all ?? 0;
    const anonOf = (state: AnalyticsLiveState): number =>
      anonymous.find((row) => row.state === state)?._sum.beats ?? 0;
    const states: AnalyticsLiveState[] = ['BROWSING', 'BUILDING', 'PLAYING', 'HOSTING'];

    const current: AnalyticsPresenceSampleDto = {
      at: minute.toISOString(),
      activeBrowsers: states.reduce((sum, state) => sum + browserOf(state), 0),
      activeBrowsersPlaying: browserOf('PLAYING'),
      activeBrowsersBuilding: browserOf('BUILDING'),
      activeBrowsersHosting: browserOf('HOSTING'),
      anonTabs: states.reduce((sum, state) => sum + anonOf(state), 0),
      anonTabsPlaying: anonOf('PLAYING'),
      anonTabsBuilding: anonOf('BUILDING'),
      anonTabsHosting: anonOf('HOSTING'),
      accounts: accounts.IDLE + accounts.PLAYING + accounts.BUILDING + accounts.HOSTING,
      accountsPlaying: accounts.PLAYING,
      accountsBuilding: accounts.BUILDING,
      accountsHosting: accounts.HOSTING,
    };

    const games = await this.prisma.$queryRaw<
      { releaseId: string; browsers: number; anonTabs: number }[]
    >`
      SELECT "releaseId", sum(browsers)::int AS browsers, sum(anon)::int AS "anonTabs" FROM (
        SELECT "releaseId", count(DISTINCT "visitorId") AS browsers, 0 AS anon
        FROM "AnalyticsLiveMinute"
        WHERE "minute" IN (${minute}, ${previous}) AND "releaseId" IS NOT NULL
        GROUP BY "releaseId"
        UNION ALL
        SELECT "releaseId", 0, sum("beats") FROM "AnalyticsAnonTally"
        WHERE "minute" IN (${minute}, ${previous}) AND "releaseId" <> ${NO_RELEASE_ID}::uuid AND "state" = 'PLAYING'
        GROUP BY "releaseId"
      ) AS playing GROUP BY "releaseId" ORDER BY sum(browsers) + sum(anon) DESC LIMIT 20`;
    const names = await this.namesOf(games.map((game) => game.releaseId));

    return {
      note: 'Browsers and anonymous tabs are counted per minute they were seen, not at one instant; accounts are counted at one instant.',
      samples: samples.slice(-60).map((sample) => ({ ...sample, at: sample.at.toISOString() })),
      current,
      anonymousByAnswer: {
        declined: answerOf('DECLINED'),
        unanswered: answerOf('UNANSWERED'),
        unknown: answerOf('UNKNOWN'),
      },
      gamesNow: games.map((game) => ({ ...game, name: names.get(game.releaseId) ?? null })),
    };
  }

  async presence(query: AnalyticsPresenceQueryDto): Promise<AnalyticsPresenceDto> {
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
      throw new BadRequestException('from and to must be instants, from first');
    }
    if (to.getTime() - from.getTime() > MAX_PRESENCE_MS) {
      throw new BadRequestException('Minute samples span at most 7 days; use a series for longer');
    }
    const samples = await this.prisma.concurrencySample.findMany({
      where: { at: { gte: from, lte: to } },
      orderBy: { at: 'asc' },
    });
    return { samples: samples.map((sample) => ({ ...sample, at: sample.at.toISOString() })) };
  }

  async retention(query: AnalyticsRetentionQueryDto): Promise<AnalyticsRetentionDto> {
    this.assertRange(query);
    const rows = await this.prisma.analyticsCohort.findMany({
      where: {
        kind: query.kind,
        version: RETENTION_VERSION,
        cohortDay: { gte: dayDate(query.from), lte: dayDate(query.to) },
      },
      orderBy: [{ cohortDay: 'asc' }, { offsetDays: 'asc' }],
    });
    const byDay = new Map<string, typeof rows>();
    for (const row of rows) {
      const day = toDay(row.cohortDay);
      byDay.set(day, [...(byDay.get(day) ?? []), row]);
    }
    return {
      kind: query.kind as AnalyticsRetentionKind,
      version: RETENTION_VERSION,
      cohorts: [...byDay.entries()].map(([cohortDay, cohort]) => {
        const size = cohort[0]?.size ?? 0;
        return {
          cohortDay,
          size,
          offsets: RETENTION_OFFSETS.map((offsetDays) => {
            const row = cohort.find((candidate) => candidate.offsetDays === offsetDays);
            const retained = row?.mature ? row.retained : null;
            return {
              offsetDays,
              retained,
              rate: retained !== null && size > 0 ? retained / size : null,
              mature: row?.mature ?? false,
            };
          }),
        };
      }),
    };
  }

  async funnel(query: AnalyticsRangeQueryDto, now = new Date()): Promise<AnalyticsFunnelDto> {
    this.assertRawRange(query, now);
    const end = nextDay(query.to);
    const [counts] = await this.prisma.$queryRaw<
      [
        {
          visited: number;
          played: number;
          signedUp: number;
          createdProject: number;
          published: number;
        },
      ]
    >`
      WITH population AS (
        SELECT id, "firstSeenAt", "userId" FROM "AnalyticsVisitor"
        WHERE "firstSeenAt" >= ${query.from}::date AND "firstSeenAt" < ${end}::date
      ),
      played AS (
        SELECT pop.id, pop."userId", min(p."startedAt") AS at FROM population pop
        JOIN "AnalyticsSession" s ON s."visitorId" = pop.id
        JOIN "AnalyticsPlay" p ON p."sessionId" = s.id AND p."startedAt" >= pop."firstSeenAt"
        GROUP BY pop.id, pop."userId"
      ),
      signed AS (
        SELECT played.id, played."userId", min(f."at") AS at FROM played
        JOIN "AnalyticsFact" f ON f."type" = 'SIGNUP' AND f."actorUserId" = played."userId"
          AND f."at" >= played.at
        GROUP BY played.id, played."userId"
      ),
      created AS (
        SELECT signed.id, signed."userId", min(f."at") AS at FROM signed
        JOIN "AnalyticsFact" f ON f."type" = 'PROJECT_CREATED' AND f."actorUserId" = signed."userId"
          AND f."at" >= signed.at
        GROUP BY signed.id, signed."userId"
      ),
      published AS (
        SELECT DISTINCT created.id FROM created
        JOIN "AnalyticsFact" f ON f."type" = 'RELEASE_PUBLISHED' AND f."actorUserId" = created."userId"
          AND f."at" >= created.at
      )
      SELECT (SELECT count(*) FROM population)::int AS visited,
             (SELECT count(*) FROM played)::int AS played,
             (SELECT count(*) FROM signed)::int AS "signedUp",
             (SELECT count(*) FROM created)::int AS "createdProject",
             (SELECT count(*) FROM published)::int AS published`;
    return {
      from: query.from,
      to: query.to,
      population: 'Consenting browsers first seen in the range; each step after the previous one',
      steps: [
        { step: 'visited', count: counts.visited },
        { step: 'played', count: counts.played },
        { step: 'signedUp', count: counts.signedUp },
        { step: 'createdProject', count: counts.createdProject },
        { step: 'published', count: counts.published },
      ],
    };
  }

  async firstAction(
    query: AnalyticsRangeQueryDto,
    now = new Date(),
  ): Promise<AnalyticsFirstActionDto> {
    this.assertRawRange(query, now);
    const end = nextDay(query.to);
    const arrivedIn = Prisma.sql`"firstSeenAt" >= ${query.from}::date AND "firstSeenAt" < ${end}::date`;
    // A browser's first of each kind, then how long after its first visit that was. Two kinds at
    // the same instant are told apart by name, so the first action is the same on every read.
    const delays = Prisma.sql`
      WITH population AS (
        SELECT id, "firstSeenAt", "userId" FROM "AnalyticsVisitor" WHERE ${arrivedIn}
      ),
      actions AS (
        SELECT pop.id, 'PLAY' AS kind, min(p."startedAt") AS at FROM population pop
        JOIN "AnalyticsSession" s ON s."visitorId" = pop.id
        JOIN "AnalyticsPlay" p ON p."sessionId" = s.id AND p."startedAt" >= pop."firstSeenAt"
        GROUP BY pop.id
        UNION ALL
        SELECT pop.id, f."type"::text, min(f."at") FROM population pop
        JOIN "AnalyticsFact" f ON f."actorUserId" = pop."userId"
          AND f."type" IN ('SIGNUP', 'PROJECT_CREATED') AND f."at" >= pop."firstSeenAt"
        GROUP BY pop.id, f."type"
        UNION ALL
        SELECT pop.id, 'COMMENT', min(c."createdAt") FROM population pop
        JOIN "Comment" c ON c."authorId" = pop."userId" AND c."createdAt" >= pop."firstSeenAt"
        GROUP BY pop.id
        UNION ALL
        SELECT pop.id, 'LIKE', min(l."createdAt") FROM population pop
        JOIN "Like" l ON l."userId" = pop."userId" AND l."createdAt" >= pop."firstSeenAt"
        GROUP BY pop.id
      ),
      delays AS (
        SELECT a.kind, extract(epoch FROM a.at - pop."firstSeenAt")::float8 AS seconds,
               row_number() OVER (PARTITION BY a.id ORDER BY a.at, a.kind) = 1 AS "isFirst"
        FROM actions a JOIN population pop ON pop.id = a.id
      )`;
    const [arrived, totals, buckets] = await Promise.all([
      this.prisma.analyticsVisitor.count({
        where: { firstSeenAt: { gte: dayDate(query.from), lt: dayDate(end) } },
      }),
      // The row without a kind is every browser's first action, whatever it was.
      this.prisma.$queryRaw<FirstActionTotals[]>`
        ${delays}
        SELECT kind, count(*)::int AS visitors,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS "medianSeconds",
               count(*) FILTER (WHERE "isFirst")::int AS "firstCount",
               percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) FILTER (WHERE "isFirst")
                 AS "firstMedianSeconds"
        FROM delays GROUP BY GROUPING SETS ((kind), ())`,
      this.prisma.$queryRaw<{ kind: FirstActionKind; bucket: number; count: number }[]>`
        ${delays}
        SELECT kind, width_bucket(seconds, ${FIRST_ACTION_BUCKET_EDGES}::float8[]) AS bucket,
               count(*)::int AS count
        FROM delays WHERE "isFirst" GROUP BY kind, bucket`,
    ]);
    const whatever = totals.find((row) => row.kind === null);
    return {
      from: query.from,
      to: query.to,
      population:
        "Consenting browsers first seen in the range; a play is the browser's own, the rest is what its linked account did since that first visit",
      arrived,
      acted: whatever?.firstCount ?? 0,
      medianSeconds: whatever?.firstMedianSeconds ?? null,
      bucketEdges: FIRST_ACTION_BUCKET_EDGES,
      kinds: FIRST_ACTION_KINDS.map((kind) => {
        const row = totals.find((candidate) => candidate.kind === kind);
        return {
          kind,
          visitors: row?.visitors ?? 0,
          medianSeconds: row?.medianSeconds ?? null,
          firstByBucket: Array.from(
            { length: FIRST_ACTION_BUCKET_EDGES.length + 1 },
            (_, bucket) =>
              buckets.find((one) => one.kind === kind && one.bucket === bucket)?.count ?? 0,
          ),
        };
      }),
    };
  }

  async dropOff(query: AnalyticsRangeQueryDto, now = new Date()): Promise<AnalyticsDropOffDto> {
    this.assertRawRange(query, now);
    const end = nextDay(query.to);
    const goneSince = new Date(now.getTime() - DROP_OFF_INACTIVE_DAYS * DAY_MS);
    const did = (type: 'SIGNUP' | 'PROJECT_CREATED' | 'RELEASE_PUBLISHED'): Prisma.Sql =>
      Prisma.sql`EXISTS (SELECT 1 FROM "AnalyticsFact" f WHERE f."actorUserId" = pop."userId"
        AND f."type" = ${type}::"AnalyticsFactType" AND f."at" >= pop."firstSeenAt")`;
    // One row per browser: whether it has left, how long it was around, and the furthest it got.
    const journeys = Prisma.sql`
      WITH population AS (
        SELECT id, "firstSeenAt", "lastSeenAt", "userId" FROM "AnalyticsVisitor"
        WHERE "firstSeenAt" >= ${query.from}::date AND "firstSeenAt" < ${end}::date
      ),
      journeys AS (
        SELECT pop."lastSeenAt" < ${goneSince} AS "hasLeft",
          extract(epoch FROM pop."lastSeenAt" - pop."firstSeenAt")::float8 AS seconds,
          (SELECT count(*) FROM "AnalyticsSession" s WHERE s."visitorId" = pop.id) AS sessions,
          CASE
            WHEN ${did('RELEASE_PUBLISHED')} THEN 'PUBLISHED'
            WHEN ${did('PROJECT_CREATED')} THEN 'CREATED'
            WHEN ${did('SIGNUP')} THEN 'SIGNED_UP'
            WHEN EXISTS (SELECT 1 FROM "AnalyticsPlay" p
              JOIN "AnalyticsSession" s ON s.id = p."sessionId" WHERE s."visitorId" = pop.id)
              THEN 'PLAYED'
            WHEN (SELECT count(*) FROM "AnalyticsPageView" v
              JOIN "AnalyticsSession" s ON s.id = v."sessionId" WHERE s."visitorId" = pop.id) > 1
              THEN 'BROWSED'
            ELSE 'ONE_PAGE'
          END AS stage,
          (SELECT v."route" FROM "AnalyticsPageView" v
            JOIN "AnalyticsSession" s ON s.id = v."sessionId" WHERE s."visitorId" = pop.id
            ORDER BY v."occurredAt" DESC LIMIT 1) AS "lastRoute"
        FROM population pop
      )`;
    const [totals, buckets, lastPages] = await Promise.all([
      // The row without a stage is every browser, however far it got.
      this.prisma.$queryRaw<DropOffTotals[]>`
        ${journeys}
        SELECT stage, count(*)::int AS arrived,
               count(*) FILTER (WHERE "hasLeft")::int AS "left",
               count(*) FILTER (WHERE "hasLeft" AND sessions <= 1)::int AS "leftAfterOneVisit",
               percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) FILTER (WHERE "hasLeft")
                 AS "medianSeconds"
        FROM journeys GROUP BY GROUPING SETS ((stage), ())`,
      this.prisma.$queryRaw<{ stage: DropOffStage; bucket: number; count: number }[]>`
        ${journeys}
        SELECT stage, width_bucket(seconds, ${DROP_OFF_BUCKET_EDGES}::float8[]) AS bucket,
               count(*)::int AS count
        FROM journeys WHERE "hasLeft" GROUP BY stage, bucket`,
      this.prisma.$queryRaw<{ route: string; visitors: number }[]>`
        ${journeys}
        SELECT coalesce("lastRoute", ${NONE_DIMENSION_VALUE}) AS route, count(*)::int AS visitors
        FROM journeys WHERE "hasLeft" GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${DROP_OFF_LAST_PAGES}`,
    ]);
    const everyone = totals.find((row) => row.stage === null);
    return {
      from: query.from,
      to: query.to,
      population: 'Consenting browsers first seen in the range',
      inactiveDays: DROP_OFF_INACTIVE_DAYS,
      arrived: everyone?.arrived ?? 0,
      left: everyone?.left ?? 0,
      leftAfterOneVisit: everyone?.leftAfterOneVisit ?? 0,
      medianSeconds: everyone?.medianSeconds ?? null,
      bucketEdges: DROP_OFF_BUCKET_EDGES,
      stages: DROP_OFF_STAGES.map((stage) => {
        const row = totals.find((candidate) => candidate.stage === stage);
        return {
          stage,
          arrived: row?.arrived ?? 0,
          left: row?.left ?? 0,
          medianSeconds: row?.medianSeconds ?? null,
          leftByBucket: Array.from(
            { length: DROP_OFF_BUCKET_EDGES.length + 1 },
            (_, bucket) =>
              buckets.find((one) => one.stage === stage && one.bucket === bucket)?.count ?? 0,
          ),
        };
      }),
      lastPages,
    };
  }

  async games(query: AnalyticsGamesQueryDto, now = new Date()): Promise<AnalyticsGamesDto> {
    const days = this.daysOf(query);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const sort = query.sort ?? 'plays';

    const [plays, playtimeMs, players, mpSessions] = await Promise.all([
      this.splitOver('plays', 'release', days, now),
      this.splitOver('playtime_ms', 'release', days, now),
      this.splitOver('players', 'release', days, now),
      this.splitOver('mp_sessions', 'release', days, now),
    ]);
    const status =
      plays.status === 'unavailable' || mpSessions.status === 'unavailable'
        ? 'unavailable'
        : plays.status === 'provisional' || mpSessions.status === 'provisional'
          ? 'provisional'
          : 'final';

    const blank = (): GameTotals => ({
      plays: 0,
      playtimeMs: 0,
      players: players.status === 'unavailable' ? null : 0,
      mpSessions: 0,
    });
    const games = new Map<string, GameTotals>();
    for (const [key, split] of Object.entries({ plays, playtimeMs, players, mpSessions })) {
      for (const [releaseId, value] of split.values) {
        if (!isUUID(releaseId)) {
          continue;
        }
        const game = games.get(releaseId) ?? blank();
        game[key as keyof GameTotals] = value;
        games.set(releaseId, game);
      }
    }

    const sortField = GAME_SORT_FIELDS[sort];
    const ranked = [...games.entries()].sort(
      (a, b) => (b[1][sortField] ?? 0) - (a[1][sortField] ?? 0),
    );
    const slice = ranked.slice((page - 1) * limit, page * limit);
    const names = await this.namesOf(slice.map(([releaseId]) => releaseId));
    return {
      from: query.from,
      to: query.to,
      status,
      missingDays: Math.max(plays.missingDays, mpSessions.missingDays),
      items: slice.map(([releaseId, game]) => ({
        releaseId,
        name: names.get(releaseId) ?? null,
        ...game,
      })),
      total: ranked.length,
      page,
      limit,
    };
  }

  async health(now = new Date()): Promise<AnalyticsHealthDto> {
    const since = new Date(now.getTime() - DAY_MS);
    const ingest = await this.prisma.analyticsIngestStat.aggregate({
      where: { minute: { gte: since } },
      _sum: { accepted: true, rejected: true, throttled: true, writeErrors: true },
    });
    const finalization = await Promise.all(
      ROLLUP_CLASSES.map(async (rollupClass) => {
        const [metric] = metricsOf(rollupClass);
        const last = metric
          ? await this.prisma.analyticsRollupStatus.findFirst({
              where: { metric, version: METRICS[metric].version, grain: 'DAY', status: 'FINAL' },
              orderBy: { periodStart: 'desc' },
              select: { periodStart: true },
            })
          : null;
        return { finalization: rollupClass, lastFinalDay: last ? toDay(last.periodStart) : null };
      }),
    );
    const backlog = await this.prisma.analyticsProjectionWork.count();
    const oldest = await this.prisma.analyticsProjectionWork.findFirst({
      orderBy: { enqueuedAt: 'asc' },
      select: { enqueuedAt: true },
    });
    const earliest = Object.values(await earliestRawDay(this.prisma))
      .filter((day): day is string => day !== null)
      .sort()[0];
    return {
      ingest: {
        accepted: ingest._sum.accepted ?? 0,
        rejected: ingest._sum.rejected ?? 0,
        throttled: ingest._sum.throttled ?? 0,
        writeErrors: ingest._sum.writeErrors ?? 0,
      },
      finalization,
      projectionBacklog: backlog,
      oldestProjectionWork: oldest?.enqueuedAt.toISOString() ?? null,
      oldestRawDay: earliest ?? null,
    };
  }

  /** One point of a metric: its frozen value, a provisional one, or none. */
  async pointOf(
    metric: MetricName,
    dimension: string,
    period: Period,
    now: Date,
  ): Promise<AnalyticsPointDto> {
    const version = METRICS[metric].version;
    const status = await this.prisma.analyticsRollupStatus.findUnique({
      where: {
        metric_version_grain_periodStart: {
          metric,
          version,
          grain: period.grain,
          periodStart: dayDate(period.start),
        },
      },
    });
    if (status?.status === 'FINAL') {
      const row = await this.prisma.analyticsRollup.findUnique({
        where: {
          metric_version_grain_periodStart_dimension: {
            metric,
            version,
            grain: period.grain,
            periodStart: dayDate(period.start),
            dimension,
          },
        },
        select: { value: true },
      });
      return {
        periodStart: period.start,
        value: row?.value ?? emptyValueOf(metric),
        status: 'final',
        samplerCoverage: status.samplerCoverage,
        ingestErrorRate: status.ingestErrorRate,
      };
    }
    if (status || this.beyondRawData(period, now)) {
      return this.unavailable(period);
    }
    const provisional = await this.provisional(
      METRICS[metric].finalization as RollupClass,
      period,
      now,
    );
    const value = provisional.values.find(
      (candidate) => candidate.metric === metric && candidate.dimension === dimension,
    );
    return {
      periodStart: period.start,
      value: value?.value ?? emptyValueOf(metric),
      status: 'provisional',
      samplerCoverage: provisional.coverage,
      ingestErrorRate: provisional.errorRate,
    };
  }

  /**
   * One dimension of a metric over whole days, by dimension value. Counts and peaks are combined
   * from their days, final or computed. A distinct count or a median cannot be, so it is computed
   * over the range from raw data, and is unavailable once the range reaches before the raw window.
   */
  private async splitOver(
    metric: MetricName,
    dimension: string,
    days: Period[],
    now: Date,
  ): Promise<RangeSplit> {
    const { kind, version } = METRICS[metric];
    const rollupClass = METRICS[metric].finalization as RollupClass;
    const prefix = `${dimension}:`;
    const values = new Map<string, number>();
    const take = (key: string, value: number): void => {
      const held = values.get(key);
      values.set(
        key,
        held === undefined ? value : kind === 'max' ? Math.max(held, value) : held + value,
      );
    };
    const takeComputed = (computed: MetricValue[]): void => {
      for (const value of computed) {
        if (value.metric === metric && value.dimension.startsWith(prefix)) {
          take(value.dimension.slice(prefix.length), value.value);
        }
      }
    };
    const first = days[0];
    const last = days[days.length - 1];
    if (!first || !last) {
      return { status: 'unavailable', missingDays: 0, values };
    }

    if (kind === 'perGrain') {
      if (this.beyondRawData(first, now)) {
        return { status: 'unavailable', missingDays: days.length, values };
      }
      const whole = await this.provisional(rollupClass, { start: first.start, end: last.end }, now);
      takeComputed(whole.values);
      return { status: 'provisional', missingDays: 0, values };
    }

    const states = await this.prisma.analyticsRollupStatus.findMany({
      where: {
        metric,
        version,
        grain: 'DAY',
        periodStart: { gte: dayDate(first.start), lte: dayDate(last.start) },
      },
      select: { periodStart: true, status: true },
    });
    const stateOf = new Map(states.map((row) => [toDay(row.periodStart), row.status]));
    const finalDays = days.filter((day) => stateOf.get(day.start) === 'FINAL');
    const openDays = days.filter((day) => !stateOf.has(day.start) && !this.beyondRawData(day, now));

    if (finalDays.length > 0) {
      const rows = await this.prisma.analyticsRollup.groupBy({
        by: ['dimension'],
        where: {
          metric,
          version,
          grain: 'DAY',
          periodStart: { in: finalDays.map((day) => dayDate(day.start)) },
          dimension: { startsWith: prefix },
        },
        _sum: { value: true },
        _max: { value: true },
      });
      for (const row of rows) {
        const value = kind === 'max' ? row._max.value : row._sum.value;
        if (value !== null) {
          take(row.dimension.slice(prefix.length), value);
        }
      }
    }
    const computed = await Promise.all(
      openDays.map((day) => this.provisional(rollupClass, day, now)),
    );
    for (const day of computed) {
      takeComputed(day.values);
    }

    return {
      status:
        finalDays.length + openDays.length === 0
          ? 'unavailable'
          : openDays.length > 0
            ? 'provisional'
            : 'final',
      missingDays: days.length - finalDays.length - openDays.length,
      values,
    };
  }

  private async provisional(
    rollupClass: RollupClass,
    { start, end }: DayRange,
    now: Date,
  ): Promise<Provisional> {
    const range: DayRange = { start, end };
    const key = `${rollupClass}|${start}|${end}`;
    const cached = this.provisionalCache.get(key);
    if (cached && now.getTime() - cached.at < PROVISIONAL_TTL_MS) {
      return cached;
    }
    const computed: Provisional = {
      at: now.getTime(),
      values: truncateDimensions(await COMPUTE[rollupClass](this.prisma, range)),
      coverage: await samplerCoverage(this.prisma, range),
      errorRate: await ingestErrorRate(this.prisma, range),
    };
    if (this.provisionalCache.size >= PROVISIONAL_CACHE_SIZE) {
      this.provisionalCache.clear();
    }
    this.provisionalCache.set(key, computed);
    return computed;
  }

  /** A period starting before the raw window was purged before it could be computed. */
  private beyondRawData(period: Period, now: Date): boolean {
    return dayDate(period.start).getTime() < now.getTime() - RAW_RETENTION_DAYS * DAY_MS;
  }

  private unavailable(period: Period): AnalyticsPointDto {
    return {
      periodStart: period.start,
      value: null,
      status: 'unavailable',
      samplerCoverage: null,
      ingestErrorRate: null,
    };
  }

  private periodsBetween(grain: AnalyticsGrain, from: string, to: string): Period[] {
    const periods: Period[] = [];
    let period = periodOf(grain, from);
    while (period.start <= to && periods.length <= MAX_POINTS) {
      periods.push(period);
      period = periodOf(grain, period.end);
    }
    return periods;
  }

  private daysOf(query: AnalyticsRangeQueryDto): Period[] {
    this.assertRange(query);
    const days = this.periodsBetween('DAY', query.from, query.to);
    if (days.length > MAX_POINTS) {
      throw new BadRequestException(`At most ${String(MAX_POINTS)} days per range`);
    }
    return days;
  }

  private assertRange(query: AnalyticsRangeQueryDto): void {
    if (Number.isNaN(dayDate(query.from).getTime()) || Number.isNaN(dayDate(query.to).getTime())) {
      throw new BadRequestException('from and to must be real days');
    }
    if (query.from > query.to) {
      throw new BadRequestException('from must not be after to');
    }
  }

  /** What is followed browser by browser is read from raw rows, which are kept 90 days. */
  private assertRawRange(query: AnalyticsRangeQueryDto, now: Date): void {
    this.assertRange(query);
    const days = (dayDate(query.to).getTime() - dayDate(query.from).getTime()) / DAY_MS + 1;
    if (days > MAX_RAW_RANGE_DAYS) {
      throw new BadRequestException(
        `Browsers are followed over at most ${String(MAX_RAW_RANGE_DAYS)} days`,
      );
    }
    if (dayDate(query.from).getTime() < now.getTime() - RAW_RETENTION_DAYS * DAY_MS) {
      throw new BadRequestException(
        'Browsers are only followed over the days whose raw data is kept',
      );
    }
  }

  private async namesOf(releaseIds: string[]): Promise<Map<string, string>> {
    if (releaseIds.length === 0) {
      return new Map();
    }
    const projects = await this.prisma.project.findMany({
      where: { id: { in: releaseIds } },
      select: { id: true, name: true, publishedName: true },
    });
    return new Map(projects.map((project) => [project.id, project.publishedName ?? project.name]));
  }
}
