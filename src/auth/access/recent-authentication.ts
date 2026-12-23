import { HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';

import { CodedException } from '../../common/coded.exception';
import { PrismaService } from '../../prisma/prisma.service';
import type { ReauthenticationRequiredDto } from '../dto/auth-error-response.dto';
import { SIGN_IN_METHODS_SELECT, signInMethodsOf } from '../sign-in-methods';

const RECENT_AUTHENTICATION_S = 15 * 60;

/** Seconds during which an authentication still allows a sensitive change; 0 when it is too old. */
export function recentFor(authenticatedAt: Date | null): number {
  if (authenticatedAt === null) {
    return 0;
  }
  const elapsed = (Date.now() - authenticatedAt.getTime()) / 1000;
  return Math.max(0, Math.floor(RECENT_AUTHENTICATION_S - elapsed));
}

/** What a request for a sensitive change shows of who makes it. */
export interface Credentials {
  /** When its session last proved who it is; null for one opened before that was recorded. */
  authenticatedAt: Date | null;
  /** The current password, when the request carries it. */
  password?: string | undefined;
}

/**
 * Whether whoever holds a session is still the person who opened it: a sensitive change is refused
 * once they last proved it too long ago, until they prove it again.
 */
@Injectable()
export class RecentAuthentication {
  constructor(private readonly prisma: PrismaService) {}

  async require(userId: string, authenticatedAt: Date | null): Promise<void> {
    if (recentFor(authenticatedAt) > 0) {
      return;
    }
    const account = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: SIGN_IN_METHODS_SELECT,
    });
    throw new CodedException(
      HttpStatus.FORBIDDEN,
      'REAUTHENTICATION_REQUIRED' satisfies ReauthenticationRequiredDto['code'],
      'Confirm it is you to go on',
      { methods: signInMethodsOf(account) } satisfies Pick<ReauthenticationRequiredDto, 'methods'>,
    );
  }

  /**
   * The same for a change whose request may carry the current password instead. A wrong one is
   * refused however recent the session is. Answers when the person last proved who they are.
   */
  async requireOrPassword(
    account: { id: string; password: string | null },
    { authenticatedAt, password }: Credentials,
  ): Promise<Date | null> {
    if (account.password === null || password === undefined) {
      await this.require(account.id, authenticatedAt);
      return authenticatedAt;
    }
    if (!(await bcrypt.compare(password, account.password))) {
      throw new UnauthorizedException('Current password is incorrect');
    }
    return new Date();
  }
}
