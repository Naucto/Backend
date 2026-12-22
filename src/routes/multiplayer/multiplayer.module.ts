import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { NotificationsModule } from '../../notifications/notifications.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { VisibilityModule } from '../../visibility/visibility.module';
import { WebRTCModule } from '../../webrtc/webrtc.module';
import { FriendsModule } from '../friends/friends.module';
import { ProjectModule } from '../project/project.module';
import { ReportsModule } from '../reports/reports.module';
import { MultiplayerController } from './multiplayer.controller';
import { MultiplayerService } from './multiplayer.service';
import { MultiplayerAccountingService } from './multiplayer-accounting.service';

@Module({
  imports: [
    ProjectModule,
    PrismaModule,
    WebRTCModule,
    AuthModule,
    FriendsModule,
    NotificationsModule,
    ReportsModule,
    VisibilityModule,
  ],
  controllers: [MultiplayerController],
  providers: [MultiplayerService, MultiplayerAccountingService],
  exports: [MultiplayerService],
})
export class MultiplayerModule {}
