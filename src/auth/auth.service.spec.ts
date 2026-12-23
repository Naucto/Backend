import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHash } from 'crypto';

import { withEnv } from '../../test/env';
import { uuidOf } from '../../test/uuid';
import { PrismaService } from '../prisma/prisma.service';
import { UserService } from '../routes/user/user.service';
import { RecentAuthentication } from './access/recent-authentication';
import { USER } from './access/roles';
import { AccountMailService } from './account-mail.service';
import { AuthService, ProviderCredential } from './auth.service';
import { EmailTokenService } from './email-token.service';
import { holdAccount } from './hold-account';
import { LinkedAccountsService } from './linked-accounts.service';
import { GithubAuthService } from './providers/github-auth.service';
import { GoogleAuthService } from './providers/google-auth.service';
import { MicrosoftAuthService } from './providers/microsoft-auth.service';

jest.mock('bcryptjs', () => ({
  compare: jest.fn(),
}));

const userRow = (overrides: Partial<User> = {}): User => ({
  id: uuidOf(1),
  playerNumber: 1,
  email: 'test@example.com',
  username: 'testuser',
  nickname: null,
  description: null,
  password: 'hashedPass',
  createdAt: new Date(),
  friendCode: null,
  colour: null,
  sessionJoinPolicy: 'ANYONE',
  deletedAt: null,
  suspendedAt: null,
  suspendedUntil: null,
  emailVerifiedAt: new Date(),
  linksByAddress: true,
  emailNotifications: true,
  role: USER,
  ...overrides,
});

type RefreshTokenMock = Record<'create' | 'deleteMany' | 'findUnique' | 'delete', jest.Mock>;

interface TxMock {
  refreshToken: RefreshTokenMock;
  user: { findUnique: jest.Mock; update: jest.Mock };
  emailToken: { deleteMany: jest.Mock };
  linkedAccount: { deleteMany: jest.Mock };
  pendingLink: { deleteMany: jest.Mock };
}

interface PrismaMock {
  /** The client a `$transaction` callback receives, kept apart so a test can tell the two. */
  tx: TxMock;
  $transaction: jest.Mock;
  refreshToken: RefreshTokenMock;
  user: { findUnique: jest.Mock; update: jest.Mock };
}

function makeRefreshTokenMock(overrides: Partial<RefreshTokenMock> = {}): RefreshTokenMock {
  return {
    create: jest.fn().mockResolvedValue({
      id: uuidOf(1),
      token: 'stored',
      userId: uuidOf(1),
      expiresAt: new Date(),
    }),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    findUnique: jest.fn().mockResolvedValue(null),
    delete: jest.fn().mockResolvedValue({ id: uuidOf(1) }),
    ...overrides,
  };
}

function makePrisma(refreshTokenOverrides: Partial<RefreshTokenMock> = {}): PrismaMock {
  const tx: TxMock = {
    refreshToken: makeRefreshTokenMock(),
    user: { findUnique: jest.fn(), update: jest.fn() },
    emailToken: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    linkedAccount: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    pendingLink: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };

  return {
    tx,
    $transaction: jest.fn((work: (client: TxMock) => unknown) => work(tx)),
    refreshToken: makeRefreshTokenMock(refreshTokenOverrides),
    user: { findUnique: jest.fn(), update: jest.fn() },
  };
}

jest.mock('./hold-account', () => ({ holdAccount: jest.fn() }));
/** What the transaction reads of the account once it holds it. */
const held = jest.mocked(holdAccount);

describe('AuthService', () => {
  let authService: AuthService;

  const userService: jest.Mocked<
    Pick<UserService, 'findByEmail' | 'findAll' | 'create' | 'updatePassword'>
  > = {
    findByEmail: jest.fn(),
    findAll: jest.fn(),
    create: jest.fn(),
    updatePassword: jest.fn(),
  };

  const jwtService: jest.Mocked<Pick<JwtService, 'sign' | 'verify'>> = {
    sign: jest.fn().mockReturnValue('token123'),
    verify: jest.fn().mockReturnValue({ sub: uuidOf(1), email: 'test@test.com' }),
  };

  const emailTokens: jest.Mocked<Pick<EmailTokenService, 'consume'>> = {
    consume: jest.fn(),
  };

  const accountMail: jest.Mocked<
    Pick<AccountMailService, 'sendVerification' | 'sendPasswordReset'>
  > = {
    sendVerification: jest.fn(),
    sendPasswordReset: jest.fn(),
  };

  const linkedAccounts: jest.Mocked<Pick<LinkedAccountsService, 'accountFor'>> = {
    accountFor: jest.fn(),
  };

  const recentAuthentication: jest.Mocked<Pick<RecentAuthentication, 'requireOrPassword'>> = {
    requireOrPassword: jest.fn(),
  };

  let prismaService = makePrisma();

  async function buildModule(
    prisma = prismaService,
    providers: { google?: object; github?: object; microsoft?: object } = {},
  ): Promise<AuthService> {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UserService, useValue: userService },
        { provide: JwtService, useValue: jwtService },
        { provide: GoogleAuthService, useValue: providers.google ?? {} },
        { provide: GithubAuthService, useValue: providers.github ?? {} },
        { provide: MicrosoftAuthService, useValue: providers.microsoft ?? {} },
        { provide: PrismaService, useValue: prisma },
        { provide: EmailTokenService, useValue: emailTokens },
        { provide: AccountMailService, useValue: accountMail },
        { provide: LinkedAccountsService, useValue: linkedAccounts },
        { provide: RecentAuthentication, useValue: recentAuthentication },
      ],
    }).compile();
    return module.get<AuthService>(AuthService);
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    prismaService = makePrisma();
    withEnv({ JWT_EXPIRES_IN: '1h', JWT_REFRESH_EXPIRES_IN: '7d' });
    (jwtService.sign as jest.Mock).mockReturnValue('token123');
    (jwtService.verify as jest.Mock).mockReturnValue({
      sub: uuidOf(1),
      email: 'test@test.com',
    });
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);

    authService = await buildModule();
  });

  it('should be defined', () => {
    expect(authService).toBeDefined();
  });

  describe('validateUser', () => {
    it('should throw UnauthorizedException if user not found', async () => {
      userService.findByEmail.mockResolvedValue(undefined);
      await expect(authService.validateUser('test@example.com', 'password')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException if password is invalid', async () => {
      userService.findByEmail.mockResolvedValue(userRow());
      (bcrypt.compare as jest.Mock).mockResolvedValueOnce(false);
      await expect(authService.validateUser('test@example.com', 'wrongpass')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should return user if email and password are valid', async () => {
      const mockUser = userRow();
      userService.findByEmail.mockResolvedValue(mockUser);
      const result = await authService.validateUser('test@example.com', 'password');
      expect(result).toEqual(mockUser);
    });

    it('should throw UnauthorizedException if user has no password', async () => {
      userService.findByEmail.mockResolvedValue(
        userRow({ email: 'google@example.com', username: 'googleuser', password: null }),
      );

      await expect(authService.validateUser('google@example.com', 'password')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('login', () => {
    it('should return access token if credentials are valid', async () => {
      const mockUser = userRow();
      userService.findByEmail.mockResolvedValue(mockUser);
      held.mockResolvedValue(mockUser);

      const result = await authService.login('test@example.com', 'password');
      expect(result).toMatchObject({
        access_token: 'token123',
        refresh_token: 'token123',
      });
      expect(jwtService.sign).toHaveBeenCalledWith(
        { sub: mockUser.id, email: mockUser.email, sid: uuidOf(1) },
        expect.any(Object),
      );
    });

    it("should replace the user's sessions with the new one inside a single transaction", async () => {
      const mockUser = userRow({ id: uuidOf(3) });
      userService.findByEmail.mockResolvedValue(mockUser);
      held.mockResolvedValue(mockUser);

      await authService.login('test@example.com', 'password');

      const { deleteMany, create } = prismaService.tx.refreshToken;
      expect(deleteMany).toHaveBeenCalledWith({ where: { userId: uuidOf(3) } });
      expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({ userId: uuidOf(3) }),
        select: { id: true },
      });
      expect(deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        create.mock.invocationCallOrder[0] ?? 0,
      );
      expect(prismaService.refreshToken.create).not.toHaveBeenCalled();
    });

    it('should refuse an account whose address is not confirmed, once the password is right', async () => {
      userService.findByEmail.mockResolvedValue(userRow({ emailVerifiedAt: null }));
      held.mockResolvedValue(userRow({ emailVerifiedAt: null }));

      await expect(authService.login('test@example.com', 'password')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prismaService.tx.refreshToken.create).not.toHaveBeenCalled();
    });

    it('should answer a wrong password the same way whether or not the address is confirmed', async () => {
      userService.findByEmail.mockResolvedValue(userRow({ emailVerifiedAt: null }));
      (bcrypt.compare as jest.Mock).mockResolvedValueOnce(false);

      await expect(authService.login('test@example.com', 'wrong')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('register', () => {
    /** The body a client actually receives, which is where the field and the code live. */
    const conflictBodyOf = async (email: string, username: string): Promise<unknown> => {
      try {
        await authService.register({ email, username, password: 'pass' });
      } catch (err) {
        return (err as ConflictException).getResponse();
      }

      throw new Error('expected a conflict');
    };

    it('should throw ConflictException if email already exists', async () => {
      userService.findByEmail.mockResolvedValue(userRow({ email: 'exists@example.com' }));
      userService.findAll.mockResolvedValue([]);

      await expect(
        authService.register({
          email: 'exists@example.com',
          username: 'user',
          password: 'pass',
        }),
      ).rejects.toThrow(ConflictException);

      await expect(conflictBodyOf('exists@example.com', 'user')).resolves.toEqual(
        expect.objectContaining({
          statusCode: 409,
          violations: [{ field: 'email', code: 'EMAIL_TAKEN' }],
        }),
      );
    });

    it('should throw ConflictException if username already exists', async () => {
      userService.findByEmail.mockResolvedValue(undefined);
      userService.findAll.mockImplementation(
        async (params?: Prisma.UserFindManyArgs): Promise<User[]> => {
          const where = params?.where || {};
          let usernameFilter: string | undefined;
          if (where.username) {
            if (typeof where.username === 'string') {
              usernameFilter = where.username;
            } else if ('equals' in where.username && typeof where.username.equals === 'string') {
              usernameFilter = where.username.equals;
            }
          }
          if (usernameFilter === 'existsUser') {
            return [
              userRow({ id: uuidOf(2), email: 'user@example.com', username: usernameFilter }),
            ];
          }
          return [];
        },
      );

      await expect(
        authService.register({
          email: 'new@example.com',
          username: 'existsUser',
          password: 'pass',
        }),
      ).rejects.toThrow(ConflictException);

      await expect(conflictBodyOf('free@example.com', 'existsUser')).resolves.toEqual(
        expect.objectContaining({
          statusCode: 409,
          violations: [{ field: 'username', code: 'USERNAME_TAKEN' }],
        }),
      );
    });

    it('should create the user, mail the confirmation link and sign nobody in', async () => {
      userService.findByEmail.mockResolvedValue(undefined);
      userService.findAll.mockResolvedValue([]);
      const created = userRow({ email: 'new@example.com', username: 'newUser' });
      userService.create.mockResolvedValue(created);

      const result = await authService.register({
        email: 'new@example.com',
        username: 'newUser',
        password: 'pass',
      });

      expect(userService.create).toHaveBeenCalled();
      expect(accountMail.sendVerification).toHaveBeenCalledWith(created);
      expect(result).toEqual({ email: 'new@example.com' });
      expect(jwtService.sign).not.toHaveBeenCalled();
    });
  });

  describe('sign-in through a provider', () => {
    const identity = {
      subject: 'subject-1',
      label: 'ada@example.com',
      email: 'ada@example.com',
      vouched: true,
      name: 'Ada',
    };
    const taken = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
    });

    it.each([
      ['google', { code: 'code', codeVerifier: 'verifier' }],
      ['github', 'code'],
      ['microsoft', 'id-token'],
    ] as const)(
      'should sign in to the account the %s one opens, in the transaction that finds it',
      async (provider, credential) => {
        const authenticate = jest.fn().mockResolvedValue(identity);
        linkedAccounts.accountFor.mockResolvedValue({ account: userRow({ id: uuidOf(4) }) });
        const service = await buildModule(prismaService, { [provider]: { authenticate } });

        await expect(
          service.loginWithProvider({ provider, credential } as ProviderCredential),
        ).resolves.toMatchObject({
          access_token: 'token123',
          refresh_token: 'token123',
        });

        expect(authenticate).toHaveBeenCalledWith(credential);
        expect(linkedAccounts.accountFor).toHaveBeenCalledWith(
          { provider, ...identity },
          prismaService.tx,
        );
        expect(prismaService.tx.refreshToken.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ userId: uuidOf(4) }),
          select: { id: true },
        });
      },
    );

    const signInWithGithub = async (): Promise<unknown> => {
      const service = await buildModule(prismaService, {
        github: { authenticate: jest.fn().mockResolvedValue(identity) },
      });
      return service.loginWithProvider({ provider: 'github', credential: 'code' });
    };

    it.each([true, false])(
      'should open no session on an unconfirmed address, and say whether a link was mailed (%p)',
      async (mailed) => {
        const unconfirmed = userRow({ email: 'ada@example.com', emailVerifiedAt: null });
        linkedAccounts.accountFor.mockResolvedValue({ account: unconfirmed });
        accountMail.sendVerification.mockResolvedValue(mailed);

        await expect(signInWithGithub()).rejects.toMatchObject({
          status: 403,
          response: { code: 'EMAIL_NOT_VERIFIED', email: 'ada@example.com', mailed },
        });

        expect(accountMail.sendVerification).toHaveBeenCalledWith(unconfirmed);
        expect(prismaService.tx.refreshToken.create).not.toHaveBeenCalled();
      },
    );

    it('should decide once more when another sign-in took what this one was writing', async () => {
      linkedAccounts.accountFor
        .mockRejectedValueOnce(taken)
        .mockResolvedValueOnce({ account: userRow() });

      await expect(signInWithGithub()).resolves.toBeDefined();
      expect(linkedAccounts.accountFor).toHaveBeenCalledTimes(2);
    });

    it('should not decide again on any other failure', async () => {
      linkedAccounts.accountFor.mockRejectedValueOnce(new Error('database is down'));

      await expect(signInWithGithub()).rejects.toThrow('database is down');
      expect(linkedAccounts.accountFor).toHaveBeenCalledTimes(1);
    });
  });

  describe('refreshToken', () => {
    beforeEach(() => held.mockResolvedValue(userRow({ email: 'user@example.com' })));

    const storedToken = (expiresAt: Date): object => ({
      id: uuidOf(1),
      expiresAt,
      authenticatedAt: null,
      userId: uuidOf(1),
    });

    it('should throw UnauthorizedException if the token fails verification', async () => {
      (jwtService.verify as jest.Mock).mockImplementation(() => {
        throw new Error('jwt expired');
      });

      await expect(authService.refreshToken('stale-token')).rejects.toThrow(UnauthorizedException);
      expect(prismaService.refreshToken.findUnique).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException if refresh token not found', async () => {
      const prisma = makePrisma({ findUnique: jest.fn().mockResolvedValue(null) });
      const svc = await buildModule(prisma);

      await expect(svc.refreshToken('invalid-token')).rejects.toThrow(UnauthorizedException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException if refresh token expired', async () => {
      const expiredDate = new Date(Date.now() - 1000 * 60 * 60);
      const deleteOne = jest.fn().mockResolvedValue({ id: uuidOf(1) });
      const prisma = makePrisma({
        findUnique: jest.fn().mockResolvedValue(storedToken(expiredDate)),
        delete: deleteOne,
      });
      const svc = await buildModule(prisma);

      await expect(svc.refreshToken('expired-token')).rejects.toThrow(UnauthorizedException);
      expect(deleteOne).toHaveBeenCalledWith({ where: { id: uuidOf(1) } });
      expect(prisma.tx.refreshToken.create).not.toHaveBeenCalled();
    });

    it('should consume the presented token and issue its replacement inside one transaction', async () => {
      const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 7);
      (jwtService.sign as jest.Mock).mockReturnValue('new-token');

      const prisma = makePrisma({
        findUnique: jest.fn().mockResolvedValue(storedToken(futureDate)),
      });
      const svc = await buildModule(prisma);

      const result = await svc.refreshToken('valid-token');

      expect(result).toMatchObject({
        access_token: 'new-token',
        refresh_token: 'new-token',
      });
      expect(jwtService.sign).toHaveBeenCalledWith(
        { sub: uuidOf(1), email: 'user@example.com' },
        expect.any(Object),
      );
      expect(prisma.tx.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { id: uuidOf(1), token: createHash('sha256').update('valid-token').digest('hex') },
      });
      expect(prisma.tx.refreshToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ userId: uuidOf(1) }),
        select: { id: true },
      });
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('should issue nothing when the presented token was consumed in the meantime', async () => {
      const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 7);
      const prisma = makePrisma({
        findUnique: jest.fn().mockResolvedValue(storedToken(futureDate)),
      });
      prisma.tx.refreshToken.deleteMany.mockResolvedValue({ count: 0 });
      const svc = await buildModule(prisma);

      await expect(svc.refreshToken('valid-token')).rejects.toThrow(UnauthorizedException);
      expect(prisma.tx.refreshToken.create).not.toHaveBeenCalled();
    });
  });

  describe('revokeAllRefreshTokens', () => {
    it('should delete every refresh token of the user, and of nobody else', async () => {
      await authService.revokeAllRefreshTokens(uuidOf(7));

      expect(held).toHaveBeenCalledWith({ id: uuidOf(7) }, prismaService.tx);
      expect(prismaService.tx.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: uuidOf(7) },
      });
    });
  });

  describe('changePassword', () => {
    it('should refuse when the account is gone', async () => {
      held.mockResolvedValue(null);

      await expect(authService.changePassword(uuidOf(1), 'new-password-1', {})).rejects.toThrow(
        UnauthorizedException,
      );
      expect(userService.updatePassword).not.toHaveBeenCalled();
    });

    it('should change nothing for whoever does not show they are still there', async () => {
      const user = userRow();
      held.mockResolvedValue(user);
      recentAuthentication.requireOrPassword.mockRejectedValue(new UnauthorizedException());
      const credentials = { password: 'not-the-password', sessionId: uuidOf(9) };

      await expect(
        authService.changePassword(uuidOf(1), 'new-password-1', credentials),
      ).rejects.toThrow(UnauthorizedException);

      expect(recentAuthentication.requireOrPassword).toHaveBeenCalledWith(
        user,
        credentials,
        prismaService.tx,
      );
      expect(userService.updatePassword).not.toHaveBeenCalled();
    });

    it('should end every session opened under the old password and hand the caller a new one', async () => {
      held.mockResolvedValue(userRow());
      const authenticatedAt = new Date(Date.now() - 5 * 60_000);
      recentAuthentication.requireOrPassword.mockResolvedValue(authenticatedAt);

      await expect(
        authService.changePassword(uuidOf(1), 'new-password-1', { sessionId: uuidOf(9) }),
      ).resolves.toMatchObject({ access_token: 'token123', refresh_token: 'token123' });

      const { deleteMany, create } = prismaService.tx.refreshToken;
      expect(userService.updatePassword).toHaveBeenCalledWith(
        uuidOf(1),
        'new-password-1',
        prismaService.tx,
      );
      expect(deleteMany).toHaveBeenCalledWith({ where: { userId: uuidOf(1) } });
      // The proof keeps its age: a change made late in it does not make the session younger.
      expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({ userId: uuidOf(1), authenticatedAt }),
        select: { id: true },
      });
      expect(create.mock.calls[0][0].data).not.toHaveProperty('id');
      expect(prismaService.refreshToken.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('verifyEmail', () => {
    it('should confirm the address without signing anyone in', async () => {
      emailTokens.consume.mockResolvedValue(uuidOf(7));
      prismaService.tx.user.update.mockResolvedValue({
        id: uuidOf(7),
        email: 'ada@example.com',
        deletedAt: null,
      });

      await expect(authService.verifyEmail('token')).resolves.toBeUndefined();
      expect(jwtService.sign).not.toHaveBeenCalled();
      expect(prismaService.tx.refreshToken.create).not.toHaveBeenCalled();

      expect(emailTokens.consume).toHaveBeenCalledWith('token', 'VERIFY_EMAIL', prismaService.tx);
      expect(prismaService.tx.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: uuidOf(7) },
          data: { emailVerifiedAt: expect.any(Date) },
        }),
      );
    });

    it('should refuse a token that is unknown, spent or expired', async () => {
      emailTokens.consume.mockResolvedValue(null);

      await expect(authService.verifyEmail('token')).rejects.toThrow(BadRequestException);
      expect(prismaService.tx.user.update).not.toHaveBeenCalled();
    });

    it('should refuse the link of an account deleted since', async () => {
      emailTokens.consume.mockResolvedValue(uuidOf(7));
      prismaService.tx.user.update.mockResolvedValue({
        id: uuidOf(7),
        email: 'x',
        deletedAt: new Date(),
      });

      await expect(authService.verifyEmail('token')).rejects.toThrow(BadRequestException);
      expect(prismaService.tx.refreshToken.create).not.toHaveBeenCalled();
    });
  });

  describe('resendVerification', () => {
    it('should mail a new link to an unconfirmed account', async () => {
      const unconfirmed = userRow({ emailVerifiedAt: null });
      userService.findByEmail.mockResolvedValue(unconfirmed);

      await authService.resendVerification('test@example.com');

      expect(accountMail.sendVerification).toHaveBeenCalledWith(unconfirmed);
    });

    it.each([
      ['an unknown address', undefined],
      ['a confirmed account', userRow()],
      ['a deleted account', userRow({ emailVerifiedAt: null, deletedAt: new Date() })],
    ])('should send nothing, and say nothing, for %s', async (_label, user) => {
      userService.findByEmail.mockResolvedValue(user);

      await expect(authService.resendVerification('test@example.com')).resolves.toBeUndefined();
      expect(accountMail.sendVerification).not.toHaveBeenCalled();
    });
  });

  describe('requestPasswordReset', () => {
    it('should mail a reset link to an existing account', async () => {
      const user = userRow();
      userService.findByEmail.mockResolvedValue(user);

      await authService.requestPasswordReset('test@example.com');

      expect(accountMail.sendPasswordReset).toHaveBeenCalledWith(user);
    });

    it('should send nothing, and say nothing, for an unknown address', async () => {
      userService.findByEmail.mockResolvedValue(undefined);

      await expect(authService.requestPasswordReset('nobody@example.com')).resolves.toBeUndefined();
      expect(accountMail.sendPasswordReset).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword', () => {
    it('should set the password, end every session and sign the caller in', async () => {
      emailTokens.consume.mockResolvedValue(uuidOf(1));
      prismaService.tx.user.findUnique.mockResolvedValue(userRow());

      await expect(authService.resetPassword('token', 'new-password-1')).resolves.toMatchObject({
        access_token: 'token123',
        refresh_token: 'token123',
      });

      expect(emailTokens.consume).toHaveBeenCalledWith('token', 'RESET_PASSWORD', prismaService.tx);
      expect(userService.updatePassword).toHaveBeenCalledWith(
        uuidOf(1),
        'new-password-1',
        prismaService.tx,
      );
      expect(prismaService.tx.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: uuidOf(1) },
      });
      expect(prismaService.tx.user.update).not.toHaveBeenCalled();
      expect(prismaService.tx.linkedAccount.deleteMany).not.toHaveBeenCalled();
    });

    it('should confirm the address of an unconfirmed account, which the link proves', async () => {
      emailTokens.consume.mockResolvedValue(uuidOf(1));
      prismaService.tx.user.findUnique.mockResolvedValue(userRow({ emailVerifiedAt: null }));

      await authService.resetPassword('token', 'new-password-1');

      expect(prismaService.tx.user.update).toHaveBeenCalledWith({
        where: { id: uuidOf(1) },
        data: { emailVerifiedAt: expect.any(Date) },
      });
      expect(prismaService.tx.linkedAccount.deleteMany).toHaveBeenCalledWith({
        where: { userId: uuidOf(1) },
      });
    });

    it('should refuse a token that is unknown, spent or expired', async () => {
      emailTokens.consume.mockResolvedValue(null);

      await expect(authService.resetPassword('token', 'new-password-1')).rejects.toThrow(
        BadRequestException,
      );
      expect(userService.updatePassword).not.toHaveBeenCalled();
    });
  });
});
