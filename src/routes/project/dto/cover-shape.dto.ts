import { HttpStatus } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';

import { COVER_SHAPE_CODE } from '../project.error';
import { PROJECT_COVER_HEIGHT, PROJECT_COVER_WIDTH } from './project-field-limits';

/** What the cover upload answers about a picture that is not the shape of a disk's label. */
export class CoverShapeDto {
  @ApiProperty({ example: HttpStatus.UNPROCESSABLE_ENTITY })
  statusCode!: number;

  @ApiProperty({ example: 'Unprocessable Entity' })
  error!: string;

  @ApiProperty({ enum: [COVER_SHAPE_CODE] })
  code!: typeof COVER_SHAPE_CODE;

  @ApiProperty({ example: 'A cover is 5:4 and 450×360 at most, not 320×180' })
  message!: string;

  @ApiProperty({
    example: 320,
    description: `Width of the picture sent, in pixels; a cover is ${PROJECT_COVER_WIDTH} at most`,
  })
  width!: number;

  @ApiProperty({
    example: 180,
    description: `Height of the picture sent, in pixels; a cover is ${PROJECT_COVER_HEIGHT} at most`,
  })
  height!: number;
}
