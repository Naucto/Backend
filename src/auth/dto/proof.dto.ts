import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsNotEmpty, IsObject, IsString, ValidateNested } from 'class-validator';

import { OneOf } from '../../common/decorators/one-of';
import { SIGN_IN_METHODS } from '../sign-in-methods';
import { GithubLoginDto, GoogleCodeDto, MicrosoftLoginDto } from './login.dto';

/** What shows that an account is one's own: exactly one of its fields. */
export class ProofDto {
  @ApiPropertyOptional({ description: 'Current password of the account' })
  @OneOf(SIGN_IN_METHODS)
  @IsString()
  @IsNotEmpty()
  password?: string;

  @ApiPropertyOptional({ type: GoogleCodeDto })
  @OneOf(SIGN_IN_METHODS)
  @IsObject()
  @ValidateNested()
  @Type(() => GoogleCodeDto)
  google?: GoogleCodeDto;

  @ApiPropertyOptional({ type: GithubLoginDto })
  @OneOf(SIGN_IN_METHODS)
  @IsObject()
  @ValidateNested()
  @Type(() => GithubLoginDto)
  github?: GithubLoginDto;

  @ApiPropertyOptional({ type: MicrosoftLoginDto })
  @OneOf(SIGN_IN_METHODS)
  @IsObject()
  @ValidateNested()
  @Type(() => MicrosoftLoginDto)
  microsoft?: MicrosoftLoginDto;
}

export class ReauthenticateDto {
  @ApiProperty({ type: ProofDto })
  @IsObject()
  @ValidateNested()
  @Type(() => ProofDto)
  proof!: ProofDto;
}
