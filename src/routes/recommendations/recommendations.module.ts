import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { PresenceModule } from '../../presence/presence.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { CollectionsModule } from '../collections/collections.module';
import { FriendsModule } from '../friends/friends.module';
import { ProjectModule } from '../project/project.module';
import { HubFeedController } from './hub-feed.controller';
import { HubFeedService } from './hub-feed.service';
import { HubSnapshotService } from './hub-snapshot.service';

/** What the hub puts forward, as opposed to what a listing sorts: its shelves, hero and game of the week. */
@Module({
  imports: [
    AuthModule,
    PrismaModule,
    ProjectModule,
    FriendsModule,
    PresenceModule,
    CollectionsModule,
  ],
  controllers: [HubFeedController],
  providers: [HubSnapshotService, HubFeedService],
})
export class RecommendationsModule {}
