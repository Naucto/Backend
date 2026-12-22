import { ApiProperty } from '@nestjs/swagger';

import { DEFAULT_PAGE_SIZE } from '../../../common/dto/pagination-query.dto';
import { UserSummaryDto } from '../../friends/dto/friend.dto';

export class BlockedPersonDto extends UserSummaryDto {
  @ApiProperty({
    description: 'When the caller blocked this person (ISO 8601)',
    example: '2026-12-22T09:00:00.000Z',
  })
  since!: string;
}

export class BlockedPeopleDto {
  @ApiProperty({ type: [BlockedPersonDto] })
  people!: BlockedPersonDto[];

  @ApiProperty({ description: 'People the caller blocked', example: 2 })
  total!: number;

  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: DEFAULT_PAGE_SIZE })
  limit!: number;
}
