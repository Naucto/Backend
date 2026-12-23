import { UnauthorizedException } from '@nestjs/common';
import { SignInProvider, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';

import { describeWithDatabase } from '../twins/twin-app';
import { EMAIL, GIVEN, identity, PASSWORD, useSignInWorld } from './sign-in-world';

const NEW_PASSWORD = 'Another-456';
const REFUSED = { statusCode: 403, code: 'REAUTHENTICATION_REQUIRED' };

describeWithDatabase('proving again who one is', () => {
  const { app, http, answer, signIn, sessionOf, account, link, linksOf, mails } = useSignInWorld();

  const prove = (user: User, proof: object, minutesAgo: number | null = 60): request.Test =>
    http()
      .post('/auth/reauthenticate')
      .set('Authorization', sessionOf(user, minutesAgo))
      .send({ proof });

  const changePassword = (session: string, body: object = {}): request.Test =>
    http()
      .patch('/auth/password')
      .set('Authorization', session)
      .send({ newPassword: NEW_PASSWORD, ...body });

  const passwordIs = async (user: User, password: string): Promise<boolean> => {
    const row = await app().prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    return row.password !== null && bcrypt.compare(password, row.password);
  };

  const refreshCookieOf = (response: request.Response): string =>
    String(response.headers['set-cookie']?.[0]).split(';')[0]!;

  describe('how long ago it was', () => {
    it('is now after a sign-in, by password or through a provider', async () => {
      await account();

      const byPassword = await http()
        .post('/auth/login')
        .send({ email: EMAIL, password: PASSWORD })
        .expect(201);
      const throughGoogle = await signIn('google', identity()).expect(201);

      expect(byPassword.body.recent_for).toBeGreaterThan(890);
      expect(throughGoogle.body.recent_for).toBeGreaterThan(890);
    });

    it('goes on running when the session is renewed', async () => {
      await account();
      const opened = await http()
        .post('/auth/login')
        .send({ email: EMAIL, password: PASSWORD })
        .expect(201);
      await app().prisma.refreshToken.updateMany({
        data: { authenticatedAt: new Date(Date.now() - 10 * 60_000) },
      });

      const renewed = await http()
        .post('/auth/refresh')
        .set('Cookie', refreshCookieOf(opened))
        .expect(201);

      expect(renewed.body.recent_for).toBeGreaterThan(290);
      expect(renewed.body.recent_for).toBeLessThanOrEqual(300);
    });

    it('is long ago for a session opened before it was recorded, renewed or not', async () => {
      const user = await account();
      const opened = await http()
        .post('/auth/login')
        .send({ email: EMAIL, password: PASSWORD })
        .expect(201);
      await app().prisma.refreshToken.updateMany({ data: { authenticatedAt: null } });

      const renewed = await http()
        .post('/auth/refresh')
        .set('Cookie', refreshCookieOf(opened))
        .expect(201);

      expect(renewed.body.recent_for).toBe(0);
      await changePassword(`Bearer ${renewed.body.access_token}`).expect(403);
      await changePassword(sessionOf(user, null)).expect(403);
    });
  });

  describe('with a proof', () => {
    const provenBy = async (response: request.Response): Promise<void> => {
      expect(response.status).toBe(201);
      expect(response.body.recent_for).toBeGreaterThan(890);
      await changePassword(`Bearer ${response.body.access_token}`).expect(200);
    };

    it('takes the password, and leaves the other sessions open', async () => {
      const user = await account();
      await app().prisma.refreshToken.create({
        data: { userId: user.id, token: 'another-device', expiresAt: new Date('2999-01-01') },
      });

      const response = await prove(user, { password: PASSWORD });

      await expect(app().prisma.refreshToken.count()).resolves.toBe(2);
      await provenBy(response);
    });

    it.each(Object.values(SignInProvider))(
      'takes an outside account of theirs (%s)',
      async (provider) => {
        const user = await account({ password: null });
        await link(user, provider, 'ada-outside');
        answer(provider, identity({ email: null, vouched: false }));

        await provenBy(await prove(user, { [provider]: GIVEN[provider] }));
      },
    );

    it('links the outside account of an account made before links were recorded', async () => {
      const user = await account({ password: null });
      answer('google', identity());

      await provenBy(await prove(user, { google: GIVEN.google }));

      await expect(linksOf(user.id)).resolves.toEqual([
        { provider: 'google', subject: 'ada-outside' },
      ]);
      expect(mails()).toEqual([]);
    });

    it('is open to a suspended account, which may still leave', async () => {
      await prove(await account({ suspendedAt: new Date() }), { password: PASSWORD }).expect(201);
    });

    describe('refuses', () => {
      const refuses = async (response: request.Response): Promise<void> => {
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ code: 'PROOF_REFUSED' });
        expect(response.headers['set-cookie']).toBeUndefined();
        await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
      };

      it('a wrong password', async () => {
        await refuses(await prove(await account(), { password: 'Wrong-123' }));
      });

      it('any password for an account that has none', async () => {
        await refuses(await prove(await account({ password: null }), { password: PASSWORD }));
      });

      it("somebody else's password", async () => {
        const user = await account();
        await account({
          email: 'eve@example.com',
          username: 'eve',
          password: await bcrypt.hash('Eves-own-1', 4),
        });

        await refuses(await prove(user, { password: 'Eves-own-1' }));
      });

      it('an outside account linked to somebody else, even with the right address', async () => {
        const user = await account();
        const eve = await account({ email: 'eve@example.com', username: 'eve' });
        await link(eve, 'google', 'eve-outside');
        answer('google', identity({ subject: 'eve-outside' }));

        await refuses(await prove(user, { google: GIVEN.google }));
        await expect(linksOf(user.id)).resolves.toEqual([]);
      });

      it.each([
        ['linked to nobody, with another address', { email: 'eve@example.com' }],
        ['whose address nobody vouches for', { vouched: false }],
        ['without an address', { email: null }],
      ])('an outside account %s, and creates nothing', async (_case, overrides) => {
        const user = await account();
        answer('google', identity(overrides));

        await refuses(await prove(user, { google: GIVEN.google }));
        await expect(app().prisma.linkedAccount.count()).resolves.toBe(0);
        await expect(app().prisma.user.count()).resolves.toBe(1);
      });

      it('what the provider itself refuses, without ending the session as a 401 would', async () => {
        const user = await account();
        answer('github').mockRejectedValue(new UnauthorizedException('Invalid or expired'));

        await refuses(await prove(user, { github: GIVEN.github }));
      });

      it('a sixth try within a minute', async () => {
        const user = await account();
        for (let index = 0; index < 5; index++) {
          await prove(user, { password: 'Wrong-123' }).expect(403);
        }

        await prove(user, { password: PASSWORD }).expect(429);
      });
    });

    it.each([
      ['no proof', {}],
      ['two at once', { password: PASSWORD, github: GIVEN.github }],
      ['a list', []],
      ['a list where one is expected', { google: [] }],
      ['a null', { password: null }],
      ['a code that is not one', { github: { code: { length: 1 } } }],
      ['an unknown provider', { facebook: { code: 'code' } }],
    ])('reads %s as a bad request', async (_case, proof) => {
      await prove(await account(), proof).expect(400);
    });

    it('asks for a session', async () => {
      await http()
        .post('/auth/reauthenticate')
        .send({ proof: { password: PASSWORD } })
        .expect(401);
    });
  });

  describe('to change the password', () => {
    it('is asked of an old session, which hears what it can prove itself with', async () => {
      const user = await account();
      await link(user, 'github', 'ada-outside');

      const response = await changePassword(sessionOf(user, 16));

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ ...REFUSED, methods: ['password', 'github'] });
      await expect(passwordIs(user, PASSWORD)).resolves.toBe(true);
    });

    it('is not asked of a recent one', async () => {
      const user = await account();

      await changePassword(sessionOf(user, 14)).expect(200);

      await expect(passwordIs(user, NEW_PASSWORD)).resolves.toBe(true);
    });

    it('is not asked of a request with the current password', async () => {
      await changePassword(sessionOf(await account(), null), { currentPassword: PASSWORD }).expect(
        200,
      );
    });

    it('is refused with a wrong one, however recent the session', async () => {
      const user = await account();

      await changePassword(sessionOf(user, 0), { currentPassword: 'Wrong-123' }).expect(401);

      await expect(passwordIs(user, PASSWORD)).resolves.toBe(true);
    });

    it('is asked to set a first one, whatever comes as the current one', async () => {
      const user = await account({ password: null });

      const response = await changePassword(sessionOf(user, 16), { currentPassword: 'anything' });

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ ...REFUSED, methods: ['google', 'github'] });
      await changePassword(sessionOf(user, 1)).expect(200);
    });
  });

  describe('to delete the account', () => {
    const erase = (session: string, body: object = {}): request.Test =>
      http()
        .delete('/users/me')
        .set('Authorization', session)
        .send({ confirmation: 'DELETE', ...body });
    const isGone = async (user: User): Promise<boolean> =>
      (await app().prisma.user.findUniqueOrThrow({ where: { id: user.id } })).deletedAt !== null;

    it('is asked of an old session', async () => {
      const user = await account();

      const response = await erase(sessionOf(user, 16));

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ ...REFUSED, methods: ['password'] });
      await expect(isGone(user)).resolves.toBe(false);
    });

    it('is refused with a wrong password, however recent the session', async () => {
      const user = await account();

      await erase(sessionOf(user, 0), { password: 'Wrong-123' }).expect(401);

      await expect(isGone(user)).resolves.toBe(false);
    });

    it.each([
      ['a recent session', 14, {}],
      ['the password', null, { password: PASSWORD }],
    ])('is not asked past %s', async (_case, minutesAgo, body) => {
      const user = await account();

      await erase(sessionOf(user, minutesAgo), body).expect(204);

      await expect(isGone(user)).resolves.toBe(true);
    });
  });
});
