import { SignInProvider, User } from '@prisma/client';
import { Client } from 'pg';
import request from 'supertest';

import { AuthService } from '../../src/auth/auth.service';
import { EmailTokenService } from '../../src/auth/email-token.service';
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

  /**
   * What a request answers when the statements were run before it, and commit once it waits for them.
   * `meanwhile` runs while it waits: a request that took those rows first would be waited for in turn.
   */
  const askedDuring = async (
    statements: string[],
    user: User,
    ask: () => request.Test,
    meanwhile: string[] = [],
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
      for (const statement of meanwhile) {
        await other.query(statement, [user.id]);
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

  describe('takes its rows in one order', () => {
    const HOLD = [`SELECT 1 FROM "User" WHERE id = $1 FOR UPDATE`];
    const erase = async (): Promise<() => request.Test> => {
      const response = await http().post('/auth/login').send({ email: EMAIL, password: PASSWORD });
      return () =>
        http()
          .delete('/users/me')
          .set('Authorization', `Bearer ${response.body.access_token}`)
          .send({ confirmation: 'DELETE', password: PASSWORD });
    };

    it('so an erasure waits for a sign-in, and never the sign-in for it', async () => {
      const user = await account();

      const response = await askedDuring(HOLD, user, await erase(), [
        `DELETE FROM "RefreshToken" WHERE "userId" = $1`,
        `DELETE FROM "EmailToken" WHERE "userId" = $1`,
        `DELETE FROM "LinkedAccount" WHERE "userId" = $1`,
        `DELETE FROM "PendingLink" WHERE "userId" = $1`,
      ]);

      expect(response.status).toBe(204);
    });

    it('so a mailed link waits for an erasure, and never the erasure for it', async () => {
      const user = await account({ emailVerifiedAt: null });
      const token = await app()
        .nest.get(EmailTokenService, { strict: false })
        .issue(user.id, 'VERIFY_EMAIL');

      const response = await askedDuring(
        HOLD,
        user,
        () => http().post('/auth/verify-email').send({ token }),
        [`DELETE FROM "EmailToken" WHERE "userId" = $1`],
      );

      expect(response.status).toBe(400);
    });

    it('so a project waits for an erasure, and never the erasure for it', async () => {
      const user = await account();
      const session = await sessionOf(user, 1);

      const response = await askedDuring(
        [`SELECT pg_advisory_xact_lock(1, hashtext($1::uuid::text))`],
        user,
        () =>
          http()
            .post('/projects')
            .set('Authorization', session)
            .send({ name: 'Game', shortDesc: 'A game' }),
        // What the project points at, which its insert would keep from changing.
        [`UPDATE "User" SET email = 'deleted@naucto.invalid' WHERE id = $1`],
      );

      expect(response.status).toBe(201);
    });

    it('and holds up nothing that only points at the account', async () => {
      const user = await account();

      const response = await askedDuring(
        [
          `INSERT INTO "Project" (name, "shortDesc", "userId", "updatedAt") VALUES ('Game', 'A game', $1, now())`,
        ],
        user,
        () => http().post('/auth/login').send({ email: EMAIL, password: PASSWORD }),
        // Fails when the sign-in waits for it, a division by zero.
        [
          `SELECT 1 / (CASE WHEN count(*) > 0 THEN 0 ELSE 1 END) FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND $1::uuid IS NOT NULL`,
        ],
      );

      expect(response.status).toBe(201);
    });

    it('and does not erase it for the password a reset was replacing', async () => {
      const user = await account();

      const response = await askedDuring(RESET, user, await erase());

      expect(response.status).toBe(401);
      await expect(
        app().prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
      ).resolves.toMatchObject({ deletedAt: null, password: 'reset' });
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

    describe('while a renewal gives its row another token', () => {
      const RENEWAL = [
        `SELECT 1 FROM "User" WHERE id = $1 FOR UPDATE`,
        `UPDATE "RefreshToken" SET token = 'renewed' WHERE "userId" = $1`,
      ];
      const tokens = async (): Promise<string[]> =>
        (await app().prisma.refreshToken.findMany()).map((row) => row.token);

      it('does not renew it again with the token that is spent', async () => {
        const user = await account();
        const { cookie } = await open();

        const response = await askedDuring(RENEWAL, user, () =>
          http().post('/auth/refresh').set('Cookie', cookie),
        );

        expect(response.status).toBe(401);
        await expect(tokens()).resolves.toEqual(['renewed']);
      });

      it('ends the renewed one with a password change', async () => {
        const user = await account();
        const { bearer } = await open();

        const response = await askedDuring(RENEWAL, user, () =>
          http()
            .patch('/auth/password')
            .set('Authorization', bearer)
            .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
        );

        expect(response.status).toBe(200);
        await expect(tokens()).resolves.toEqual([expect.not.stringMatching('renewed')]);
      });

      it('leaves the token of before nothing once a password change took its place', async () => {
        const user = await account();
        const { cookie } = await open();

        const response = await askedDuring(
          [
            `SELECT 1 FROM "User" WHERE id = $1 FOR UPDATE`,
            `DELETE FROM "RefreshToken" WHERE "userId" = $1`,
            `INSERT INTO "RefreshToken" ("userId", token, "expiresAt") VALUES ($1, 'changed', now() + interval '7 days')`,
          ],
          user,
          () => http().post('/auth/refresh').set('Cookie', cookie),
        );

        expect(response.status).toBe(401);
        await expect(tokens()).resolves.toEqual(['changed']);
      });

      it('answers one of two given at the same moment', async () => {
        await account();
        const { cookie } = await open();

        const responses = await Promise.all(
          [1, 2].map(() => http().post('/auth/refresh').set('Cookie', cookie)),
        );

        expect(responses.map((response) => response.status).sort()).toEqual([201, 401]);
        await expect(tokens()).resolves.toHaveLength(1);
      });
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

    describe('signing out', () => {
      const HOLD = `SELECT 1 FROM "User" WHERE id = $1 FOR UPDATE`;
      const RENEWAL = [HOLD, `UPDATE "RefreshToken" SET token = 'renewed' WHERE "userId" = $1`];
      const SIGN_IN = [
        HOLD,
        `INSERT INTO "RefreshToken" ("userId", token, "expiresAt") VALUES ($1, 'another', now() + interval '7 days')`,
      ];
      const ask = (path: string, bearer: string) => (): request.Test =>
        http().post(path).set('Authorization', bearer);

      it('ends the session its own renewal was writing', async () => {
        const user = await account();
        const { bearer } = await open();

        await askedDuring(RENEWAL, user, ask('/auth/logout', bearer));

        await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
      });

      it.each([
        ['sign-in', SIGN_IN],
        [
          'renewal',
          [
            ...SIGN_IN,
            `UPDATE "RefreshToken" SET token = 'renewed' WHERE token = 'another' AND "userId" = $1`,
          ],
        ],
      ])(
        'ends another device with the others, whose %s was under way',
        async (_case, statements) => {
          const user = await account();
          const { bearer } = await open();

          const response = await askedDuring(statements, user, ask('/auth/logout/others', bearer));

          expect(response.status).toBe(204);
          await expect(
            app().prisma.refreshToken.count({ where: { token: { in: ['another', 'renewed'] } } }),
          ).resolves.toBe(0);
          await expect(app().prisma.refreshToken.count()).resolves.toBe(1);
        },
      );

      it('renews none of the others once they are out', async () => {
        const user = await account();
        const { cookie } = await open();

        const response = await askedDuring(
          [HOLD, `DELETE FROM "RefreshToken" WHERE "userId" = $1`],
          user,
          () => http().post('/auth/refresh').set('Cookie', cookie),
        );

        expect(response.status).toBe(401);
        await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
      });

      it('lets no proof bring back a device signed out while it was given', async () => {
        const user = await account();
        const { bearer } = await open();

        const response = await askedDuring(
          [HOLD, `DELETE FROM "RefreshToken" WHERE "userId" = $1`],
          user,
          () =>
            http()
              .post('/auth/reauthenticate')
              .set('Authorization', bearer)
              .send({ proof: { password: PASSWORD } }),
        );

        expect(response.status).toBe(401);
        expect(response.headers['set-cookie']).toBeUndefined();
        await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
      });

      it('is told to renew when a proof from another tab replaced its session, and signs out then', async () => {
        const user = await account();
        const { bearer } = await open();

        const response = await askedDuring(
          [HOLD, `DELETE FROM "RefreshToken" WHERE "userId" = $1`, SIGN_IN[1]!],
          user,
          ask('/auth/logout', bearer),
        );

        expect(response.status).toBe(401);
        // The cookie the renewal needs is left to it.
        expect(response.headers['set-cookie']).toBeUndefined();
        await expect(app().prisma.refreshToken.count()).resolves.toBe(1);
      });

      it('leaves the sweep of expired sessions nothing to wait for', async () => {
        const user = await account();
        await app().prisma.refreshToken.create({
          data: { userId: user.id, token: 'expired', expiresAt: new Date(0) },
        });
        const auth = app().nest.get(AuthService, { strict: false });

        await app().prisma.$transaction(async (tx) => {
          await tx.refreshToken.updateMany({ data: { token: 'being-ended' } });
          await expect(auth.deleteExpiredSessions(new Date())).resolves.toBe(0);
        });

        await expect(auth.deleteExpiredSessions(new Date())).resolves.toBe(1);
      });

      it('signs out nobody from a session that ended or an account being erased', async () => {
        const user = await account();
        const { bearer } = await open();

        const response = await askedDuring(
          [
            `UPDATE "User" SET "deletedAt" = now() WHERE id = $1`,
            `DELETE FROM "RefreshToken" WHERE "userId" = $1`,
          ],
          user,
          ask('/auth/logout/others', bearer),
        );

        expect(response.status).toBe(401);
      });
    });
  });

  describe('while its assistants are disconnected', () => {
    const HOLD = `SELECT 1 FROM "User" WHERE id = $1 FOR UPDATE`;

    it('hands no tokens to one approved just before', async () => {
      const user = await account();
      const { body: asked } = await http().post('/ai/oauth/device').send({}).expect(200);
      await app().prisma.aiDeviceCode.updateMany({ data: { approved: true, userId: user.id } });

      const response = await askedDuring(
        [HOLD, `DELETE FROM "AiDeviceCode" WHERE "userId" = $1`],
        user,
        () =>
          http().post('/ai/oauth/token').send({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: asked.device_code,
          }),
      );

      expect(response.status).toBe(400);
      await expect(app().prisma.aiGrant.count()).resolves.toBe(0);
    });

    const GRANT = `INSERT INTO "AiGrant" ("userId", "clientName", "accessTokenHash", "accessExpiresAt", "refreshTokenHash", "refreshExpiresAt")
       VALUES ($1, 'Assistant', 'access', now() + interval '1 hour', encode(sha256('refresh'), 'hex'), now() + interval '1 day')`;

    it('renews none that was disconnected just before', async () => {
      const user = await account();
      await app().prisma.$executeRawUnsafe(GRANT, user.id);

      const response = await askedDuring(
        [`UPDATE "AiGrant" SET "revokedAt" = now() WHERE "userId" = $1`],
        user,
        () =>
          http()
            .post('/ai/oauth/token')
            .send({ grant_type: 'refresh_token', refresh_token: 'refresh' }),
      );

      expect(response.status).toBe(400);
      await expect(app().prisma.aiGrant.count({ where: { revokedAt: null } })).resolves.toBe(0);
    });

    it('disconnects one that was renewing', async () => {
      const user = await account();
      await app().prisma.$executeRawUnsafe(GRANT, user.id);
      const session = await sessionOf(user, 60);

      const response = await askedDuring(
        [`UPDATE "AiGrant" SET "refreshTokenHash" = 'renewed' WHERE "userId" = $1`],
        user,
        () => http().delete('/ai/grants').set('Authorization', session),
      );

      expect(response.status).toBe(204);
      await expect(app().prisma.aiGrant.count({ where: { revokedAt: null } })).resolves.toBe(0);
    });

    it('hands no tokens on an account being erased', async () => {
      const user = await account();
      const { body: asked } = await http().post('/ai/oauth/device').send({}).expect(200);
      await app().prisma.aiDeviceCode.updateMany({ data: { approved: true, userId: user.id } });

      const response = await askedDuring(ERASURE, user, () =>
        http().post('/ai/oauth/token').send({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: asked.device_code,
        }),
      );

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: 'access_denied' });
      await expect(app().prisma.aiGrant.count()).resolves.toBe(0);
    });

    it('disconnects the one that was picking up its tokens', async () => {
      const user = await account();
      const session = await sessionOf(user, 60);

      const response = await askedDuring(
        [
          HOLD,
          `INSERT INTO "AiGrant" ("userId", "clientName", "accessTokenHash", "accessExpiresAt", "refreshTokenHash", "refreshExpiresAt")
           VALUES ($1, 'Assistant', 'access', now() + interval '1 hour', 'refresh', now() + interval '1 day')`,
        ],
        user,
        () => http().delete('/ai/grants').set('Authorization', session),
      );

      expect(response.status).toBe(204);
      await expect(app().prisma.aiGrant.count({ where: { revokedAt: null } })).resolves.toBe(0);
    });
  });
});
