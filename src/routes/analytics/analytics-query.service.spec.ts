import { BadRequestException } from '@nestjs/common';

import { uuidOf } from '../../../test/uuid';
import { PresenceService } from '../../presence/presence.service';
import { PrismaService } from '../../prisma/prisma.service';
import { periodOf } from './analytics-periods';
import { AnalyticsQueryService, emptyValueOf } from './analytics-query.service';
import * as queries from './analytics-rollup.queries';

jest.mock('./analytics-rollup.queries');
const mocked = jest.mocked(queries);

const NOW = new Date('2026-10-08T12:00:00Z');
const DAY = periodOf('DAY', '2026-10-02');

describe('AnalyticsQueryService', () => {
  const prisma = {
    analyticsRollupStatus: { findUnique: jest.fn(), findMany: jest.fn() },
    analyticsRollup: { findUnique: jest.fn(), groupBy: jest.fn() },
    analyticsCohort: { findMany: jest.fn() },
    project: { findMany: jest.fn() },
    analyticsVisitor: { count: jest.fn() },
    $queryRaw: jest.fn(),
  };
  let service: AnalyticsQueryService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.analyticsRollupStatus.findUnique.mockResolvedValue(null);
    prisma.analyticsRollup.findUnique.mockResolvedValue(null);
    prisma.analyticsRollupStatus.findMany.mockResolvedValue([]);
    prisma.analyticsRollup.groupBy.mockResolvedValue([]);
    prisma.project.findMany.mockResolvedValue([]);
    mocked.activityMetrics.mockResolvedValue([{ metric: 'visitors', dimension: '', value: 7 }]);
    mocked.samplerCoverage.mockResolvedValue(0.9);
    mocked.ingestErrorRate.mockResolvedValue(0);
    service = new AnalyticsQueryService(prisma as unknown as PrismaService, {} as PresenceService);
  });

  describe('a point', () => {
    it('reads a final period from its frozen value, with its coverage', async () => {
      prisma.analyticsRollupStatus.findUnique.mockResolvedValue({
        status: 'FINAL',
        samplerCoverage: 1,
        ingestErrorRate: 0.02,
      });
      prisma.analyticsRollup.findUnique.mockResolvedValue({ value: 42 });

      await expect(service.pointOf('visitors', '', DAY, NOW)).resolves.toEqual({
        periodStart: '2026-10-02',
        value: 42,
        status: 'final',
        samplerCoverage: 1,
        ingestErrorRate: 0.02,
      });
      expect(mocked.activityMetrics).not.toHaveBeenCalled();
    });

    it('reads a count missing from a final period as zero, a peak or a median as no value', async () => {
      prisma.analyticsRollupStatus.findUnique.mockResolvedValue({
        status: 'FINAL',
        samplerCoverage: 0,
        ingestErrorRate: 0,
      });

      expect((await service.pointOf('plays', `release:${uuidOf(9)}`, DAY, NOW)).value).toBe(0);
      expect((await service.pointOf('active_browsers_peak', '', DAY, NOW)).value).toBeNull();
      expect((await service.pointOf('session_seconds_median', '', DAY, NOW)).value).toBeNull();
    });

    it('computes a period not final yet from raw data, as provisional', async () => {
      const point = await service.pointOf('visitors', '', DAY, NOW);

      expect(point).toEqual({
        periodStart: '2026-10-02',
        value: 7,
        status: 'provisional',
        samplerCoverage: 0.9,
        ingestErrorRate: 0,
      });
      expect(mocked.activityMetrics).toHaveBeenCalledWith(prisma, {
        start: '2026-10-02',
        end: '2026-10-03',
      });
    });

    it('computes a provisional period once a minute, however often it is read', async () => {
      await service.pointOf('visitors', '', DAY, NOW);
      await service.pointOf('players', '', DAY, new Date(NOW.getTime() + 30_000));
      await service.pointOf('visitors', '', DAY, new Date(NOW.getTime() + 61_000));

      expect(mocked.activityMetrics).toHaveBeenCalledTimes(2);
    });

    it('never makes up a value for a period whose raw data is gone', async () => {
      const old = periodOf('DAY', '2026-05-01');

      await expect(service.pointOf('visitors', '', old, NOW)).resolves.toMatchObject({
        value: null,
        status: 'unavailable',
      });
      expect(mocked.activityMetrics).not.toHaveBeenCalled();
    });

    it('reports a period finalized without its raw data as unavailable', async () => {
      prisma.analyticsRollupStatus.findUnique.mockResolvedValue({
        status: 'UNAVAILABLE',
        samplerCoverage: 0,
        ingestErrorRate: 0,
      });

      expect((await service.pointOf('visitors', '', DAY, NOW)).status).toBe('unavailable');
    });
  });

  describe('input', () => {
    it('refuses a range that ends before it starts', async () => {
      await expect(
        service.series(
          { metric: 'visitors', grain: 'DAY', from: '2026-10-05', to: '2026-10-01' },
          NOW,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses more periods than one series holds', async () => {
      await expect(
        service.series(
          { metric: 'visitors', grain: 'DAY', from: '2024-01-01', to: '2026-01-01' },
          NOW,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a breakdown by a dimension the metric is not split by', async () => {
      await expect(
        service.breakdown(
          { metric: 'visitors', dimension: 'country', from: '2026-10-02', to: '2026-10-02' },
          NOW,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a funnel longer than 90 days or outside the raw window', async () => {
      await expect(
        service.funnel({ from: '2026-06-01', to: '2026-10-01' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.funnel({ from: '2026-05-01', to: '2026-05-10' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses first actions over more than 90 days or outside the raw window', async () => {
      await expect(
        service.firstAction({ from: '2026-06-01', to: '2026-10-01' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.firstAction({ from: '2026-05-01', to: '2026-05-10' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('drop-off', () => {
    const RANGE = { from: '2026-10-01', to: '2026-10-07' };

    it('refuses more than 90 days or days outside the raw window', async () => {
      await expect(
        service.dropOff({ from: '2026-06-01', to: '2026-10-01' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.dropOff({ from: '2026-05-01', to: '2026-05-10' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('answers every stage and every bucket, those nobody left at included', async () => {
      prisma.$queryRaw
        .mockResolvedValueOnce([
          { stage: null, arrived: 10, left: 6, leftAfterOneVisit: 5, medianSeconds: 45 },
          { stage: 'ONE_PAGE', arrived: 4, left: 4, leftAfterOneVisit: 4, medianSeconds: 5 },
          { stage: 'PLAYED', arrived: 6, left: 2, leftAfterOneVisit: 1, medianSeconds: 400 },
        ])
        .mockResolvedValueOnce([
          { stage: 'ONE_PAGE', bucket: 0, count: 4 },
          { stage: 'PLAYED', bucket: 3, count: 2 },
        ])
        .mockResolvedValueOnce([{ route: 'hub', visitors: 5 }]);

      const answer = await service.dropOff(RANGE, NOW);

      expect(answer).toMatchObject({
        inactiveDays: 7,
        arrived: 10,
        left: 6,
        leftAfterOneVisit: 5,
        medianSeconds: 45,
        lastPages: [{ route: 'hub', visitors: 5 }],
      });
      expect(answer.stages.map((stage) => [stage.stage, stage.arrived, stage.left])).toEqual([
        ['ONE_PAGE', 4, 4],
        ['BROWSED', 0, 0],
        ['PLAYED', 6, 2],
        ['SIGNED_UP', 0, 0],
        ['CREATED', 0, 0],
        ['PUBLISHED', 0, 0],
      ]);
      expect(answer.stages[2]?.leftByBucket).toEqual([0, 0, 0, 2, 0, 0, 0, 0]);
      expect(answer.stages[1]?.medianSeconds).toBeNull();
    });
  });

  describe('first actions', () => {
    const RANGE = { from: '2026-10-01', to: '2026-10-07' };

    it('answers every kind and every bucket, those nobody reached included', async () => {
      prisma.analyticsVisitor.count.mockResolvedValue(10);
      prisma.$queryRaw
        .mockResolvedValueOnce([
          { kind: null, visitors: 5, medianSeconds: 90, firstCount: 4, firstMedianSeconds: 42 },
          { kind: 'PLAY', visitors: 4, medianSeconds: 40, firstCount: 3, firstMedianSeconds: 40 },
          {
            kind: 'SIGNUP',
            visitors: 1,
            medianSeconds: 700,
            firstCount: 1,
            firstMedianSeconds: 700,
          },
        ])
        .mockResolvedValueOnce([
          { kind: 'PLAY', bucket: 0, count: 1 },
          { kind: 'PLAY', bucket: 2, count: 2 },
          { kind: 'SIGNUP', bucket: 5, count: 1 },
        ]);

      const answer = await service.firstAction(RANGE, NOW);

      expect(answer).toMatchObject({ arrived: 10, acted: 4, medianSeconds: 42 });
      expect(answer.bucketEdges).toEqual([10, 30, 60, 120, 300, 900, 3600, 86400]);
      expect(answer.kinds).toEqual([
        {
          kind: 'PLAY',
          visitors: 4,
          medianSeconds: 40,
          firstByBucket: [1, 0, 2, 0, 0, 0, 0, 0, 0],
        },
        {
          kind: 'SIGNUP',
          visitors: 1,
          medianSeconds: 700,
          firstByBucket: [0, 0, 0, 0, 0, 1, 0, 0, 0],
        },
        ...['PROJECT_CREATED', 'COMMENT', 'LIKE'].map((kind) => ({
          kind,
          visitors: 0,
          medianSeconds: null,
          firstByBucket: [0, 0, 0, 0, 0, 0, 0, 0, 0],
        })),
      ]);
    });

    it('has no median when nobody acted', async () => {
      prisma.analyticsVisitor.count.mockResolvedValue(3);
      prisma.$queryRaw
        .mockResolvedValueOnce([
          { kind: null, visitors: 0, medianSeconds: null, firstCount: 0, firstMedianSeconds: null },
        ])
        .mockResolvedValueOnce([]);

      await expect(service.firstAction(RANGE, NOW)).resolves.toMatchObject({
        arrived: 3,
        acted: 0,
        medianSeconds: null,
      });
    });
  });

  it('flags a breakdown whose rarest values were folded', async () => {
    mocked.sessionMetrics.mockResolvedValue([
      { metric: 'sessions', dimension: '', value: 3 },
      ...Array.from({ length: 101 }, (_, i) => ({
        metric: 'sessions' as const,
        dimension: `referrer:site-${String(i)}`,
        value: 1,
      })),
    ]);

    const breakdown = await service.breakdown(
      { metric: 'sessions', dimension: 'referrer', from: '2026-10-07', to: '2026-10-07' },
      NOW,
    );

    expect(breakdown.status).toBe('provisional');
    expect(breakdown.truncated).toBe(true);
    expect(breakdown.values).toHaveLength(101);
  });

  describe('a range of days', () => {
    const finalOn = (...days: string[]): void => {
      prisma.analyticsRollupStatus.findMany.mockResolvedValue(
        days.map((day) => ({ periodStart: new Date(`${day}T00:00:00Z`), status: 'FINAL' })),
      );
    };

    it('adds the final days of a count to the days computed from raw data', async () => {
      finalOn('2026-10-05', '2026-10-06');
      prisma.analyticsRollup.groupBy.mockResolvedValue([
        { dimension: 'country:FR', _sum: { value: 5 }, _max: { value: 3 } },
        { dimension: 'country:CA', _sum: { value: 2 }, _max: { value: 2 } },
      ]);
      mocked.sessionMetrics.mockResolvedValue([
        { metric: 'sessions', dimension: 'country:CA', value: 4 },
        { metric: 'sessions', dimension: 'device:desktop', value: 4 },
      ]);

      const breakdown = await service.breakdown(
        { metric: 'sessions', dimension: 'country', from: '2026-10-05', to: '2026-10-07' },
        NOW,
      );

      expect(breakdown).toMatchObject({
        from: '2026-10-05',
        to: '2026-10-07',
        status: 'provisional',
        missingDays: 0,
        values: [
          { key: 'CA', value: 6 },
          { key: 'FR', value: 5 },
        ],
      });
      expect(mocked.sessionMetrics).toHaveBeenCalledTimes(1);
      expect(mocked.sessionMetrics).toHaveBeenCalledWith(prisma, {
        start: '2026-10-07',
        end: '2026-10-08',
      });
    });

    it('leaves out the days whose values are gone, and says how many', async () => {
      finalOn('2026-05-02');
      prisma.analyticsRollup.groupBy.mockResolvedValue([
        { dimension: 'country:FR', _sum: { value: 5 }, _max: { value: 5 } },
      ]);

      const breakdown = await service.breakdown(
        { metric: 'sessions', dimension: 'country', from: '2026-05-01', to: '2026-05-03' },
        NOW,
      );

      expect(breakdown).toMatchObject({ status: 'final', missingDays: 2 });
      expect(breakdown.values).toEqual([{ key: 'FR', value: 5 }]);
      expect(mocked.sessionMetrics).not.toHaveBeenCalled();
    });

    it('counts distinct players once over the range, never as a sum of its days', async () => {
      finalOn('2026-10-05', '2026-10-06');
      mocked.activityMetrics.mockResolvedValue([
        { metric: 'players', dimension: `release:${uuidOf(9)}`, value: 3 },
      ]);

      const games = await service.games({ from: '2026-10-05', to: '2026-10-06' }, NOW);

      expect(games.items).toEqual([
        { releaseId: uuidOf(9), name: null, plays: 0, playtimeMs: 0, players: 3, mpSessions: 0 },
      ]);
      expect(mocked.activityMetrics).toHaveBeenCalledTimes(1);
      expect(mocked.activityMetrics).toHaveBeenCalledWith(prisma, {
        start: '2026-10-05',
        end: '2026-10-07',
      });
    });

    it('has no player count for a range reaching before the raw window', async () => {
      finalOn('2026-05-01');
      prisma.analyticsRollup.groupBy.mockResolvedValue([
        { dimension: `release:${uuidOf(9)}`, _sum: { value: 12 }, _max: { value: 12 } },
      ]);

      const games = await service.games({ from: '2026-05-01', to: '2026-05-01' }, NOW);

      expect(games.status).toBe('final');
      expect(games.items[0]).toMatchObject({ releaseId: uuidOf(9), plays: 12, players: null });
      expect(mocked.activityMetrics).not.toHaveBeenCalled();
    });
  });

  it('marks a cohort not mature yet with no retention, never zero', async () => {
    prisma.analyticsCohort.findMany.mockResolvedValue([
      {
        cohortDay: new Date('2026-10-01T00:00:00Z'),
        offsetDays: 1,
        size: 4,
        retained: 2,
        mature: true,
      },
      {
        cohortDay: new Date('2026-10-01T00:00:00Z'),
        offsetDays: 7,
        size: 4,
        retained: null,
        mature: false,
      },
    ]);

    const retention = await service.retention({
      kind: 'VISITOR',
      from: '2026-10-01',
      to: '2026-10-01',
    });

    expect(retention.cohorts[0]?.offsets).toEqual([
      { offsetDays: 1, retained: 2, rate: 0.5, mature: true },
      { offsetDays: 7, retained: null, rate: null, mature: false },
      { offsetDays: 30, retained: null, rate: null, mature: false },
    ]);
  });

  it('has no value for a peak or a median of nothing, and zero for any count', () => {
    expect(emptyValueOf('anon_tabs_peak')).toBeNull();
    expect(emptyValueOf('session_seconds_median')).toBeNull();
    expect(emptyValueOf('visitors')).toBe(0);
    expect(emptyValueOf('playtime_ms')).toBe(0);
  });
});
