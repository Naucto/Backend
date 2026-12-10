import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';

import { RequiresStaffSession } from '../../auth/access/access.decorators';
import { ADMIN } from '../../auth/access/roles';
import { ParseIdPipe } from '../../common/pipes/parse-id.pipe';
import { AnalyticsQueryService } from './analytics-query.service';
import { AnalyticsTimelineService } from './analytics-timeline.service';
import {
  AnalyticsBreakdownQueryDto,
  AnalyticsGamesQueryDto,
  AnalyticsPeriodQueryDto,
  AnalyticsPresenceQueryDto,
  AnalyticsRangeQueryDto,
  AnalyticsRetentionQueryDto,
  AnalyticsSeriesQueryDto,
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
  AnalyticsPresenceDto,
  AnalyticsRetentionDto,
  AnalyticsSeriesDto,
} from './dto/admin-analytics-response.dto';
import {
  AnalyticsActivityQueryDto,
  AnalyticsArrivalsQueryDto,
  AnalyticsInstantRangeQueryDto,
  AnalyticsReleasesQueryDto,
  AnalyticsTimelineQueryDto,
} from './dto/admin-timeline-query.dto';
import {
  AnalyticsActivityDto,
  AnalyticsArrivalsDto,
  AnalyticsReleasesDto,
  AnalyticsSourcesDto,
  AnalyticsTimelineDto,
} from './dto/admin-timeline-response.dto';
import { UserAnalyticsSummaryDto } from './dto/user-analytics.dto';
import { UserAnalyticsService } from './user-analytics.service';

@ApiTags('admin')
@Controller('admin/analytics')
@RequiresStaffSession(ADMIN)
export class AdminAnalyticsController {
  constructor(
    private readonly analytics: AnalyticsQueryService,
    private readonly users: UserAnalyticsService,
    private readonly timelines: AnalyticsTimelineService,
  ) {}

  @Get('metrics')
  @ApiOperation({ summary: 'Every metric with what it counts, how it combines and its version' })
  @ApiResponse({ status: 200, type: AnalyticsMetricsResponseDto })
  metrics(): AnalyticsMetricsResponseDto {
    return this.analytics.metrics();
  }

  @Get('timeseries')
  @ApiOperation({ summary: 'A metric, or one value of a dimension, per day, ISO week or month' })
  @ApiResponse({ status: 200, type: AnalyticsSeriesDto })
  timeseries(@Query() query: AnalyticsSeriesQueryDto): Promise<AnalyticsSeriesDto> {
    return this.analytics.series(query);
  }

  @Get('breakdown')
  @ApiOperation({ summary: 'A metric split by one dimension over a range of days' })
  @ApiResponse({ status: 200, type: AnalyticsBreakdownDto })
  breakdown(@Query() query: AnalyticsBreakdownQueryDto): Promise<AnalyticsBreakdownDto> {
    return this.analytics.breakdown(query);
  }

  @Get('overview')
  @ApiOperation({ summary: 'The headline metrics of a period and of the period before it' })
  @ApiResponse({ status: 200, type: AnalyticsOverviewDto })
  overview(@Query() query: AnalyticsPeriodQueryDto): Promise<AnalyticsOverviewDto> {
    return this.analytics.overview(query);
  }

  @Get('live')
  @ApiOperation({
    summary: 'The last hour of presence, the current minute and the games playing now',
  })
  @ApiResponse({ status: 200, type: AnalyticsLiveDto })
  live(): Promise<AnalyticsLiveDto> {
    return this.analytics.live();
  }

  @Get('presence')
  @ApiOperation({ summary: 'Minute presence samples over at most seven days' })
  @ApiResponse({ status: 200, type: AnalyticsPresenceDto })
  presence(@Query() query: AnalyticsPresenceQueryDto): Promise<AnalyticsPresenceDto> {
    return this.analytics.presence(query);
  }

  @Get('retention')
  @ApiOperation({ summary: 'D1, D7 and D30 retention of the cohorts starting in a range' })
  @ApiResponse({ status: 200, type: AnalyticsRetentionDto })
  retention(@Query() query: AnalyticsRetentionQueryDto): Promise<AnalyticsRetentionDto> {
    return this.analytics.retention(query);
  }

  @Get('funnel')
  @ApiOperation({ summary: 'From first visit to a published game, within the raw window' })
  @ApiResponse({ status: 200, type: AnalyticsFunnelDto })
  funnel(@Query() query: AnalyticsRangeQueryDto): Promise<AnalyticsFunnelDto> {
    return this.analytics.funnel(query);
  }

  @Get('first-action')
  @ApiOperation({
    summary:
      'How long after their first visit browsers first played, signed up, created, commented or liked',
  })
  @ApiResponse({ status: 200, type: AnalyticsFirstActionDto })
  firstAction(@Query() query: AnalyticsRangeQueryDto): Promise<AnalyticsFirstActionDto> {
    return this.analytics.firstAction(query);
  }

  @Get('drop-off')
  @ApiOperation({
    summary:
      'Of the browsers first seen in a range, which left, how far they had got, after how long and on which page',
  })
  @ApiResponse({ status: 200, type: AnalyticsDropOffDto })
  dropOff(@Query() query: AnalyticsRangeQueryDto): Promise<AnalyticsDropOffDto> {
    return this.analytics.dropOff(query);
  }

  @Get('games')
  @ApiOperation({
    summary:
      'Games ranked by plays, playtime, players or multiplayer sessions over a range of days',
  })
  @ApiResponse({ status: 200, type: AnalyticsGamesDto })
  games(@Query() query: AnalyticsGamesQueryDto): Promise<AnalyticsGamesDto> {
    return this.analytics.games(query);
  }

  @Get('timeline')
  @ApiOperation({
    summary: 'Raw metrics between two instants, per minute to per day, for a game or a source',
  })
  @ApiResponse({ status: 200, type: AnalyticsTimelineDto })
  timeline(@Query() query: AnalyticsTimelineQueryDto): Promise<AnalyticsTimelineDto> {
    return this.timelines.timeline(query);
  }

  @Get('sources')
  @ApiOperation({ summary: 'Where consenting sessions came from between two instants' })
  @ApiResponse({ status: 200, type: AnalyticsSourcesDto })
  sources(@Query() query: AnalyticsInstantRangeQueryDto): Promise<AnalyticsSourcesDto> {
    return this.timelines.sources(query);
  }

  @Get('activity')
  @ApiOperation({
    summary: 'First visits, first plays, sign-ups, projects, releases and anonymous plays',
  })
  @ApiResponse({ status: 200, type: AnalyticsActivityDto })
  activity(@Query() query: AnalyticsActivityQueryDto): Promise<AnalyticsActivityDto> {
    return this.timelines.activity(query);
  }

  @Get('arrivals')
  @ApiOperation({ summary: 'Browsers first seen between two instants, and what each did since' })
  @ApiResponse({ status: 200, type: AnalyticsArrivalsDto })
  arrivals(@Query() query: AnalyticsArrivalsQueryDto): Promise<AnalyticsArrivalsDto> {
    return this.timelines.arrivals(query);
  }

  @Get('releases')
  @ApiOperation({
    summary: 'Published games by part of their name or their id, to narrow a chart to one',
  })
  @ApiResponse({ status: 200, type: AnalyticsReleasesDto })
  releases(@Query() query: AnalyticsReleasesQueryDto): Promise<AnalyticsReleasesDto> {
    return this.timelines.releases(query);
  }

  @Get('users/:id')
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOperation({ summary: 'What analytics counted of one account' })
  @ApiResponse({ status: 200, type: UserAnalyticsSummaryDto })
  user(@Param('id', ParseIdPipe) id: string): Promise<UserAnalyticsSummaryDto> {
    return this.users.summary(id);
  }

  @Get('health')
  @ApiOperation({ summary: 'Ingest errors, finalization progress and projection backlog' })
  @ApiResponse({ status: 200, type: AnalyticsHealthDto })
  health(): Promise<AnalyticsHealthDto> {
    return this.analytics.health();
  }
}
