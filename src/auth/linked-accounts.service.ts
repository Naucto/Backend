import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { LinkedAccount, Prisma, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { isEmail } from 'class-validator';
import { randomBytes, randomUUID } from 'crypto';

import { normalizeEmail } from '../common/email-address';
import { PrismaService } from '../prisma/prisma.service';
import { UserService } from '../routes/user/user.service';
import { accountSuspended, currentSuspension } from './access/suspension';
import { AccountMailService } from './account-mail.service';
import { hashToken } from './assistant/assistant-tokens';
import {
  lastSignInMethod,
  linkedElsewhere,
  LinkOffer,
  pendingLinkExpired,
  proofRefused,
} from './auth.error';
import { OutsideAccount } from './auth.types';
import { LinkedAccountDto, SignInMethodsDto } from './dto/linked-account.dto';
import { HANDLE_FORBIDDEN_RUN, HANDLE_MAX, HANDLE_MIN } from './handle-policy';
import { holdAccount } from './hold-account';
import { signInMethodsOf } from './sign-in-methods';

/** Random characters appended, after an underscore, to a minted handle someone already holds. */
const HANDLE_SUFFIX_RANDOM_LENGTH = 5;

/** What somebody showed to say an account is theirs, once a provider has answered for its part. */
export type Evidence = { password: string } | OutsideAccount;

/**
 * What signing in with an outside account comes to: the account it opens, or the step to take when
 * the address leads to an account it does not open by itself.
 */
export type SignInDecision = { account: User } | { offer: LinkOffer };

/** What proving the account of a pending link comes to; without `link`, nothing was written. */
export interface CompletedLink {
  account: User;
  link: LinkedAccount | null;
}

/** An outside account linked on request; `made` is false when it already was. */
export interface AddedLink {
  link: LinkedAccount;
  made: boolean;
}

export const toLinkedAccountDto = ({
  id,
  provider,
  label,
  createdAt,
}: LinkedAccount): LinkedAccountDto => ({ id, provider, label, createdAt });

/** The last way in is not taken away: nothing would open the account again but a mailed reset. */
const canUnlinkFrom = (account: { password: string | null }, links: LinkedAccount[]): boolean =>
  account.password !== null || links.length > 1;

/**
 * Whether the outside account links to this one without anybody asking: its provider vouches for
 * the address they share, and the person never unlinked anything.
 */
const linksByItself = (outside: OutsideAccount, account: User): boolean =>
  outside.vouched &&
  account.linksByAddress &&
  outside.email !== null &&
  normalizeEmail(outside.email) === account.email;

const PENDING_LINK_LIFETIME_MS = 10 * 60 * 1000;
const PENDING_LINK_BYTES = 32;

const keyOf = ({
  provider,
  subject,
}: Pick<
  OutsideAccount,
  'provider' | 'subject'
>): Prisma.LinkedAccountProviderSubjectCompoundUniqueInput => ({
  provider,
  subject,
});

/**
 * Which Naucto account somebody's account at a provider opens. A link answers first, and an address
 * only where there is none: the address of an outside account may change, or become somebody else's.
 */
@Injectable()
export class LinkedAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly userService: UserService,
    private readonly accountMail: AccountMailService,
  ) {}

  private async linkedTo(
    outside: OutsideAccount,
    tx: Prisma.TransactionClient,
  ): Promise<User | null> {
    const where = { provider_subject: keyOf(outside) };
    const link = await tx.linkedAccount.findUnique({ where, select: { userId: true } });
    if (!link) {
      return null;
    }
    const account = await holdAccount({ id: link.userId }, tx);
    if (!account) {
      // Left behind by an account since erased, it would keep this one from ever signing in again.
      await tx.linkedAccount.deleteMany({ where: { ...keyOf(outside), userId: link.userId } });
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
    outside: Pick<OutsideAccount, 'provider' | 'subject' | 'label'>,
    tx: Prisma.TransactionClient,
  ): Promise<LinkedAccount> {
    await tx.pendingLink.deleteMany({ where: keyOf(outside) });
    return tx.linkedAccount.create({
      data: { ...keyOf(outside), label: outside.label, userId },
    });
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
    await tx.pendingLink.deleteMany({ where: { userId: account.id } });
    return tx.user.update({
      where: { id: account.id },
      data: { emailVerifiedAt: new Date(), password: null },
    });
  }

  /** Keeps the outside account until its owner proves that the Naucto one is theirs. */
  private async offer(
    outside: OutsideAccount,
    account: User,
    tx: Prisma.TransactionClient,
  ): Promise<LinkOffer> {
    const token = randomBytes(PENDING_LINK_BYTES).toString('base64url');
    const now = Date.now();
    const pending = {
      tokenHash: hashToken(token),
      userId: account.id,
      label: outside.label,
      expiresAt: new Date(now + PENDING_LINK_LIFETIME_MS),
    };
    // The ones nobody came back to, which still say who signed in.
    await tx.pendingLink.deleteMany({ where: { expiresAt: { lte: new Date(now) } } });
    await tx.pendingLink.upsert({
      where: { provider_subject: keyOf(outside) },
      create: { ...keyOf(outside), ...pending },
      update: pending,
    });
    const linkedAccounts = await tx.linkedAccount.findMany({
      where: { userId: account.id },
      select: { provider: true },
    });

    return {
      provider: outside.provider,
      email: account.email,
      methods: signInMethodsOf({ password: account.password, linkedAccounts }, outside.provider),
      pendingLink: token,
    };
  }

  /**
   * The account the outside one signs in to, linked to it by the time this returns, and created
   * when there is none. An address nobody vouches for opens no account that exists, nor does any
   * address once the person unlinked something: linking is offered, to whoever proves the account
   * is theirs. One whose address is still to be confirmed is returned as it is: it is the
   * caller's to refuse. May lose a race for the link, the address or the handle to another sign-in,
   * which is a unique violation: run again, it finds what the winner wrote.
   */
  async accountFor(outside: OutsideAccount, tx: Prisma.TransactionClient): Promise<SignInDecision> {
    const linked = await this.linkedTo(outside, tx);
    if (linked) {
      return { account: linked };
    }

    // Not every provider checks what it hands over, and this is about to be mailed.
    const email =
      outside.email !== null && isEmail(outside.email) ? normalizeEmail(outside.email) : null;
    if (email === null) {
      throw new UnauthorizedException('This account has no address to sign up with');
    }

    let account = await holdAccount({ email }, tx);
    if (!account) {
      account = await this.userService.createOAuthUser(
        {
          email,
          username: await this.mintHandle(outside.name, tx),
          emailVerifiedAt: outside.vouched ? new Date() : null,
        },
        tx,
      );
    } else if (outside.vouched && account.emailVerifiedAt === null) {
      account = await this.claim(account, tx);
    } else if (!linksByItself(outside, account)) {
      return { offer: await this.offer(outside, account, tx) };
    }
    await this.link(account.id, outside, tx);

    return { account };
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
    if (account.emailVerifiedAt === null || !linksByItself(evidence, account)) {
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
    const account = await holdAccount({ id: userId }, tx);
    if (!account || !(await this.opens(evidence, account, tx))) {
      throw proofRefused();
    }
    return account;
  }

  /**
   * Links the outside account that waited to the account it was offered for, once the evidence
   * shows that account is theirs. The token names both, and is spent with the link. A refusal
   * leaves it as it was, for another try. Nothing is linked to an account whose address is still to
   * be confirmed: as for any sign-in, that comes first.
   */
  async complete(
    token: string,
    evidence: Evidence,
    tx: Prisma.TransactionClient,
  ): Promise<CompletedLink> {
    const live = { tokenHash: hashToken(token), expiresAt: { gt: new Date() } };
    const pending = await tx.pendingLink.findFirst({ where: live });
    if (!pending) {
      throw pendingLinkExpired();
    }

    const account = await this.prove(pending.userId, evidence, tx);
    if (account.emailVerifiedAt === null) {
      return { account, link: null };
    }
    const suspension = currentSuspension(account);
    if (suspension) {
      throw accountSuspended(suspension);
    }

    // Two requests may give the same token at once; only the one that removes the row links.
    const { count } = await tx.pendingLink.deleteMany({ where: live });
    if (count === 0) {
      throw pendingLinkExpired();
    }
    return { account, link: await this.link(account.id, pending, tx) };
  }

  /**
   * Links the outside account to this one, held by the caller, whatever its address. One that opens
   * another account is refused: it would stop opening it. May lose a race for the link, as
   * `accountFor` does.
   */
  async add(
    userId: string,
    outside: OutsideAccount,
    tx: Prisma.TransactionClient,
  ): Promise<AddedLink> {
    const existing = await tx.linkedAccount.findUnique({
      where: { provider_subject: keyOf(outside) },
    });
    if (existing && existing.userId !== userId) {
      throw linkedElsewhere();
    }
    return { link: existing ?? (await this.link(userId, outside, tx)), made: !existing };
  }

  private async linksOf(userId: string, db: Prisma.TransactionClient): Promise<LinkedAccount[]> {
    return db.linkedAccount.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  async listOf(userId: string): Promise<SignInMethodsDto> {
    const [account, links] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { password: true } }),
      this.linksOf(userId, this.prisma),
    ]);
    return {
      hasPassword: account.password !== null,
      canUnlink: canUnlinkFrom(account, links),
      links: links.map(toLinkedAccountDto),
    };
  }

  /**
   * Takes the outside account its way in. The address they may share stops linking anything from
   * then on, or the same account would be let back in at its next sign-in.
   */
  async unlink(userId: string, linkId: string): Promise<void> {
    const { account, link } = await this.prisma.$transaction(async (tx) => {
      // Held, so that of two at once the second counts what the first left.
      const held = await holdAccount({ id: userId }, tx);
      const links = await this.linksOf(userId, tx);
      const found = links.find(({ id }) => id === linkId);
      if (!held || !found) {
        throw new NotFoundException('No such link on your account');
      }
      if (!canUnlinkFrom(held, links)) {
        throw lastSignInMethod();
      }
      await tx.linkedAccount.delete({ where: { id: found.id } });
      await tx.user.update({
        where: { id: held.id },
        data: { linksByAddress: false },
        select: { id: true },
      });
      return { account: held, link: found };
    });

    this.accountMail.sendUnlinked(account, link);
  }
}
