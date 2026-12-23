import { BadRequestException, ForbiddenException, HttpStatus } from '@nestjs/common';

import { CodedException } from '../common/coded.exception';
import type {
  AccountLinkRequiredDto,
  PendingLinkExpiredDto,
  ProofRefusedDto,
  UnconfirmedSignInDto,
} from './dto/auth-error-response.dto';
import type { LastSignInMethodDto, LinkedElsewhereDto } from './dto/linked-account.dto';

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

/** The same refusal to somebody who signed in through a provider, who typed no address. */
export function unconfirmedSignIn(email: string, mailed: boolean): CodedException {
  return new CodedException(
    HttpStatus.FORBIDDEN,
    'EMAIL_NOT_VERIFIED' satisfies UnconfirmedSignInDto['code'],
    'Confirm your email address before signing in',
    { email, mailed } satisfies Pick<UnconfirmedSignInDto, 'email' | 'mailed'>,
  );
}

/** `cause` when the provider itself refused what it was given. */
export function proofRefused(cause?: unknown): CodedException {
  return new CodedException(
    HttpStatus.FORBIDDEN,
    'PROOF_REFUSED' satisfies ProofRefusedDto['code'],
    'This does not show that the account is yours',
    {},
    { cause },
  );
}

/** What the client needs to ask for the proof, and to give it back with it. */
export type LinkOffer = Pick<
  AccountLinkRequiredDto,
  'provider' | 'email' | 'methods' | 'pendingLink'
>;

export function accountLinkRequired(offer: LinkOffer): CodedException {
  return new CodedException(
    HttpStatus.CONFLICT,
    'ACCOUNT_LINK_REQUIRED' satisfies AccountLinkRequiredDto['code'],
    'An account already has this address',
    { ...offer },
  );
}

export function pendingLinkExpired(): CodedException {
  return new CodedException(
    HttpStatus.GONE,
    'PENDING_LINK_EXPIRED' satisfies PendingLinkExpiredDto['code'],
    'This took too long, sign in again',
  );
}

export function linkedElsewhere(): CodedException {
  return new CodedException(
    HttpStatus.CONFLICT,
    'LINKED_ELSEWHERE' satisfies LinkedElsewhereDto['code'],
    'This account is already linked to another Naucto account',
  );
}

export function lastSignInMethod(): CodedException {
  return new CodedException(
    HttpStatus.CONFLICT,
    'LAST_SIGN_IN_METHOD' satisfies LastSignInMethodDto['code'],
    'This is the only way to sign in to your account',
  );
}

export function invalidEmailToken(): BadRequestException {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    error: 'Bad Request',
    message: 'This link is invalid or has expired',
    code: 'INVALID_EMAIL_TOKEN' satisfies AuthErrorCode,
  });
}
