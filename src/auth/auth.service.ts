import { Injectable, UnauthorizedException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { EmailTokenPurpose, Prisma, SignInProvider, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';

import { SESSIONS_ENDED, SessionsEndedEvent } from '../common/domain-events';
import { conflictViolation } from '../common/validation/violation.exception';
import { isUniqueViolation, PrismaService } from '../prisma/prisma.service';
import { CreateUserDto } from '../routes/user/dto/create-user.dto';
import { UserService } from '../routes/user/user.service';
import { Credentials, RecentAuthentication, recentFor } from './access/recent-authentication';
import { accountSuspended, currentSuspension } from './access/suspension';
import { AccountMailService } from './account-mail.service';
import {
  accountLinkRequired,
  emailNotVerified,
  invalidEmailToken,
  LinkOffer,
  proofRefused,
  unconfirmedSignIn,
} from './auth.error';
import { JwtPayload, OutsideAccount } from './auth.types';
import { authLifetimes, timespanToMs } from './auth.utils';
import { AuthResponseDto } from './dto/auth-response.dto';
import { RegisterResponseDto } from './dto/email-flows.dto';
import { LinkedAccountDto } from './dto/linked-account.dto';
import { UserDto } from './dto/user.dto';
import { EmailTokenService } from './email-token.service';
import { holdAccount } from './hold-account';
import { Evidence, LinkedAccountsService, toLinkedAccountDto } from './linked-accounts.service';
import { GithubAuthService } from './providers/github-auth.service';
import { GoogleAuthService, GoogleCredential } from './providers/google-auth.service';
import { MicrosoftAuthService } from './providers/microsoft-auth.service';
import { OAuthProviderService } from './providers/oauth-provider.base';

/** What each sign-in provider takes from the browser, by the name the routes dispatch on. */
interface OAuthCredentials {
  google: GoogleCredential;
  github: string;
  microsoft: string;
}

/** What one provider takes, with which one it is. */
export type ProviderCredential<P extends SignInProvider = SignInProvider> = {
  [K in P]: { provider: K; credential: OAuthCredentials[K] };
}[P];

/** What somebody hands over to show that an account is theirs. */
export type Proof = { password: string } | ProviderCredential;

/** A session as a token pair is made for it: a new one, unless a renewal gives the id it keeps. */
interface SessionToOpen {
  id?: string | undefined;
  /** When its holder last proved who they are, which is not when the pair is made. */
  authenticatedAt: Date | null;
}

/** What came of a sign-in through a provider, once written. */
type ProviderSignIn = { session: AuthResponseDto } | { unconfirmed: User } | { offer: LinkOffer };

/**
 * The form a refresh token is stored and looked up in. A plain digest: the token is already
 * high-entropy, and bcrypt reads only the first 72 bytes of its input, which every token of one
 * user shares.
 */
function storedFormOf(refreshToken: string): string {
  return createHash('sha256').update(refreshToken).digest('hex');
}

/**
 * Runs a transaction once more when another took what it was writing: it then finds what the winner
 * wrote. What a provider gave is spent by then, so the person cannot simply try again.
 */
async function onceMoreIfTaken<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isUniqueViolation(error)) {
      return run();
    }
    throw error;
  }
}

@Injectable()
export class AuthService {
  private readonly oauthProviders: {
    [P in SignInProvider]: OAuthProviderService<OAuthCredentials[P]>;
  };

  constructor(
    private readonly userService: UserService,
    private readonly jwtService: JwtService,
    googleAuthService: GoogleAuthService,
    githubAuthService: GithubAuthService,
    microsoftAuthService: MicrosoftAuthService,
    private readonly prisma: PrismaService,
    private readonly emailTokens: EmailTokenService,
    private readonly accountMail: AccountMailService,
    private readonly linkedAccounts: LinkedAccountsService,
    private readonly recentAuthentication: RecentAuthentication,
    private readonly eventEmitter: EventEmitter2,
  ) {
    this.oauthProviders = {
      google: googleAuthService,
      github: githubAuthService,
      microsoft: microsoftAuthService,
    };
  }

  getRefreshTokenMaxAgeMs(): number {
    return timespanToMs(authLifetimes().refreshToken);
  }

  /**
   * Called with the account held (`holdAccount`), or just written: a reset, a sign-out or a deletion
   * ends the sessions it finds, and one being opened beside it would outlive it.
   */
  private async generateTokens(
    user: { id: string; email: string },
    session: SessionToOpen,
    db: Prisma.TransactionClient,
  ): Promise<AuthResponseDto> {
    const payload: JwtPayload = { sub: user.id, email: user.email };
    const lifetimes = authLifetimes();

    // The id keeps two tokens signed for one user within the same second from being identical,
    // which the unique stored form could not hold.
    const refresh_token = this.jwtService.sign(payload, {
      expiresIn: lifetimes.refreshToken,
      jwtid: uuidv4(),
    });

    const { id: sid } = await db.refreshToken.create({
      data: {
        ...(session.id === undefined ? {} : { id: session.id }),
        token: storedFormOf(refresh_token),
        userId: user.id,
        expiresAt: new Date(Date.now() + timespanToMs(lifetimes.refreshToken)),
        authenticatedAt: session.authenticatedAt,
      },
      select: { id: true },
    });

    const access_token = this.jwtService.sign({ ...payload, sid } satisfies JwtPayload, {
      expiresIn: lifetimes.accessToken,
    });

    return { access_token, refresh_token, recent_for: recentFor(session.authenticatedAt) };
  }

  async validateUser(email: string, password: string): Promise<UserDto> {
    return this.checkPassword(email, password);
  }

  private async checkPassword(email: string, password: string): Promise<User> {
    const user = await this.userService.findByEmail(email);
    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }
    if (!user.password) {
      throw new UnauthorizedException('This account cannot authenticate with a password.');
    }

    const passwordValid = await bcrypt.compare(password, user.password);
    if (!passwordValid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    return user;
  }

  async login(email: string, password: string): Promise<AuthResponseDto> {
    const checked = await this.checkPassword(email, password);

    return this.prisma.$transaction(async (tx) => {
      const user = await holdAccount({ id: checked.id }, tx);
      // The password may have been changed since it was checked, by the owner whose old one leaked.
      if (!user || user.password !== checked.password) {
        throw new UnauthorizedException('Invalid email or password');
      }
      // Only once the password is right, so the answer tells nobody else whether the address is
      // confirmed.
      if (user.emailVerifiedAt === null) {
        throw emailNotVerified();
      }

      return this.generateTokens(user, { authenticatedAt: new Date() }, tx);
    });
  }

  /** Creates the account unconfirmed and mails the link that confirms it; nobody is signed in. */
  async register(createUserDto: CreateUserDto): Promise<RegisterResponseDto> {
    const [existingByEmail, existingByUsername] = await Promise.all([
      this.userService.findByEmail(createUserDto.email),
      this.userService.findAll({ where: { username: createUserDto.username } }),
    ]);

    if (existingByEmail) {
      throw conflictViolation('Email already in use', 'email', 'EMAIL_TAKEN');
    }

    if (existingByUsername.length > 0) {
      throw conflictViolation('Username already in use', 'username', 'USERNAME_TAKEN');
    }

    const newUser = await this.userService.create(createUserDto);
    await this.accountMail.sendVerification(newUser);

    return { email: newUser.email };
  }

  /** Whose outside account it is, as the provider answers. */
  private async identify<P extends SignInProvider>({
    provider,
    credential,
  }: ProviderCredential<P>): Promise<OutsideAccount> {
    return { provider, ...(await this.oauthProviders[provider].authenticate(credential)) };
  }

  private async refuseUnconfirmed(account: User): Promise<never> {
    throw unconfirmedSignIn(account.email, await this.accountMail.sendVerification(account));
  }

  /**
   * Signs in to the account the outside one opens, creating it on a first sign-in. Nobody is signed
   * in to an account whose address is still to be confirmed: they are mailed the link that does it.
   */
  async loginWithProvider(given: ProviderCredential): Promise<AuthResponseDto> {
    const outside = await this.identify(given);
    const outcome = await onceMoreIfTaken(() =>
      this.prisma.$transaction(async (tx): Promise<ProviderSignIn> => {
        const decision = await this.linkedAccounts.accountFor(outside, tx);
        if ('offer' in decision) {
          return decision;
        }
        const { account } = decision;
        return account.emailVerifiedAt === null
          ? { unconfirmed: account }
          : { session: await this.generateTokens(account, { authenticatedAt: new Date() }, tx) };
      }),
    );
    if ('session' in outcome) {
      return outcome.session;
    }

    if ('offer' in outcome) {
      throw accountLinkRequired(outcome.offer);
    }
    return this.refuseUnconfirmed(outcome.unconfirmed);
  }

  /**
   * The proof with the provider's part of it answered. A provider that refuses what it is given
   * refuses the proof: the caller stays signed in, which a 401 would deny.
   */
  private async evidenceOf(proof: ProviderCredential): Promise<OutsideAccount>;
  private async evidenceOf(proof: Proof): Promise<Evidence>;
  private async evidenceOf(proof: Proof): Promise<Evidence> {
    if ('password' in proof) {
      return proof;
    }
    try {
      return await this.identify(proof);
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw proofRefused(error);
      }
      throw error;
    }
  }

  /** Links the outside account that waits under this token, and signs in, for whoever proves the Naucto one. */
  async completePendingLink(token: string, proof: Proof): Promise<AuthResponseDto> {
    const evidence = await this.evidenceOf(proof);
    const { account, link, session } = await onceMoreIfTaken(() =>
      this.prisma.$transaction(async (tx) => {
        const completed = await this.linkedAccounts.complete(token, evidence, tx);
        return {
          ...completed,
          session:
            completed.link &&
            (await this.generateTokens(completed.account, { authenticatedAt: new Date() }, tx)),
        };
      }),
    );
    if (!link || !session) {
      return this.refuseUnconfirmed(account);
    }

    this.accountMail.sendLinked(account, link);
    return session;
  }

  /**
   * Ends the session a request came from, or refuses the request when that session ended while it
   * was on its way: a device signed out meanwhile stays out, and one whose session another tab
   * replaced is answered as one to renew.
   */
  private async endOwn(
    userId: string,
    sessionId: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const { count } = await tx.refreshToken.deleteMany({ where: { id: sessionId, userId } });
    if (count === 0) {
      throw new UnauthorizedException('This session has ended');
    }
  }

  /**
   * A new session for whoever proves the account they are signed in to is theirs, in place of the
   * one they ask from: left open, it would outlive this device signing out. Never the same one
   * again, whose earlier access tokens would come to pass for proven with it.
   */
  async reauthenticate(
    userId: string,
    sessionId: string | undefined,
    proof: Proof,
  ): Promise<AuthResponseDto> {
    const evidence = await this.evidenceOf(proof);
    const session = await onceMoreIfTaken(() =>
      this.prisma.$transaction(async (tx) => {
        const account = await this.linkedAccounts.prove(userId, evidence, tx);
        if (sessionId !== undefined) {
          await this.endOwn(userId, sessionId, tx);
        }
        return this.generateTokens(account, { authenticatedAt: new Date() }, tx);
      }),
    );
    this.eventEmitter.emit(SESSIONS_ENDED, new SessionsEndedEvent(userId));
    return session;
  }

  /** Links the outside account to this one, or answers the link when it already was. */
  async linkAccount(
    userId: string,
    sessionId: string | undefined,
    given: ProviderCredential,
  ): Promise<LinkedAccountDto> {
    const outside = await this.evidenceOf(given);
    const { account, link, made } = await onceMoreIfTaken(() =>
      this.prisma.$transaction(async (tx) => {
        const held = await holdAccount({ id: userId }, tx);
        if (!held) {
          throw new UnauthorizedException('Account not found');
        }
        // Both looked at again now that the provider answered: staff may have suspended the account,
        // and a link made in a session the owner has just ended would be the way back in of whoever
        // they threw out.
        const suspension = currentSuspension(held);
        if (suspension) {
          throw accountSuspended(suspension);
        }
        await this.recentAuthentication.require(userId, sessionId, tx);
        return { account: held, ...(await this.linkedAccounts.add(userId, outside, tx)) };
      }),
    );
    if (made) {
      this.accountMail.sendLinked(account, link);
    }
    return toLinkedAccountDto(link);
  }

  async refreshToken(oldToken: string): Promise<AuthResponseDto> {
    try {
      this.jwtService.verify(oldToken);
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const storedToken = await this.prisma.refreshToken.findUnique({
      where: { token: storedFormOf(oldToken) },
      select: {
        id: true,
        expiresAt: true,
        authenticatedAt: true,
        userId: true,
      },
    });

    if (!storedToken) {
      throw new UnauthorizedException('Refresh token not recognized');
    }

    if (storedToken.expiresAt.getTime() < Date.now()) {
      // A renewal may have given the row another token since it was read.
      await this.prisma.refreshToken.deleteMany({
        where: { id: storedToken.id, token: storedFormOf(oldToken) },
      });
      throw new UnauthorizedException('Refresh token expired');
    }

    return this.prisma.$transaction(async (tx) => {
      const user = await holdAccount({ id: storedToken.userId }, tx);
      // Two requests may present the same token at once; only the one that removes the row
      // may be issued its replacement.
      const { count } = await tx.refreshToken.deleteMany({
        // The token as well: a renewal keeps the id, and would leave this one usable again.
        where: { id: storedToken.id, token: storedFormOf(oldToken) },
      });
      if (!user || count === 0) {
        throw new UnauthorizedException('Refresh token not recognized');
      }

      return this.generateTokens(user, storedToken, tx);
    });
  }

  /**
   * Ends the session it is asked from. A token that names none cannot say which that is, so it ends
   * them all: whoever signs out has to be out.
   */
  async signOut(userId: string, sessionId: string | undefined): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await holdAccount({ id: userId }, tx);
      if (sessionId === undefined) {
        await tx.refreshToken.deleteMany({ where: { userId } });
      } else {
        await this.endOwn(userId, sessionId, tx);
      }
    });
    this.eventEmitter.emit(SESSIONS_ENDED, new SessionsEndedEvent(userId));
  }

  /**
   * Sessions of devices put aside, which never come back to renew or sign out. They open nothing by
   * then. One that a sign-out or a reset is taking away is left to it: waiting for it here, on
   * several accounts at once, could have the two wait for each other.
   */
  async deleteExpiredSessions(now: Date): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM "RefreshToken" WHERE "id" IN (
        SELECT "id" FROM "RefreshToken" WHERE "expiresAt" < ${now} FOR UPDATE SKIP LOCKED
      )`;
  }

  /**
   * Ends every session but the one it is asked from, which has to be open still: of two devices that
   * sign each other out at once, one stays. A token that names no session is answered as one to
   * renew, and names it once renewed.
   */
  async signOutOthers(userId: string, sessionId: string | undefined): Promise<void> {
    if (sessionId === undefined) {
      throw new UnauthorizedException('This token does not say which session is yours: renew it');
    }
    await this.prisma.$transaction(async (tx) => {
      await holdAccount({ id: userId }, tx);
      const own = await tx.refreshToken.count({ where: { id: sessionId, userId } });
      if (own === 0) {
        throw new UnauthorizedException('This session has ended');
      }
      await tx.refreshToken.deleteMany({ where: { userId, id: { not: sessionId } } });
    });
    this.eventEmitter.emit(SESSIONS_ENDED, new SessionsEndedEvent(userId));
  }

  /**
   * Sessions opened under the previous password end with it, the caller's own included; the pair
   * returned opens the one they go on in.
   */
  async changePassword(
    userId: string,
    newPassword: string,
    credentials: Credentials,
  ): Promise<AuthResponseDto> {
    const session = await this.prisma.$transaction(async (tx) => {
      const user = await holdAccount({ id: userId }, tx);
      if (!user) {
        throw new UnauthorizedException('User not found');
      }

      const authenticatedAt = await this.recentAuthentication.requireOrPassword(
        user,
        credentials,
        tx,
      );

      await this.userService.updatePassword(userId, newPassword, tx);
      await tx.refreshToken.deleteMany({ where: { userId: user.id } });

      // A new session, never the one it was asked from: an access token already issued for that one
      // would come to pass for proven with it.
      return this.generateTokens(user, { authenticatedAt }, tx);
    });
    this.eventEmitter.emit(SESSIONS_ENDED, new SessionsEndedEvent(userId));
    return session;
  }

  /**
   * Confirms the address the token was mailed to. It signs nobody in: the link can be opened by
   * whoever it was sent to, so a session here would hand the reader the sender's account.
   */
  async verifyEmail(token: string): Promise<void> {
    return this.prisma.$transaction(async (tx) => {
      const userId = await this.emailTokens.consume(token, EmailTokenPurpose.VERIFY_EMAIL, tx);
      if (userId === null) {
        throw invalidEmailToken();
      }

      const user = await tx.user.update({
        where: { id: userId },
        data: { emailVerifiedAt: new Date() },
        select: { id: true, email: true, deletedAt: true },
      });
      if (user.deletedAt) {
        throw invalidEmailToken();
      }
    });
  }

  /**
   * Mails a new confirmation link to an unconfirmed account. Answers the same whether or not the
   * address has one, so the route cannot be used to find out who is registered.
   */
  async resendVerification(email: string): Promise<void> {
    const user = await this.userService.findByEmail(email);
    if (!user || user.deletedAt || user.emailVerifiedAt !== null) {
      return;
    }

    await this.accountMail.sendVerification(user);
  }

  /** Mails a password reset link; answers the same whether or not the address has an account. */
  async requestPasswordReset(email: string): Promise<void> {
    const user = await this.userService.findByEmail(email);
    if (!user || user.deletedAt) {
      return;
    }

    await this.accountMail.sendPasswordReset(user);
  }

  /**
   * Sets the password the token allows, ending every session opened under the old one. Following
   * the link also proves the address, so an unconfirmed account comes out confirmed, without the
   * outside accounts linked to it: whoever signed up with somebody else's address linked theirs.
   */
  async resetPassword(token: string, newPassword: string): Promise<AuthResponseDto> {
    const { userId, session } = await this.prisma.$transaction(async (tx) => {
      const userId = await this.emailTokens.consume(token, EmailTokenPurpose.RESET_PASSWORD, tx);
      if (userId === null) {
        throw invalidEmailToken();
      }

      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, deletedAt: true, emailVerifiedAt: true },
      });
      if (!user || user.deletedAt) {
        throw invalidEmailToken();
      }

      await this.userService.updatePassword(user.id, newPassword, tx);
      if (user.emailVerifiedAt === null) {
        await tx.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
        await tx.emailToken.deleteMany({
          where: { userId: user.id, purpose: EmailTokenPurpose.VERIFY_EMAIL },
        });
        await tx.linkedAccount.deleteMany({ where: { userId: user.id } });
      }
      // An outside account that waited for the old password is not let in by the new one.
      await tx.pendingLink.deleteMany({ where: { userId: user.id } });
      await tx.refreshToken.deleteMany({ where: { userId: user.id } });

      return {
        userId,
        session: await this.generateTokens(user, { authenticatedAt: new Date() }, tx),
      };
    });
    this.eventEmitter.emit(SESSIONS_ENDED, new SessionsEndedEvent(userId));
    return session;
  }
}
