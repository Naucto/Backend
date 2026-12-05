import { HttpStatus } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';

import { PROJECT_BLOB_MAX_BYTES, PROJECT_CONTENT_MAX_BYTES } from '../content-size';
import { PROJECT_TOO_LARGE_CODE } from '../project.error';
import { PROJECT_DEFAULT_MAX_VERSIONS } from './project-field-limits';

export class ContentSizeBreakdownDto {
  @ApiProperty({ example: 2048, description: 'UTF-8 bytes of Lua source' })
  code!: number;

  @ApiProperty({ example: 512, description: 'Painted sprite-sheet pixels' })
  sprites!: number;

  @ApiProperty({ example: 4, description: 'Sprites with at least one flag set' })
  flags!: number;

  @ApiProperty({ example: 300, description: 'Map tiles set' })
  map!: number;

  @ApiProperty({
    example: 1024,
    description: 'UTF-8 bytes of instruments, patterns, songs, sfx and samples',
  })
  sound!: number;

  @ApiProperty({ example: 112, description: 'Bytes of the colour palette' })
  palette!: number;

  @ApiProperty({ example: 4000, description: 'Sum of every category' })
  total!: number;

  @ApiProperty({
    example: 1,
    description: 'Game document schema version (0 = legacy document)',
  })
  schemaVersion!: number;
}

export class ProjectLimitsDto {
  @ApiProperty({
    example: PROJECT_CONTENT_MAX_BYTES,
    description: 'Maximum logical content size (bytes) a game can be published at',
  })
  maxContentBytes!: number;

  @ApiProperty({
    example: PROJECT_BLOB_MAX_BYTES,
    description: 'Maximum size (bytes) of an uploaded project blob',
  })
  maxBlobBytes!: number;

  @ApiProperty({
    example: PROJECT_DEFAULT_MAX_VERSIONS,
    description:
      'Versions a project keeps, autosaves and named ones together; past it the oldest autosave goes first, then the oldest named version',
  })
  maxVersions!: number;
}

export class ProjectSizeDto {
  @ApiProperty({
    format: 'uuid',
    example: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    description: 'Project ID',
  })
  projectId!: string;

  @ApiProperty({ type: ContentSizeBreakdownDto })
  contentSize!: ContentSizeBreakdownDto;

  @ApiProperty({
    example: PROJECT_CONTENT_MAX_BYTES,
    description: 'Maximum logical content size (bytes) a game can be published at',
  })
  maxContentBytes!: number;

  @ApiProperty({
    example: true,
    description: 'Whether the project fits within the publishing budget',
  })
  withinBudget!: boolean;
}

export class ProjectTooLargeDto {
  @ApiProperty({ example: HttpStatus.PAYLOAD_TOO_LARGE })
  statusCode!: number;

  @ApiProperty({ example: 'Payload Too Large' })
  error!: string;

  @ApiProperty({ example: PROJECT_TOO_LARGE_CODE })
  code!: string;

  @ApiProperty({
    example: `Project content is 1200000 bytes, above the ${PROJECT_CONTENT_MAX_BYTES} bytes limit`,
  })
  message!: string;

  @ApiProperty({ type: ContentSizeBreakdownDto })
  contentSize!: ContentSizeBreakdownDto;

  @ApiProperty({ example: PROJECT_CONTENT_MAX_BYTES })
  maxContentBytes!: number;
}
