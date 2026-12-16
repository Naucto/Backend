import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module';
import { ProjectModule } from '../project/project.module';
import { S3Module } from '../s3/s3.module';
import {
  AiGrantsController,
  AiMcpController,
  AiOAuthController,
  AiProjectController,
} from './ai.controller';
import { AiService } from './ai.service';
import { AiProvenanceService } from './ai-provenance.service';
import { AiWorkspaceService } from './ai-workspace.service';

@Module({
  imports: [PrismaModule, ProjectModule, S3Module],
  controllers: [AiOAuthController, AiGrantsController, AiProjectController, AiMcpController],
  providers: [AiService, AiWorkspaceService, AiProvenanceService],
  exports: [AiService],
})
export class AiModule {}
