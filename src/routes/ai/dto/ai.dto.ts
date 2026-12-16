import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

/** What AI can have made of a game, for the badge a release carries. */
export const AI_CATEGORIES = ['CODE', 'SPRITES', 'MAPS', 'MUSIC', 'SFX', 'MULTIPLAYER'] as const;
export type AiCategory = (typeof AI_CATEGORIES)[number];

/** Which state of a project the assistant reads. */
export const AI_SAVE_SOURCES = ['draft', 'base', 'latest'] as const;
export type AiSaveSource = (typeof AI_SAVE_SOURCES)[number];

export class AiDeviceRequestDto {
  @ApiPropertyOptional({ example: 'Claude Code on my laptop', maxLength: 80 })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  clientName?: string;

  @ApiPropertyOptional({
    description:
      'Where the approval page sends the browser after the answer: HTTPS, or HTTP on loopback',
    example: 'https://mcp.example.net/oauth/return?attempt=0f6c…',
    maxLength: 2048,
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  returnUrl?: string;
}

/** RFC 8628's answer, in its own field names, which OAuth clients read as they are. */
export class AiDeviceAuthorizationDto {
  @ApiProperty() device_code!: string;
  @ApiProperty({ example: 'ACDE-FGHJ' }) user_code!: string;
  @ApiProperty() verification_uri!: string;
  @ApiProperty() verification_uri_complete!: string;
  @ApiProperty() expires_in!: number;
  @ApiProperty() interval!: number;
}

export const AI_GRANT_TYPES = [
  'urn:ietf:params:oauth:grant-type:device_code',
  'refresh_token',
] as const;

export class AiTokenRequestDto {
  @ApiProperty({ enum: AI_GRANT_TYPES })
  @IsIn(AI_GRANT_TYPES)
  grant_type!: (typeof AI_GRANT_TYPES)[number];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) device_code?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) refresh_token?: string;
}

export class AiTokenDto {
  @ApiProperty() access_token!: string;
  @ApiProperty() refresh_token!: string;
  @ApiProperty({ enum: ['Bearer'] }) token_type!: 'Bearer';
  @ApiProperty({ description: 'Seconds the access token lasts' }) expires_in!: number;
}

export const AI_TOKEN_ERRORS = [
  'authorization_pending',
  'slow_down',
  'access_denied',
  'expired_token',
  'invalid_grant',
  'invalid_request',
] as const;
export type AiTokenErrorCode = (typeof AI_TOKEN_ERRORS)[number];

export class AiTokenErrorDto {
  @ApiProperty({ enum: AI_TOKEN_ERRORS }) error!: AiTokenErrorCode;
  @ApiProperty() error_description!: string;
}

export class AiDeviceDescriptionDto {
  @ApiProperty() clientName!: string;
  @ApiProperty() expiresAt!: Date;
  @ApiProperty({ type: String, nullable: true, description: 'Where to go once answered' })
  returnUrl!: string | null;
}

export class AiGrantDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() clientName!: string;
  @ApiProperty() createdAt!: Date;
  @ApiProperty({ type: Date, nullable: true }) lastUsedAt!: Date | null;
}

export class AiConnectionDto {
  @ApiProperty({ format: 'uuid' }) projectId!: string;
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: Date, nullable: true }) expiresAt!: Date | null;
}

export class AiReachableProjectDto {
  @ApiProperty({ format: 'uuid' }) projectId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'When the assistant last wrote its draft',
  })
  draftUpdatedAt!: Date | null;
}

/** A whole Yjs state of the game, as a multipart file: the server never reads inside it. */
const STATE_FILE = { type: 'string', format: 'binary' } as const;

/** A revision as a multipart field carries it: text, read as a number. */
const revisionOf = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;

/** Categories as a multipart form sends them: repeated, or one comma-separated field. */
const listOf = ({ value }: { value: unknown }): unknown => {
  if (Array.isArray(value)) {
    return value;
  }
  return typeof value === 'string' ? value.split(',').filter(Boolean) : value;
};

export class AiWorkspaceDto {
  @ApiProperty({ description: 'Names the state read; a write must send it back. 0 before any' })
  revision!: number;
  @ApiProperty({ type: Date, nullable: true, description: 'Null before the assistant wrote' })
  updatedAt!: Date | null;
}

/** The two parts of a workspace a person can read. */
export const AI_WORKSPACE_PARTS = ['draft', 'base'] as const;
export type AiWorkspacePart = (typeof AI_WORKSPACE_PARTS)[number];

export class AiWorkspaceReviewDto {
  @ApiProperty({ type: 'integer' })
  @Transform(revisionOf)
  @IsInt()
  @Min(0)
  revision!: number;

  @ApiProperty({
    enum: AI_CATEGORIES,
    isArray: true,
    description: 'What the kept changes touched, repeated or comma-separated; none when absent',
    required: false,
  })
  @Transform(listOf)
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(AI_CATEGORIES.length)
  @IsIn(AI_CATEGORIES, { each: true })
  categories?: AiCategory[];

  @ApiProperty({ ...STATE_FILE, description: 'The open document once the kept changes are in it' })
  base?: unknown;

  @ApiProperty({
    ...STATE_FILE,
    description: 'The same, with the changes still waiting: the next draft',
  })
  draft?: unknown;
}

export class AiSaveQueryDto {
  @ApiPropertyOptional({ enum: AI_SAVE_SOURCES, default: 'draft' })
  @IsOptional()
  @IsIn(AI_SAVE_SOURCES)
  source?: AiSaveSource;
}

/** What a write answers: the revision it made, which the next write sends back. */
export class AiSaveDto {
  @ApiProperty() revision!: number;
  @ApiProperty({ type: Date, nullable: true }) updatedAt!: Date | null;
}

export class AiSaveWriteDto {
  @ApiProperty({ type: 'integer' })
  @Transform(revisionOf)
  @IsInt()
  @Min(0)
  revision!: number;

  @ApiProperty({ ...STATE_FILE, description: 'The new draft' })
  draft?: unknown;

  @ApiPropertyOptional({
    ...STATE_FILE,
    description: 'A new base, after the draft took in a user save',
  })
  base?: unknown;
}

export class AiDeclarationCreateDto {
  @ApiProperty({ enum: AI_CATEGORIES, isArray: true })
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(AI_CATEGORIES.length)
  @IsIn(AI_CATEGORIES, { each: true })
  categories!: AiCategory[];

  @ApiProperty({ maxLength: 1000 }) @IsString() @MaxLength(1000) note!: string;
}

export class AiDeclarationDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: AI_CATEGORIES, isArray: true }) categories!: string[];
  @ApiProperty() note!: string;
  @ApiProperty() createdAt!: Date;
}

export class AiProvenanceDto {
  @ApiProperty({ enum: AI_CATEGORIES, isArray: true }) categories!: string[];
  @ApiProperty({ type: [AiDeclarationDto] }) declarations!: AiDeclarationDto[];
}
