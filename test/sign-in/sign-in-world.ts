import { randomUUID } from 'node:crypto';

import { JwtService } from '@nestjs/jwt';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { SignInProvider, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';

import { OutsideIdentity } from '../../src/auth/auth.types';
import { GithubAuthService } from '../../src/auth/providers/github-auth.service';
import { GoogleAuthService } from '../../src/auth/providers/google-auth.service';
import { MicrosoftAuthService } from '../../src/auth/providers/microsoft-auth.service';
import { MailService } from '../../src/mail/mail.service';
import { MailMessage } from '../../src/mail/mail.types';
import { TwinApp, useTwinApp } from '../twins/twin-app';

export const EMAIL = 'ada@example.com';
export const PASSWORD = 'Secret-123';

/** What each provider's sign-in route takes; what it says never matters, the provider is stood in for. */
export const GIVEN: Record<SignInProvider, object> = {
  google: { code: 'code', codeVerifier: 'verifier' },
  github: { code: 'code' },
  microsoft: { token: 'id-token' },
};

const PATHS: Record<SignInProvider, string> = {
  google: '/auth/google/code',
  github: '/auth/github',
  microsoft: '/auth/microsoft',
};

const SERVICES = {
  google: GoogleAuthService,
  github: GithubAuthService,
  microsoft: MicrosoftAuthService,
};

/** The outside account of Ada, whose address its provider vouches for. */
export const identity = (overrides: Partial<OutsideIdentity> = {}): OutsideIdentity => ({
  subject: 'ada-outside',
  label: EMAIL,
  email: EMAIL,
  vouched: true,
  name: 'Ada',
  ...overrides,
});

export interface SignInWorld {
  app: () => TwinApp;
  http: () => ReturnType<typeof request>;
  /** The mails sent since the test began. */
  mails: () => MailMessage[];
  /** Whom a provider answers with the next times it is asked. */
  answer: (provider: SignInProvider, ...people: OutsideIdentity[]) => jest.SpyInstance;
  signIn: (provider: SignInProvider, outside: OutsideIdentity) => request.Test;
  /** Whose session a sign-in opened. */
  signedInAs: (response: request.Response) => Promise<string>;
  /** An open session whose holder last proved who they are so long ago; null when it does not say. */
  sessionOf: (user: User, minutesAgo: number | null) => Promise<string>;
  account: (overrides?: Partial<User>) => Promise<User>;
  link: (user: User, provider: SignInProvider, subject: string) => Promise<void>;
  linksOf: (userId: string) => Promise<{ provider: SignInProvider; subject: string }[]>;
}

/** The whole application on a real database, with the providers and the mail server stood in for. */
export function useSignInWorld(): SignInWorld {
  const app = useTwinApp();
  let sent: MailMessage[] = [];
  let test = 0;

  beforeEach(() => {
    sent = [];
    // Every request comes from the one address, whose tries would add up from one test to the next.
    const prefix = `${String(++test)}:`;
    const { increment } = ThrottlerStorageService.prototype;
    jest.spyOn(ThrottlerStorageService.prototype, 'increment').mockImplementation(function (
      this: ThrottlerStorageService,
      key,
      ...limits
    ) {
      return increment.call(this, prefix + key, ...limits);
    });
    jest
      .spyOn(app().nest.get(MailService, { strict: false }), 'sendInBackground')
      .mockImplementation((message) => void sent.push(message));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app().reset();
  });

  const http = (): ReturnType<typeof request> => request(app().nest.getHttpServer());

  const answer: SignInWorld['answer'] = (provider, ...people) => {
    const authenticate = jest.spyOn(
      app().nest.get<GithubAuthService>(SERVICES[provider], { strict: false }),
      'authenticate',
    );
    people.forEach((person, index) =>
      index === people.length - 1
        ? authenticate.mockResolvedValue(person)
        : authenticate.mockResolvedValueOnce(person),
    );
    return authenticate;
  };

  return {
    app,
    http,
    mails: () => sent,
    answer,
    signIn: (provider, outside) => {
      answer(provider, outside);
      return http().post(PATHS[provider]).send(GIVEN[provider]);
    },
    signedInAs: async (response) => {
      expect(response.status).toBe(201);
      const { body } = await http()
        .get('/users/profile')
        .set('Authorization', `Bearer ${response.body.access_token}`)
        .expect(200);
      return body.id as string;
    },
    sessionOf: async ({ id, email }, minutesAgo) => {
      const session = await app().prisma.refreshToken.create({
        data: {
          userId: id,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 60 * 60_000),
          authenticatedAt: minutesAgo === null ? null : new Date(Date.now() - minutesAgo * 60_000),
        },
      });
      const jwt = app().nest.get(JwtService, { strict: false });
      return `Bearer ${jwt.sign({ sub: id, email, sid: session.id })}`;
    },
    account: async (overrides = {}) =>
      app().prisma.user.create({
        data: {
          email: EMAIL,
          username: 'ada',
          password: await bcrypt.hash(PASSWORD, 4),
          ...overrides,
        },
      }),
    link: async (user, provider, subject) => {
      await app().prisma.linkedAccount.create({
        data: { userId: user.id, provider, subject, label: user.email },
      });
    },
    linksOf: (userId) =>
      app().prisma.linkedAccount.findMany({
        where: { userId },
        select: { provider: true, subject: true },
        orderBy: { createdAt: 'asc' },
      }),
  };
}
