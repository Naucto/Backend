import { HttpStatus } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';

import { AUTH_ERROR_CODES, AuthErrorCode } from '../auth.error';
import { SIGN_IN_METHODS, SignInMethod } from '../sign-in-methods';

/** A sign-in flow rejection a client tells apart by `code` rather than by its prose. */
export class AuthErrorResponseDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({ example: 'Bad Request' })
  error!: string;

  @ApiProperty({ example: 'This link is invalid or has expired' })
  message!: string;

  @ApiProperty({
    enum: AUTH_ERROR_CODES,
    enumName: 'AuthErrorCode',
    example: 'INVALID_EMAIL_TOKEN',
  })
  code!: AuthErrorCode;
}

/** What a sign-in through a provider answers when the address is still to be confirmed. */
export class UnconfirmedSignInDto {
  @ApiProperty({ example: 403 })
  statusCode!: number;

  @ApiProperty({ example: 'Confirm your email address before signing in' })
  message!: string;

  @ApiProperty({ enum: ['EMAIL_NOT_VERIFIED'] })
  code!: 'EMAIL_NOT_VERIFIED';

  @ApiProperty({ description: 'Address of the account', example: 'user@example.com' })
  email!: string;

  @ApiProperty({
    description: 'Whether a confirmation link was just mailed; at most one goes out a minute',
  })
  mailed!: boolean;
}

/** What a sensitive change answers when whoever asks last proved who they are too long ago. */
export class ReauthenticationRequiredDto {
  @ApiProperty({ example: 403 })
  statusCode!: number;

  @ApiProperty({ example: 'Confirm it is you to go on' })
  message!: string;

  @ApiProperty({ enum: ['REAUTHENTICATION_REQUIRED'] })
  code!: 'REAUTHENTICATION_REQUIRED';

  @ApiProperty({
    description: 'What this account can prove itself with, through POST /auth/reauthenticate',
    enum: SIGN_IN_METHODS,
    enumName: 'SignInMethod',
    isArray: true,
    example: ['password', 'google'],
  })
  methods!: SignInMethod[];
}

export const REAUTHENTICATION_REQUIRED_RESPONSE = {
  status: HttpStatus.FORBIDDEN,
  description: 'Last authentication too old (code REAUTHENTICATION_REQUIRED)',
  type: ReauthenticationRequiredDto,
};

/** What a proof that does not hold for the account answers. */
export class ProofRefusedDto {
  @ApiProperty({ example: 403 })
  statusCode!: number;

  @ApiProperty({ example: 'This does not show that the account is yours' })
  message!: string;

  @ApiProperty({ enum: ['PROOF_REFUSED'] })
  code!: 'PROOF_REFUSED';
}
