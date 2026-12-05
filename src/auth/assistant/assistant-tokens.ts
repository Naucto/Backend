import { createHash } from 'node:crypto';

import { Injectable, UnauthorizedException } from '@nestjs/common';
import { User } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { UserService } from '../../routes/user/user.service';
import { accountOf } from '../strategies/account';

/** An assistant's access token as it is sent: what no session token looks like. */
const ACCESS = /^Bearer (naucto_at_[a-f0-9]{64})$/;
/** How often `lastUsedAt` is written: every MCP call would write otherwise, and "roughly" will do. */
const LAST_USED_EVERY_MS = 60_000;

/** Only the hash of a token is kept, whichever it is. */
export const hashToken = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The account an assistant acts for, and the grant it holds. */
export interface AssistantCaller {
  account: Omit<User, 'password' | 'playerNumber'>;
  grant: AssistantGrant;
}

/** The grant an assistant's request came with. */
export interface AssistantGrant {
  id: string;
  expiresAt: Date;
}

/**
 * The access tokens of the assistants an account connected (the OAuth device flow of the AI
 * routes). Verified by the application's one guard, as a session token is, so that a revoked,
 * expired, deleted or suspended account is refused the same way whatever signed the request.
 */
@Injectable()
export class AssistantTokens {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UserService,
  ) {}

  async verify(authorization: string | undefined): Promise<AssistantCaller> {
    const access = authorization?.match(ACCESS)?.[1];
    const grant = access
      ? await this.prisma.aiGrant.findUnique({ where: { accessTokenHash: hashToken(access) } })
      : null;
    if (!grant || grant.revokedAt || grant.accessExpiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException();
    }
    const account = await accountOf(this.users, grant.userId);
    if (!grant.lastUsedAt || Date.now() - grant.lastUsedAt.getTime() > LAST_USED_EVERY_MS) {
      void this.prisma.aiGrant
        .update({ where: { id: grant.id }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined);
    }
    return { account, grant: { id: grant.id, expiresAt: grant.accessExpiresAt } };
  }
}
