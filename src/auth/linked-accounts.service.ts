import { Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { isEmail } from 'class-validator';
import { randomUUID } from 'crypto';

import { normalizeEmail } from '../common/email-address';
import { UserService } from '../routes/user/user.service';
import { proofRefused } from './auth.error';
import { OutsideAccount } from './auth.types';
import { HANDLE_FORBIDDEN_RUN, HANDLE_MAX, HANDLE_MIN } from './handle-policy';

/** Random characters appended, after an underscore, to a minted handle someone already holds. */
const HANDLE_SUFFIX_RANDOM_LENGTH = 5;

/** What somebody showed to say an account is theirs, once a provider has answered for its part. */
export type Evidence = { password: string } | OutsideAccount;

const keyOf = ({
  provider,
  subject,
}: OutsideAccount): Prisma.LinkedAccountProviderSubjectCompoundUniqueInput => ({
  provider,
  subject,
});

/**
 * Which Naucto account somebody's account at a provider opens. A link answers first, and an address
 * only where there is none: the address of an outside account may change, or become somebody else's.
 */
@Injectable()
export class LinkedAccountsService {
  constructor(private readonly userService: UserService) {}

  /**
   * The account as it stands once nobody else can change it, until the transaction ends. What a
   * sign-in reads of an account decides who gets in, so it may not be read before a reset, a
   * deletion or another sign-in that is changing it has committed.
   */
  private async hold(
    where: { id: string } | { email: string },
    tx: Prisma.TransactionClient,
  ): Promise<User | null> {
    const found = await tx.user.findUnique({ where, select: { id: true } });
    if (!found) {
      return null;
    }
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${found.id}::uuid FOR UPDATE`;
    return tx.user.findFirst({ where: { ...where, deletedAt: null } });
  }

  private async linkedTo(
    outside: OutsideAccount,
    tx: Prisma.TransactionClient,
  ): Promise<User | null> {
    const where = { provider_subject: keyOf(outside) };
    const link = await tx.linkedAccount.findUnique({ where, select: { userId: true } });
    const account = link && (await this.hold({ id: link.userId }, tx));
    if (!account) {
      return null;
    }
    // Counted again now that the account is held: the link may have gone with a reset meanwhile.
    const { count } = await tx.linkedAccount.updateMany({
      where: { ...keyOf(outside), userId: account.id },
      data: { label: outside.label },
    });
    return count === 1 ? account : null;
  }

  private async link(
    userId: string,
    outside: OutsideAccount,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.linkedAccount.create({ data: { ...keyOf(outside), label: outside.label, userId } });
  }

  private async mintHandle(name: string, tx: Prisma.TransactionClient): Promise<string> {
    // A provider's display name is free text, while a handle has to pass the handle rule, with
    // room left for the suffix that tells two of them apart.
    const cleaned = name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(HANDLE_FORBIDDEN_RUN, '_')
      .slice(0, HANDLE_MAX - 1 - HANDLE_SUFFIX_RANDOM_LENGTH);
    const handle = cleaned.length < HANDLE_MIN ? 'user' : cleaned;
    const taken = await tx.user.findUnique({ where: { username: handle }, select: { id: true } });

    return taken ? `${handle}_${randomUUID().slice(0, HANDLE_SUFFIX_RANDOM_LENGTH)}` : handle;
  }

  /**
   * Whoever proves an address owns the account nobody had confirmed it for. All that could sign in
   * to it before goes: it was set up by someone who never showed the address was theirs.
   */
  private async claim(account: User, tx: Prisma.TransactionClient): Promise<User> {
    await tx.refreshToken.deleteMany({ where: { userId: account.id } });
    await tx.linkedAccount.deleteMany({ where: { userId: account.id } });
    return tx.user.update({
      where: { id: account.id },
      data: { emailVerifiedAt: new Date(), password: null },
    });
  }

  /**
   * The account the outside one signs in to, linked to it by the time this returns, and created
   * when there is none. One whose address is still to be confirmed is returned as it is: it is the
   * caller's to refuse. May lose a race for the link, the address or the handle to another sign-in,
   * which is a unique violation: run again, it finds what the winner wrote.
   */
  async accountFor(outside: OutsideAccount, tx: Prisma.TransactionClient): Promise<User> {
    const linked = await this.linkedTo(outside, tx);
    if (linked) {
      return linked;
    }

    // Not every provider checks what it hands over, and this is about to be mailed.
    const email =
      outside.email !== null && isEmail(outside.email) ? normalizeEmail(outside.email) : null;
    if (email === null) {
      throw new UnauthorizedException('This account has no address to sign up with');
    }

    let account = await this.hold({ email }, tx);
    if (!account) {
      account = await this.userService.createOAuthUser(
        {
          email,
          username: await this.mintHandle(outside.name, tx),
          emailVerifiedAt: outside.vouched ? new Date() : null,
        },
        tx,
      );
    } else if (!outside.vouched) {
      throw new UnauthorizedException(
        'An account already has this address, which nobody vouches for',
      );
    } else if (account.emailVerifiedAt === null) {
      account = await this.claim(account, tx);
    }
    await this.link(account.id, outside, tx);

    return account;
  }

  /**
   * Whether it opens the account. An outside account linked to nobody does when signing in with it
   * would link it to this account by itself, and is then linked the same way.
   */
  private async opens(
    evidence: Evidence,
    account: User,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    if ('password' in evidence) {
      return account.password !== null && bcrypt.compare(evidence.password, account.password);
    }
    const link = await tx.linkedAccount.findUnique({
      where: { provider_subject: keyOf(evidence) },
      select: { userId: true },
    });
    if (link) {
      return link.userId === account.id;
    }
    if (
      !evidence.vouched ||
      account.emailVerifiedAt === null ||
      evidence.email === null ||
      normalizeEmail(evidence.email) !== account.email
    ) {
      return false;
    }
    await this.link(account.id, evidence, tx);
    return true;
  }

  /**
   * The account, held until the transaction ends, once the evidence shows that it is theirs. Never
   * another one: what opens somebody else's account proves nothing here. May lose a race for the
   * link, as `accountFor` does.
   */
  async prove(userId: string, evidence: Evidence, tx: Prisma.TransactionClient): Promise<User> {
    const account = await this.hold({ id: userId }, tx);
    if (!account || !(await this.opens(evidence, account, tx))) {
      throw proofRefused();
    }
    return account;
  }
}
