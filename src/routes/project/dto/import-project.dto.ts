import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsArray, IsNotEmpty, IsOptional, IsString } from 'class-validator';

/**
 * A multipart form repeats a field for each value of a list, so one tag arrives as a string and
 * several as an array. A tag may hold a comma, so a single one is never split.
 */
const repeatedField = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? [value] : value;

/**
 * A game exported from Naucto, sent back with the texts the client read from its document. No
 * maximum length is checked here: the texts are fitted to the project's limits, not refused.
 */
export class ImportProjectDto {
  @ApiProperty({
    type: 'string',
    format: 'binary',
    description: 'The game document, as a Yjs update: what `GET /projects/:id/content` answers',
  })
  file?: unknown;

  @ApiProperty({ description: 'The name of the game, not empty once trimmed', example: 'Snake' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ example: 'Eat the apples, not your tail' })
  @IsOptional()
  @IsString()
  shortDesc?: string;

  @ApiPropertyOptional({ example: 'Arrow keys to turn. The snake grows with every apple.' })
  @IsOptional()
  @IsString()
  longDesc?: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Repeated once per tag',
    example: ['Arcade', 'Classic'],
  })
  @Transform(repeatedField)
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];
}
