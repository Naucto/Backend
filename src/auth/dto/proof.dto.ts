import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsNotEmpty, IsObject, IsString, MaxLength, ValidateNested } from 'class-validator';

import { OneOf } from '../../common/decorators/one-of';
import type { Proof, ProviderCredential } from '../auth.service';
import { SIGN_IN_METHODS } from '../sign-in-methods';
import { TOKEN_MAX_LENGTH } from './email-flows.dto';
import { GithubLoginDto, GoogleCodeDto, MicrosoftLoginDto } from './login.dto';

/** A sign-in through a provider: exactly one of its fields. */
export class ProviderSignInDto {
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

/** What shows that an account is one's own: exactly one of its fields. */
export class ProofDto extends ProviderSignInDto {
  @ApiPropertyOptional({ description: 'Current password of the account' })
  @OneOf(SIGN_IN_METHODS)
  @IsString()
  @IsNotEmpty()
  password?: string;
}

export class ReauthenticateDto {
  @ApiProperty({ type: ProofDto })
  @IsObject()
  @ValidateNested()
  @Type(() => ProofDto)
  proof!: ProofDto;
}

export class CompletePendingLinkDto extends ReauthenticateDto {
  @ApiProperty({ description: 'What the sign-in through the provider answered' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(TOKEN_MAX_LENGTH)
  pendingLink!: string;
}

function credentialOf({
  google,
  github,
  microsoft,
}: ProviderSignInDto): ProviderCredential | undefined {
  if (google) {
    return { provider: 'google', credential: google };
  }
  if (github) {
    return { provider: 'github', credential: github.code };
  }
  return microsoft && { provider: 'microsoft', credential: microsoft.token };
}

/** Validation lets exactly one of the fields through; a body that got past it proves nothing. */
export function proofOf(dto: ProofDto): Proof {
  return credentialOf(dto) ?? { password: dto.password ?? '' };
}

export function providerCredentialOf(dto: ProviderSignInDto): ProviderCredential {
  const given = credentialOf(dto);
  if (!given) {
    throw new BadRequestException('A sign-in through a provider is expected');
  }
  return given;
}
