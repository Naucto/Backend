import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module';
import { BlocksService } from './blocks.service';
import { VisibilityService } from './visibility.service';

/** Depends on the database alone, so every feature that shows people can import it. */
@Module({
  imports: [PrismaModule],
  providers: [VisibilityService, BlocksService],
  exports: [VisibilityService, BlocksService],
})
export class VisibilityModule {}
