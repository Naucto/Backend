import { Module } from '@nestjs/common';

import { AiModule } from '../routes/ai/ai.module';
import { ProjectModule } from '../routes/project/project.module';
import { WorkSessionModule } from '../routes/work-session/work-session.module';
import { TasksService } from './tasks/tasks.service';

@Module({
  imports: [AiModule, ProjectModule, WorkSessionModule],
  providers: [TasksService],
})
export class TasksModule {}
