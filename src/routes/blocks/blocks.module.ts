import { Module } from '@nestjs/common';

import { VisibilityModule } from '../../visibility/visibility.module';
import { BlocksController } from './blocks.controller';

/** The routes of a block. What one does is in `src/visibility`, which every reader depends on. */
@Module({
  imports: [VisibilityModule],
  controllers: [BlocksController],
})
export class BlocksModule {}
