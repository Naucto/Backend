/**
 * A lightweight AppModule used exclusively for Swagger JSON generation.
 * It includes all controllers (for full API documentation) but replaces
 * infrastructure-heavy providers (S3, Prisma, etc.) with no-op stubs so
 * the app can boot without real credentials or a database connection.
 */

import { S3Client } from '@aws-sdk/client-s3';
import { InjectionToken, Module, Provider } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';

import { AccessGuard } from './auth/access/access.guard';
import { AuthModule } from './auth/auth.module';
import { gracefulShutdownModule } from './graceful-shutdown.module';
import { NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';
import { PresenceController, UserPresenceController } from './presence/presence.controller';
import { PresenceService } from './presence/presence.service';
import { PrismaService } from './prisma/prisma.service';
import { AdminAccountController } from './routes/admin/admin-account.controller';
import { AdminAccountService } from './routes/admin/admin-account.service';
import { AdminAuthController } from './routes/admin/admin-auth.controller';
import { AdminSessionService } from './routes/admin/admin-session.service';
import {
  AiGrantsController,
  AiMcpController,
  AiOAuthController,
  AiProjectController,
} from './routes/ai/ai.controller';
import { AiService } from './routes/ai/ai.service';
import { AiProvenanceService } from './routes/ai/ai-provenance.service';
import { AiWorkspaceService } from './routes/ai/ai-workspace.service';
import { AdminAnalyticsController } from './routes/analytics/admin-analytics.controller';
import { AnalyticsIngestController } from './routes/analytics/analytics-ingest.controller';
import { AnalyticsIngestService } from './routes/analytics/analytics-ingest.service';
import { AnalyticsMarkerController } from './routes/analytics/analytics-marker.controller';
import { AnalyticsMarkerService } from './routes/analytics/analytics-marker.service';
import { AnalyticsQueryService } from './routes/analytics/analytics-query.service';
import { AnalyticsTallyService } from './routes/analytics/analytics-tally.service';
import { ANALYTICS_THROTTLERS } from './routes/analytics/analytics-throttler.guard';
import { AnalyticsTimelineService } from './routes/analytics/analytics-timeline.service';
import { UserAnalyticsController } from './routes/analytics/user-analytics.controller';
import { UserAnalyticsService } from './routes/analytics/user-analytics.service';
import {
  CollectionsController,
  UserCollectionsController,
} from './routes/collections/collections.controller';
import { CollectionsService } from './routes/collections/collections.service';
import { FeaturesModule } from './routes/features/features.module';
import { FriendsController, UserFriendshipController } from './routes/friends/friends.controller';
import { FriendsService } from './routes/friends/friends.service';
import { AccountModerationService } from './routes/moderation/account-moderation.service';
import { AdminCaseController } from './routes/moderation/admin-case.controller';
import { AdminModerationAccountController } from './routes/moderation/admin-moderation-account.controller';
import { AdminModerationCollectionController } from './routes/moderation/admin-moderation-collection.controller';
import { AdminModerationCommentController } from './routes/moderation/admin-moderation-comment.controller';
import { AdminModerationLogController } from './routes/moderation/admin-moderation-log.controller';
import { AdminModerationProjectController } from './routes/moderation/admin-moderation-project.controller';
import { CaseService } from './routes/moderation/case.service';
import { ContentModerationService } from './routes/moderation/content-moderation.service';
import { FlagsService } from './routes/moderation/flags.service';
import { ModerationController } from './routes/moderation/moderation.controller';
import { ModerationDirectoryService } from './routes/moderation/moderation-directory.service';
import { ModerationLogService } from './routes/moderation/moderation-log.service';
import { StaffPreviewController } from './routes/moderation/staff-preview.controller';
import { StaffPreviewService } from './routes/moderation/staff-preview.service';
import { StandingService } from './routes/moderation/standing.service';
import { MultiplayerController } from './routes/multiplayer/multiplayer.controller';
import { MultiplayerService } from './routes/multiplayer/multiplayer.service';
import { HubController } from './routes/project/hub.controller';
import { HubService } from './routes/project/hub.service';
import { ProjectController } from './routes/project/project.controller';
import { ProjectService } from './routes/project/project.service';
import { ProjectContentController } from './routes/project/project-content.controller';
import { ProjectContentService } from './routes/project/project-content.service';
import { ProjectCommentController } from './routes/project-comment/project-comment.controller';
import { ProjectCommentService } from './routes/project-comment/project-comment.service';
import { AdminFeaturedReleaseController } from './routes/recommendations/admin-featured-release.controller';
import { FeaturedReleaseController } from './routes/recommendations/featured-release.controller';
import { HubFeedController } from './routes/recommendations/hub-feed.controller';
import { HubFeedService } from './routes/recommendations/hub-feed.service';
import { RecommendationsService } from './routes/recommendations/recommendations.service';
import { AdminReportsController } from './routes/reports/admin-reports.controller';
import { AdminReportsService } from './routes/reports/admin-reports.service';
import { CrashService } from './routes/reports/crash.service';
import { CrashIngestController } from './routes/reports/crash-ingest.controller';
import { ReportsController } from './routes/reports/reports.controller';
import { ReportsService } from './routes/reports/reports.service';
import { EdgeService } from './routes/s3/edge.service';
import { S3Service } from './routes/s3/s3.service';
import { UserModule } from './routes/user/user.module';
import { WorkSessionModule } from './routes/work-session/work-session.module';
import { WebRTCModule } from './webrtc/webrtc.module';

const nullProvider = (token: InjectionToken): Provider => ({
  provide: token,
  useValue: null,
});

@Module({
  imports: [
    gracefulShutdownModule(),
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    AuthModule,
    UserModule,
    WorkSessionModule,
    WebRTCModule,
    FeaturesModule,
    ThrottlerModule.forRoot({ throttlers: ANALYTICS_THROTTLERS }),
  ],
  controllers: [
    HubController,
    ProjectContentController,
    ProjectController,
    MultiplayerController,
    ProjectCommentController,
    NotificationsController,
    FriendsController,
    UserFriendshipController,
    PresenceController,
    UserPresenceController,
    FeaturedReleaseController,
    AdminFeaturedReleaseController,
    HubFeedController,
    CollectionsController,
    UserCollectionsController,
    AnalyticsIngestController,
    AdminAnalyticsController,
    AnalyticsMarkerController,
    UserAnalyticsController,
    AdminAuthController,
    AdminAccountController,
    ReportsController,
    CrashIngestController,
    AdminReportsController,
    ModerationController,
    StaffPreviewController,
    AdminCaseController,
    AdminModerationAccountController,
    AdminModerationProjectController,
    AdminModerationCommentController,
    AdminModerationCollectionController,
    AdminModerationLogController,
    AiOAuthController,
    AiGrantsController,
    AiProjectController,
    AiMcpController,
  ],
  providers: [
    { provide: APP_GUARD, useClass: AccessGuard },
    nullProvider(PrismaService),
    nullProvider(ProjectService),
    nullProvider(ProjectContentService),
    nullProvider(HubService),
    nullProvider(S3Client),
    nullProvider(S3Service),
    nullProvider(EdgeService),
    nullProvider(MultiplayerService),
    nullProvider(ProjectCommentService),
    nullProvider(NotificationsService),
    nullProvider(FriendsService),
    nullProvider(PresenceService),
    nullProvider(RecommendationsService),
    nullProvider(HubFeedService),
    nullProvider(CollectionsService),
    nullProvider(AnalyticsIngestService),
    nullProvider(AnalyticsTallyService),
    nullProvider(AnalyticsQueryService),
    nullProvider(AnalyticsTimelineService),
    nullProvider(AnalyticsMarkerService),
    nullProvider(UserAnalyticsService),
    nullProvider(AdminSessionService),
    nullProvider(AdminAccountService),
    nullProvider(ReportsService),
    nullProvider(AdminReportsService),
    nullProvider(CrashService),
    nullProvider(FlagsService),
    nullProvider(StandingService),
    nullProvider(StaffPreviewService),
    nullProvider(CaseService),
    nullProvider(AccountModerationService),
    nullProvider(ContentModerationService),
    nullProvider(ModerationDirectoryService),
    nullProvider(ModerationLogService),
    nullProvider(AiService),
    nullProvider(AiWorkspaceService),
    nullProvider(AiProvenanceService),
  ],
})
export class SwaggerAppModule {}
