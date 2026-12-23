import { ApiProperty } from '@nestjs/swagger';

import { AUTH_ERROR_CODES, AuthErrorCode } from '../auth.error';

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
