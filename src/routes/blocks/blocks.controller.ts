import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';

import { RequiresAuth } from '../../auth/access/access.decorators';
import { RequestWithUser } from '../../auth/auth.types';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { ParseIdPipe } from '../../common/pipes/parse-id.pipe';
import { BlocksService } from '../../visibility/blocks.service';
import { BlockedPeopleDto } from './dto/blocked-people.dto';

const MINUTE_MS = 60_000;

/**
 * A block and its end each reach the friends list of the other, as someone going offline and coming
 * back. There is no end without a block, so this alone bounds how often the two can alternate.
 */
const BLOCKS_PER_MINUTE = 10;

@ApiTags('blocks')
@RequiresAuth()
@UseGuards(ThrottlerGuard)
@Controller('blocks')
export class BlocksController {
  constructor(private readonly blocksService: BlocksService) {}

  @Get()
  @ApiOperation({ summary: 'List the people the caller blocked, the latest first' })
  @ApiResponse({ status: HttpStatus.OK, type: BlockedPeopleDto })
  async list(
    @Req() req: RequestWithUser,
    @Query() query: PaginationQueryDto,
  ): Promise<BlockedPeopleDto> {
    return this.blocksService.list(req.user.id, { page: query.page, limit: query.limit });
  }

  @Put(':userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ identity: { limit: BLOCKS_PER_MINUTE, ttl: MINUTE_MS } })
  @ApiOperation({
    summary: 'Block a person, who is not told; no-op when they are blocked already',
    description:
      'Each also leaves the projects the other owns. The friendship of the two, if any, is kept ' +
      'and comes back with an unblock; the projects do not.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid', description: 'ID of the person' })
  @ApiResponse({ status: HttpStatus.NO_CONTENT })
  @ApiResponse({ status: HttpStatus.BAD_REQUEST, description: 'The caller themselves' })
  @ApiResponse({ status: HttpStatus.NOT_FOUND, description: 'No such account, or a deleted one' })
  @ApiResponse({ status: HttpStatus.TOO_MANY_REQUESTS, description: 'Too many blocks in a minute' })
  @ApiResponse({
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    description:
      'Blocked, but a project was not left: asking again takes them off those of the caller',
  })
  async block(
    @Req() req: RequestWithUser,
    @Param('userId', ParseIdPipe) userId: string,
  ): Promise<void> {
    await this.blocksService.block(req.user.id, userId);
  }

  @Delete(':userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Unblock a person; no-op when they are not blocked' })
  @ApiParam({ name: 'userId', type: String, format: 'uuid', description: 'ID of the person' })
  @ApiResponse({ status: HttpStatus.NO_CONTENT })
  async unblock(
    @Req() req: RequestWithUser,
    @Param('userId', ParseIdPipe) userId: string,
  ): Promise<void> {
    await this.blocksService.unblock(req.user.id, userId);
  }
}
