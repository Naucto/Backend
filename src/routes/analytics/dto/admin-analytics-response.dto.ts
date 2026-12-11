import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AnalyticsGrain, AnalyticsRetentionKind } from '@prisma/client';

import { METRIC_POPULATIONS } from '../analytics-metrics';

export const POINT_STATUSES = ['final', 'provisional', 'unavailable'] as const;
export type PointStatus = (typeof POINT_STATUSES)[number];

export class AnalyticsMetricInfoDto {
  @ApiProperty() name!: string;
  @ApiProperty({
    enum: METRIC_POPULATIONS,
    enumName: 'AnalyticsPopulation',
    description:
      'Whom it counts: consenting browsers, anonymous tabs, both, or what the server records for every account',
  })
  population!: string;
  @ApiProperty({ enum: ['additive', 'max', 'perGrain'] }) kind!: string;
  @ApiProperty({ enum: ['ACTIVITY', 'SESSION', 'FACT', 'MULTIPLAYER', 'PRESENCE', 'COHORT'] })
  finalization!: string;
  @ApiProperty() version!: number;
  @ApiProperty({ type: [String] }) dimensions!: string[];
  @ApiProperty() definition!: string;
}

export class AnalyticsMetricsResponseDto {
  @ApiProperty({ type: [AnalyticsMetricInfoDto] }) metrics!: AnalyticsMetricInfoDto[];
  @ApiProperty({ type: [String], description: 'Dimensions kept as their top values plus (other)' })
  truncatedDimensions!: string[];
  @ApiProperty() erasureContract!: string;
}

export class AnalyticsPointDto {
  @ApiProperty({ description: 'First day of the period, YYYY-MM-DD' }) periodStart!: string;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Null when unavailable, or when the metric has no value (a peak or median without data)',
  })
  value!: number | null;
  @ApiProperty({
    enum: POINT_STATUSES,
    description:
      '`final`: frozen; `provisional`: computed from raw data, may still change; `unavailable`: raw data gone before it was finalized at this version',
  })
  status!: PointStatus;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Share of the minutes of the period that were sampled: whether we were measuring',
  })
  samplerCoverage!: number | null;
  @ApiProperty({ type: Number, nullable: true }) ingestErrorRate!: number | null;
}

export class AnalyticsSeriesDto {
  @ApiProperty() metric!: string;
  @ApiProperty({ description: "'' for the total" }) dimension!: string;
  @ApiProperty({ enum: AnalyticsGrain, enumName: 'AnalyticsGrain' }) grain!: AnalyticsGrain;
  @ApiProperty() definitionVersion!: number;
  @ApiProperty({ type: [AnalyticsPointDto] }) points!: AnalyticsPointDto[];
}

export class AnalyticsBreakdownValueDto {
  @ApiProperty({
    description: 'The dimension value, `(none)` when unknown, `(other)` for the folded rest',
  })
  key!: string;
  @ApiProperty() value!: number;
}

export class AnalyticsBreakdownDto {
  @ApiProperty() metric!: string;
  @ApiProperty() dimension!: string;
  @ApiProperty({ description: 'First day, YYYY-MM-DD' }) from!: string;
  @ApiProperty({ description: 'Last day, YYYY-MM-DD, included' }) to!: string;
  @ApiProperty({ enum: POINT_STATUSES }) status!: PointStatus;
  @ApiProperty({ description: 'Days of the range whose values are not kept, left out of the sum' })
  missingDays!: number;
  @ApiProperty({ description: 'Whether the rarest values were folded into (other)' })
  truncated!: boolean;
  @ApiProperty({ type: [AnalyticsBreakdownValueDto] }) values!: AnalyticsBreakdownValueDto[];
}

export class AnalyticsTileDto {
  @ApiProperty() metric!: string;
  @ApiProperty({ type: AnalyticsPointDto }) current!: AnalyticsPointDto;
  @ApiProperty({ type: AnalyticsPointDto }) previous!: AnalyticsPointDto;
}

export class AnalyticsOverviewDto {
  @ApiProperty({ enum: AnalyticsGrain, enumName: 'AnalyticsGrain' }) grain!: AnalyticsGrain;
  @ApiProperty() periodStart!: string;
  @ApiProperty({ type: [AnalyticsTileDto] }) tiles!: AnalyticsTileDto[];
}

export class AnalyticsPresenceSampleDto {
  @ApiProperty() at!: string;
  @ApiProperty() activeBrowsers!: number;
  @ApiProperty() activeBrowsersPlaying!: number;
  @ApiProperty() activeBrowsersBuilding!: number;
  @ApiProperty() activeBrowsersHosting!: number;
  @ApiProperty() anonTabs!: number;
  @ApiProperty() anonTabsPlaying!: number;
  @ApiProperty() anonTabsBuilding!: number;
  @ApiProperty() anonTabsHosting!: number;
  @ApiProperty() accounts!: number;
  @ApiProperty() accountsPlaying!: number;
  @ApiProperty() accountsBuilding!: number;
  @ApiProperty() accountsHosting!: number;
}

export class AnalyticsGameNowDto {
  @ApiProperty({ format: 'uuid' }) releaseId!: string;
  @ApiProperty({ type: String, nullable: true }) name!: string | null;
  @ApiProperty({ description: 'Consenting browsers playing it in the last minute' })
  browsers!: number;
  @ApiProperty({ description: 'Anonymous pings from it in the last minute' }) anonTabs!: number;
}

export class AnalyticsAnonAnswersDto {
  @ApiProperty({ description: 'Pings from tabs that refused analytics' }) declined!: number;
  @ApiProperty({ description: 'Pings from tabs that have not answered yet' }) unanswered!: number;
  @ApiProperty({ description: 'Pings that did not say' }) unknown!: number;
}

export class AnalyticsLiveDto {
  @ApiProperty({ description: 'Minute-active, not instantaneous; accounts are instantaneous' })
  note!: string;
  @ApiProperty({ type: [AnalyticsPresenceSampleDto], description: 'The last 60 sampled minutes' })
  samples!: AnalyticsPresenceSampleDto[];
  @ApiProperty({
    type: AnalyticsPresenceSampleDto,
    description: 'The current minute so far, provisional',
  })
  current!: AnalyticsPresenceSampleDto;
  @ApiProperty({
    type: AnalyticsAnonAnswersDto,
    description: 'The anonymous tabs of the current minute, by what they answered',
  })
  anonymousByAnswer!: AnalyticsAnonAnswersDto;
  @ApiProperty({ type: [AnalyticsGameNowDto] }) gamesNow!: AnalyticsGameNowDto[];
}

export class AnalyticsPresenceDto {
  @ApiProperty({ type: [AnalyticsPresenceSampleDto] }) samples!: AnalyticsPresenceSampleDto[];
}

export class AnalyticsCohortOffsetDto {
  @ApiProperty() offsetDays!: number;
  @ApiProperty({ type: Number, nullable: true, description: 'Null until the return day is final' })
  retained!: number | null;
  @ApiProperty({ type: Number, nullable: true }) rate!: number | null;
  @ApiProperty() mature!: boolean;
}

export class AnalyticsCohortDto {
  @ApiProperty() cohortDay!: string;
  @ApiProperty() size!: number;
  @ApiProperty({ type: [AnalyticsCohortOffsetDto] }) offsets!: AnalyticsCohortOffsetDto[];
}

export class AnalyticsRetentionDto {
  @ApiProperty({ enum: AnalyticsRetentionKind, enumName: 'AnalyticsRetentionKind' })
  kind!: AnalyticsRetentionKind;
  @ApiProperty() version!: number;
  @ApiProperty({ type: [AnalyticsCohortDto] }) cohorts!: AnalyticsCohortDto[];
}

export class AnalyticsFunnelStepDto {
  @ApiProperty({ enum: ['visited', 'played', 'signedUp', 'createdProject', 'published'] })
  step!: string;
  @ApiProperty() count!: number;
}

export class AnalyticsFunnelDto {
  @ApiProperty() from!: string;
  @ApiProperty() to!: string;
  @ApiProperty({
    description:
      'Consenting browsers first seen in the range, each step counted after the one before',
  })
  population!: string;
  @ApiProperty({ type: [AnalyticsFunnelStepDto] }) steps!: AnalyticsFunnelStepDto[];
}

export const FIRST_ACTION_KINDS = ['PLAY', 'SIGNUP', 'PROJECT_CREATED', 'COMMENT', 'LIKE'] as const;
export type FirstActionKind = (typeof FIRST_ACTION_KINDS)[number];

export class AnalyticsFirstActionKindDto {
  @ApiProperty({ enum: FIRST_ACTION_KINDS, enumName: 'AnalyticsFirstActionKind' })
  kind!: FirstActionKind;
  @ApiProperty({ description: 'Browsers that did it at least once since their first visit' })
  visitors!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Median seconds from the first visit to the first time they did it; null when nobody did',
  })
  medianSeconds!: number | null;
  @ApiProperty({
    type: [Number],
    description: 'Browsers whose first action it was, one count per bucket of `bucketEdges`',
  })
  firstByBucket!: number[];
}

export class AnalyticsFirstActionDto {
  @ApiProperty() from!: string;
  @ApiProperty() to!: string;
  @ApiProperty({
    description:
      "Consenting browsers first seen in the range. A play is the browser's own; the rest is what its linked account did since that first visit",
  })
  population!: string;
  @ApiProperty({ description: 'Browsers first seen in the range' }) arrived!: number;
  @ApiProperty({ description: 'Those that did at least one action since' }) acted!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Median seconds from the first visit to the first action; null when nobody acted',
  })
  medianSeconds!: number | null;
  @ApiProperty({
    type: [Number],
    description:
      'Seconds where one bucket ends and the next starts. The first bucket starts at 0 and the last has no end, so there is one more bucket than edges',
  })
  bucketEdges!: number[];
  @ApiProperty({ type: [AnalyticsFirstActionKindDto] }) kinds!: AnalyticsFirstActionKindDto[];
}

export const DROP_OFF_STAGES = [
  'ONE_PAGE',
  'BROWSED',
  'PLAYED',
  'SIGNED_UP',
  'CREATED',
  'PUBLISHED',
] as const;
export type DropOffStage = (typeof DROP_OFF_STAGES)[number];

export class AnalyticsDropOffStageDto {
  @ApiProperty({
    enum: DROP_OFF_STAGES,
    enumName: 'AnalyticsDropOffStage',
    description:
      'The furthest a browser got: one page and nothing else, several pages, a play, a sign-up, a project, a published game',
  })
  stage!: DropOffStage;
  @ApiProperty({ description: 'Browsers first seen in the range that got this far and no further' })
  arrived!: number;
  @ApiProperty({ description: 'Those of them that have left' }) left!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Median seconds between the first and the last sighting of those that left; null when none did',
  })
  medianSeconds!: number | null;
  @ApiProperty({
    type: [Number],
    description: 'Those that left, one count per bucket of `bucketEdges`',
  })
  leftByBucket!: number[];
}

export class AnalyticsLastPageDto {
  @ApiProperty({ description: 'The route of the page, `(none)` for a browser that reported none' })
  route!: string;
  @ApiProperty({ description: 'Browsers that left with this page as the last one they opened' })
  visitors!: number;
}

export class AnalyticsDropOffDto {
  @ApiProperty() from!: string;
  @ApiProperty() to!: string;
  @ApiProperty({ description: 'Consenting browsers first seen in the range' })
  population!: string;
  @ApiProperty({ description: 'Days without a sighting after which a browser has left' })
  inactiveDays!: number;
  @ApiProperty({ description: 'Browsers first seen in the range' }) arrived!: number;
  @ApiProperty({ description: 'Those not seen for `inactiveDays` days or more' }) left!: number;
  @ApiProperty({ description: 'Those that left without ever starting a second session' })
  leftAfterOneVisit!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Median seconds between the first and the last sighting of those that left; null when none did',
  })
  medianSeconds!: number | null;
  @ApiProperty({
    type: [Number],
    description:
      'Seconds where one bucket ends and the next starts. The first bucket starts at 0 and the last has no end, so there is one more bucket than edges',
  })
  bucketEdges!: number[];
  @ApiProperty({ type: [AnalyticsDropOffStageDto] }) stages!: AnalyticsDropOffStageDto[];
  @ApiProperty({
    type: [AnalyticsLastPageDto],
    description: 'The pages most often opened last by those that left, most frequent first',
  })
  lastPages!: AnalyticsLastPageDto[];
}

export class AnalyticsGameDto {
  @ApiProperty({ format: 'uuid' }) releaseId!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Null for a game since deleted' })
  name!: string | null;
  @ApiProperty() plays!: number;
  @ApiProperty() playtimeMs!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Null over a range reaching before the raw window: distinct players cannot be added',
  })
  players!: number | null;
  @ApiProperty() mpSessions!: number;
}

export class AnalyticsGamesDto {
  @ApiProperty({ description: 'First day, YYYY-MM-DD' }) from!: string;
  @ApiProperty({ description: 'Last day, YYYY-MM-DD, included' }) to!: string;
  @ApiProperty({ enum: POINT_STATUSES }) status!: PointStatus;
  @ApiProperty({ description: 'Days of the range whose values are not kept, left out of the sums' })
  missingDays!: number;
  @ApiProperty({ type: [AnalyticsGameDto] }) items!: AnalyticsGameDto[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() limit!: number;
}

export class AnalyticsIngestTotalsDto {
  @ApiProperty() accepted!: number;
  @ApiProperty() rejected!: number;
  @ApiProperty() throttled!: number;
  @ApiProperty() writeErrors!: number;
}

export class AnalyticsClassLagDto {
  @ApiProperty() finalization!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) lastFinalDay!: string | null;
}

export class AnalyticsHealthDto {
  @ApiProperty({ type: AnalyticsIngestTotalsDto, description: 'Over the last 24 hours' })
  ingest!: AnalyticsIngestTotalsDto;
  @ApiProperty({ type: [AnalyticsClassLagDto] }) finalization!: AnalyticsClassLagDto[];
  @ApiProperty() projectionBacklog!: number;
  @ApiProperty({ type: String, nullable: true }) oldestProjectionWork!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Oldest raw day still stored' })
  oldestRawDay!: string | null;
}
