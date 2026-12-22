import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module';
import { VisibilityModule } from '../../visibility/visibility.module';
import { AnalyticsCoreModule } from '../analytics/analytics-core.module';
import { S3Module } from '../s3/s3.module';
import { HubController } from './hub.controller';
import { HubService } from './hub.service';
import { ProjectController } from './project.controller';
import { ProjectService } from './project.service';
import { ProjectContentController } from './project-content.controller';
import { ProjectContentService } from './project-content.service';
import { ShareController } from './share.controller';
import { ShareService } from './share.service';

@Module({
  imports: [PrismaModule, S3Module, AnalyticsCoreModule, VisibilityModule],
  // Express tries routes in registration order, controller by controller as listed here, and
  // `projects/:id` takes any first segment. The controllers holding literal routes (`releases…`,
  // `limits`, `count`) therefore come before the one holding `:id`, and inside a controller every
  // literal route is declared above the first `:id` one; a literal route registered below would be
  // caught by `:id` and answer 400 for a segment that is not an id.
  controllers: [HubController, ProjectContentController, ProjectController, ShareController],
  providers: [ProjectService, ProjectContentService, HubService, ShareService],
  exports: [ProjectService, ProjectContentService, HubService],
})
export class ProjectModule {}
