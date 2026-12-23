import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { EmailTokenPurpose, Prisma, SignInProvider, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';

import { conflictViolation } from '../common/validation/violation.exception';
import { isUniqueViolation, PrismaService } from '../prisma/prisma.service';
import { CreateUserDto } from '../routes/user/dto/create-user.dto';
import { UserService } from '../routes/user/user.service';
import { Credentials, RecentAuthentication, recentFor } from './access/recent-authentication';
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
import { UserDto } from './dto/user.dto';
import { EmailTokenService } from './email-token.service';
import { Evidence, LinkedAccountsService } from './linked-accounts.service';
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

  /** `authenticatedAt` is when the holder last proved who they are, not when the pair is made. */
  private async generateTokens(
    user: { id: string; email: string },
    authenticatedAt: Date | null,
    db: Prisma.TransactionClient,
  ): Promise<AuthResponseDto> {
    const payload: JwtPayload = { sub: user.id, email: user.email };
    const lifetimes = authLifetimes();
    // A token counts in whole seconds, and what is said of it has to agree with what it carries.
    const auth_time = authenticatedAt && Math.floor(authenticatedAt.getTime() / 1000);

    const access_token = this.jwtService.sign(
      { ...payload, ...(auth_time === null ? {} : { auth_time }) } satisfies JwtPayload,
      { expiresIn: lifetimes.accessToken },
    );

    // The id keeps two tokens signed for one user within the same second from being identical,
    // which the unique stored form could not hold.
    const refresh_token = this.jwtService.sign(payload, {
      expiresIn: lifetimes.refreshToken,
      jwtid: uuidv4(),
    });

    await db.refreshToken.create({
      data: {
        token: storedFormOf(refresh_token),
        userId: user.id,
        expiresAt: new Date(Date.now() + timespanToMs(lifetimes.refreshToken)),
        authenticatedAt,
      },
    });

    return {
      access_token,
      refresh_token,
      recent_for: recentFor(auth_time === null ? null : new Date(auth_time * 1000)),
    };
  }

  private replaceSessions(user: { id: string; email: string }): Promise<AuthResponseDto> {
    return this.prisma.$transaction(async (tx) => {
      await tx.refreshToken.deleteMany({ where: { userId: user.id } });

      return this.generateTokens(user, new Date(), tx);
    });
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
    const user = await this.checkPassword(email, password);
    // Only once the password is right, so the answer tells nobody else whether the address is
    // confirmed.
    if (user.emailVerifiedAt === null) {
      throw emailNotVerified();
    }

    return this.replaceSessions(user);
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
          : { session: await this.generateTokens(account, new Date(), tx) };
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
          session: completed.link && (await this.generateTokens(completed.account, new Date(), tx)),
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
   * A new session for whoever proves the account they are signed in to is theirs. The others stay
   * open, the one it was asked from included: nothing in the request names it.
   */
  async reauthenticate(userId: string, proof: Proof): Promise<AuthResponseDto> {
    const evidence = await this.evidenceOf(proof);
    return onceMoreIfTaken(() =>
      this.prisma.$transaction(async (tx) =>
        this.generateTokens(await this.linkedAccounts.prove(userId, evidence, tx), new Date(), tx),
      ),
    );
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
        user: { select: { id: true, email: true } },
      },
    });

    if (!storedToken) {
      throw new UnauthorizedException('Refresh token not recognized');
    }

    if (storedToken.expiresAt.getTime() < Date.now()) {
      await this.prisma.refreshToken.delete({ where: { id: storedToken.id } });
      throw new UnauthorizedException('Refresh token expired');
    }

    return this.prisma.$transaction(async (tx) => {
      // Two requests may present the same token at once; only the one that removes the row
      // may be issued its replacement.
      const { count } = await tx.refreshToken.deleteMany({
        where: { id: storedToken.id },
      });
      if (count === 0) {
        throw new UnauthorizedException('Refresh token not recognized');
      }

      return this.generateTokens(storedToken.user, storedToken.authenticatedAt, tx);
    });
  }

  /** Ends every session of the user: each tab or device holding a refresh token is signed out. */
  async revokeAllRefreshTokens(userId: string): Promise<void> {
    await this.prisma.refreshToken.deleteMany({ where: { userId } });
  }

  /**
   * Sessions opened under the previous password end with it; the pair returned is the caller's
   * way to stay signed in.
   */
  async changePassword(
    userId: string,
    newPassword: string,
    credentials: Credentials,
  ): Promise<AuthResponseDto> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const authenticatedAt = await this.recentAuthentication.requireOrPassword(user, credentials);

    return this.prisma.$transaction(async (tx) => {
      await this.userService.updatePassword(userId, newPassword, tx);
      await tx.refreshToken.deleteMany({ where: { userId: user.id } });

      return this.generateTokens(user, authenticatedAt, tx);
    });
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
    return this.prisma.$transaction(async (tx) => {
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

      return this.generateTokens(user, new Date(), tx);
    });
  }
}
