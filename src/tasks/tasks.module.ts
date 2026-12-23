import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { AiModule } from '../routes/ai/ai.module';
import { ProjectModule } from '../routes/project/project.module';
import { WorkSessionModule } from '../routes/work-session/work-session.module';
import { TasksService } from './tasks/tasks.service';

@Module({
  imports: [AiModule, AuthModule, ProjectModule, WorkSessionModule],
  providers: [TasksService],
})
export class TasksModule {}
