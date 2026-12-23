import { SignInProvider, User } from '@prisma/client';
import { Client } from 'pg';
import request from 'supertest';

import { describeWithDatabase } from '../twins/twin-app';
import { EMAIL, GIVEN, identity, PASSWORD, useSignInWorld } from './sign-in-world';

const NEW_PASSWORD = 'Another-456';

/** What a request does to an account, as another connection does it between a BEGIN and a COMMIT. */
const ERASURE = [
  `UPDATE "User" SET email = 'deleted@naucto.invalid', username = 'deleted', "deletedAt" = now() WHERE id = $1`,
  `DELETE FROM "LinkedAccount" WHERE "userId" = $1`,
];
const RESET = [
  `UPDATE "User" SET password = 'reset', "emailVerifiedAt" = now() WHERE id = $1`,
  `DELETE FROM "LinkedAccount" WHERE "userId" = $1`,
  `DELETE FROM "RefreshToken" WHERE "userId" = $1`,
];

// Everything here happens in an order two requests rarely fall into, and which lets somebody in
// when they do.
describeWithDatabase('an account that changes while somebody signs in to it', () => {
  const { app, http, answer, signIn, signedInAs, sessionOf, account, link, linksOf, mails } =
    useSignInWorld();

  /** What a request answers when the statements were run before it, and commit once it waits for them. */
  const askedDuring = async (
    statements: string[],
    user: User,
    ask: () => request.Test,
  ): Promise<request.Response> => {
    const other = new Client({ connectionString: app().databaseUrl });
    const watcher = new Client({ connectionString: app().databaseUrl });
    await Promise.all([other.connect(), watcher.connect()]);
    try {
      await other.query('BEGIN');
      for (const statement of statements) {
        await other.query(statement, [user.id]);
      }
      let answered = false;
      const response = ask().then((received) => {
        answered = true;
        return received;
      });
      const isWaiting = async (): Promise<boolean> => {
        const { rows } = await watcher.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        return rows.length > 0;
      };
      while (!answered && !(await isWaiting())) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await other.query('COMMIT');
      return await response;
    } finally {
      await Promise.all([other.end(), watcher.end()]);
    }
  };

  const through = (provider: SignInProvider) => (): request.Test =>
    http().post('/auth/google/code').send(GIVEN[provider]);

  it.each([
    ['found by its address', false],
    ['found by its link', true],
  ])('starts over when the account is erased (%s)', async (_case, linked) => {
    const user = await account();
    if (linked) {
      await link(user, 'google', 'ada-outside');
    }
    answer('google', identity());

    const response = await askedDuring(ERASURE, user, through('google'));

    await expect(signedInAs(response)).resolves.not.toBe(user.id);
    await expect(linksOf(user.id)).resolves.toEqual([]);
  });

  it('opens nothing to a link the owner of the address was throwing out', async () => {
    const user = await account({ emailVerifiedAt: null });
    await link(user, 'google', 'ada-outside');
    answer('google', identity({ vouched: false }));

    const response = await askedDuring(RESET, user, through('google'));

    expect(response.status).toBe(409);
    await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
  });

  it('opens nothing to the password a reset was replacing', async () => {
    const user = await account();

    const response = await askedDuring(RESET, user, () =>
      http().post('/auth/login').send({ email: EMAIL, password: PASSWORD }),
    );

    expect(response.status).toBe(401);
    await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
  });

  // The proof is the Google account, which stays right whatever becomes of the password.
  it.each([
    [
      'the offer goes with a reset',
      [
        `UPDATE "User" SET password = 'reset' WHERE id = $1`,
        `DELETE FROM "PendingLink" WHERE "userId" = $1`,
      ],
      410,
      'PENDING_LINK_EXPIRED',
    ],
    [
      'the account is suspended',
      [`UPDATE "User" SET "suspendedAt" = now() WHERE id = $1`],
      403,
      'ACCOUNT_SUSPENDED',
    ],
    [
      'the account given as a proof is unlinked',
      [
        `SELECT 1 FROM "User" WHERE id = $1 FOR UPDATE`,
        `DELETE FROM "LinkedAccount" WHERE "userId" = $1`,
      ],
      403,
      'PROOF_REFUSED',
    ],
  ])('links nothing when %s', async (_case, statements, status, code) => {
    const user = await account();
    await link(user, 'google', 'ada-outside');
    const { body } = await signIn(
      'microsoft',
      identity({ subject: 'waiting', vouched: false }),
    ).expect(409);
    answer('google', identity({ vouched: false }));

    const response = await askedDuring(statements, user, () =>
      http()
        .post('/auth/pending-link')
        .send({ pendingLink: body.pendingLink, proof: { google: GIVEN.google } }),
    );

    expect(response.status).toBe(status);
    expect(response.body).toMatchObject({ code });
    await expect(app().prisma.linkedAccount.count({ where: { subject: 'waiting' } })).resolves.toBe(
      0,
    );
    await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
    expect(mails()).toEqual([]);
  });

  describe('while one of its outside accounts is unlinked', () => {
    const UNLINKING = [
      `UPDATE "User" SET "linksByAddress" = false WHERE id = $1`,
      `DELETE FROM "LinkedAccount" WHERE "userId" = $1 AND subject = 'ada-outside'`,
    ];

    it('does not link it again by the address they share', async () => {
      const user = await account();
      await link(user, 'google', 'ada-outside');
      answer('google', identity());

      const response = await askedDuring(UNLINKING, user, through('google'));

      expect(response.status).toBe(409);
      await expect(linksOf(user.id)).resolves.toEqual([]);
    });

    it('keeps the other, the last way in', async () => {
      const user = await account({ password: null });
      await link(user, 'google', 'ada-outside');
      await link(user, 'github', 'the-other');
      const other = await app().prisma.linkedAccount.findFirstOrThrow({
        where: { subject: 'the-other' },
      });
      const session = await sessionOf(user, 1);

      const response = await askedDuring(UNLINKING, user, () =>
        http().delete(`/auth/links/${other.id}`).set('Authorization', session),
      );

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: 'LAST_SIGN_IN_METHOD' });
      await expect(linksOf(user.id)).resolves.toHaveLength(1);
    });
  });

  describe('in a session already open', () => {
    const open = async (): Promise<{ bearer: string; cookie: string }> => {
      const response = await http()
        .post('/auth/login')
        .send({ email: EMAIL, password: PASSWORD })
        .expect(201);
      return {
        bearer: `Bearer ${response.body.access_token}`,
        cookie: String(response.headers['set-cookie']?.[0]).split(';')[0]!,
      };
    };

    it('does not renew it past a reset', async () => {
      const user = await account();
      const { cookie } = await open();

      const response = await askedDuring(RESET, user, () =>
        http().post('/auth/refresh').set('Cookie', cookie),
      );

      expect(response.status).toBe(401);
      await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
    });

    it('does not let the password a reset was replacing choose the next one', async () => {
      const user = await account();
      const { bearer } = await open();

      const response = await askedDuring(RESET, user, () =>
        http()
          .patch('/auth/password')
          .set('Authorization', bearer)
          .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      );

      expect(response.status).toBe(401);
      await expect(
        app().prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
      ).resolves.toMatchObject({ password: 'reset' });
    });

    it('does not let it change the password without the current one, on its way out', async () => {
      const user = await account();
      const { bearer } = await open();

      const response = await askedDuring(RESET, user, () =>
        http()
          .patch('/auth/password')
          .set('Authorization', bearer)
          .send({ newPassword: NEW_PASSWORD }),
      );

      expect(response.status).toBe(403);
      await expect(
        app().prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
      ).resolves.toMatchObject({ password: 'reset' });
    });

    it('ends the one a renewal was opening when the person signs out', async () => {
      const user = await account();
      const { bearer } = await open();

      await askedDuring(
        [
          `SELECT 1 FROM "User" WHERE id = $1 FOR UPDATE`,
          `INSERT INTO "RefreshToken" ("userId", token, "expiresAt") VALUES ($1, 'renewed', now() + interval '7 days')`,
        ],
        user,
        () => http().post('/auth/logout').set('Authorization', bearer),
      );

      await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
    });
  });
});
