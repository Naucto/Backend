import { BadRequestException, ForbiddenException, HttpStatus } from '@nestjs/common';

/** Raised when a lifetime does not read as a time span such as `15m` or `7d`. */
export class BadTimeSpanError extends Error {
  constructor(value: string) {
    super(`Not a time span: ${value}`);
    this.name = this.constructor.name;
  }
}

/** Raised when a refresh cookie is too short to be one this server encrypted. */
export class MalformedRefreshCookieError extends Error {
  constructor() {
    super('Malformed refresh token cookie');
    this.name = this.constructor.name;
  }
}

/** Codes a client branches on, carried next to the message of the two rejections below. */
export const AUTH_ERROR_CODES = ['EMAIL_NOT_VERIFIED', 'INVALID_EMAIL_TOKEN'] as const;

export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

export function emailNotVerified(): ForbiddenException {
  return new ForbiddenException({
    statusCode: HttpStatus.FORBIDDEN,
    error: 'Forbidden',
    message: 'Confirm your email address before signing in',
    code: 'EMAIL_NOT_VERIFIED' satisfies AuthErrorCode,
  });
}

export function invalidEmailToken(): BadRequestException {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    error: 'Bad Request',
    message: 'This link is invalid or has expired',
    code: 'INVALID_EMAIL_TOKEN' satisfies AuthErrorCode,
  });
}
