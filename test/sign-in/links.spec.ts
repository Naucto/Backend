import { UnauthorizedException } from '@nestjs/common';
import { SignInProvider, User } from '@prisma/client';
import request from 'supertest';

import { describeWithDatabase } from '../twins/twin-app';
import { uuidOf } from '../uuid';
import { EMAIL, GIVEN, identity, PASSWORD, useSignInWorld } from './sign-in-world';

const OTHER_ADDRESS = 'someone@outlook.com';

describeWithDatabase('managing what an account signs in with', () => {
  const { app, http, answer, signIn, signedInAs, sessionOf, account, link, linksOf, mails } =
    useSignInWorld();

  const list = async (user: User): Promise<request.Response> =>
    http()
      .get('/auth/links')
      .set('Authorization', await sessionOf(user, 60))
      .expect(200);

  const add = async (
    user: User,
    provider: SignInProvider = 'google',
    minutesAgo = 1,
  ): Promise<request.Response> =>
    http()
      .post('/auth/links')
      .set('Authorization', await sessionOf(user, minutesAgo))
      .send({ [provider]: GIVEN[provider] });

  const remove = async (user: User, id: string, minutesAgo = 1): Promise<request.Response> =>
    http()
      .delete(`/auth/links/${id}`)
      .set('Authorization', await sessionOf(user, minutesAgo));

  const idOf = async (subject: string): Promise<string> =>
    (await app().prisma.linkedAccount.findFirstOrThrow({ where: { subject } })).id;

  describe('listing', () => {
    it('answers them oldest first, and nothing the provider keeps to itself', async () => {
      const user = await account();
      await link(user, 'github', 'first');
      await link(user, 'google', 'second');

      const { body } = await list(user);

      expect(body).toEqual({
        hasPassword: true,
        canUnlink: true,
        links: ['github', 'google'].map((provider) => ({
          id: expect.any(String),
          provider,
          label: EMAIL,
          createdAt: expect.any(String),
        })),
      });
    });

    it.each([
      ['a password alone', PASSWORD, 0, true],
      ['one outside account alone', null, 1, false],
      ['two of them', null, 2, true],
      ['nothing recorded', null, 0, false],
    ])('says whether one can be unlinked with %s', async (_case, password, count, canUnlink) => {
      const user = await account({ password });
      for (let index = 0; index < count; index++) {
        await link(user, 'google', `outside-${String(index)}`);
      }

      const { body } = await list(user);

      expect(body).toMatchObject({ hasPassword: password !== null, canUnlink });
      expect(body.links).toHaveLength(count);
    });

    it("shows nothing of somebody else's", async () => {
      const user = await account();
      const eve = await account({ email: 'eve@example.com', username: 'eve' });
      await link(eve, 'google', 'eve-outside');

      expect((await list(user)).body.links).toEqual([]);
    });
  });

  describe('linking', () => {
    it('takes an outside account whatever its address, and says so by mail', async () => {
      const user = await account({ emailNotifications: false });
      answer('microsoft', identity({ email: OTHER_ADDRESS, label: OTHER_ADDRESS, vouched: false }));

      const response = await add(user, 'microsoft');

      expect(response.status).toBe(201);
      expect(response.body).toEqual({
        id: expect.any(String),
        provider: 'microsoft',
        label: OTHER_ADDRESS,
        createdAt: expect.any(String),
      });
      expect(mails()).toHaveLength(1);
      expect(mails()[0]).toMatchObject({
        to: EMAIL,
        subject: 'Microsoft was linked to your account',
      });
      const again = await signIn('microsoft', identity({ email: null, vouched: false }));
      await expect(signedInAs(again)).resolves.toBe(user.id);
    });

    it('takes a second one of the same provider', async () => {
      const user = await account();
      await link(user, 'google', 'first');
      answer('google', identity({ subject: 'second' }));

      expect((await add(user)).status).toBe(201);
      await expect(linksOf(user.id)).resolves.toHaveLength(2);
    });

    it('answers the link it already had, without another mail', async () => {
      const user = await account();
      await link(user, 'google', 'ada-outside');
      answer('google', identity());

      const response = await add(user);

      expect(response.status).toBe(201);
      expect(response.body.id).toBe(await idOf('ada-outside'));
      expect(mails()).toEqual([]);
    });

    it('refuses one that opens another account, and leaves it there', async () => {
      const user = await account();
      const eve = await account({ email: 'eve@example.com', username: 'eve' });
      await link(eve, 'google', 'ada-outside');
      answer('google', identity());

      const response = await add(user);

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: 'LINKED_ELSEWHERE' });
      await expect(linksOf(eve.id)).resolves.toHaveLength(1);
      await expect(linksOf(user.id)).resolves.toEqual([]);
      expect(mails()).toEqual([]);
    });

    it('ends the offer that waited for the same outside account', async () => {
      const user = await account();
      const waiting = identity({ vouched: false });
      const { body } = await signIn('google', waiting).expect(409);
      await add(user);

      await http()
        .post('/auth/pending-link')
        .send({ pendingLink: body.pendingLink, proof: { password: PASSWORD } })
        .expect(410);
    });

    it('asks again of an old session, before the provider is asked anything', async () => {
      const user = await account();
      const authenticate = answer('google', identity());

      const response = await add(user, 'google', 16);

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'REAUTHENTICATION_REQUIRED' });
      expect(authenticate).not.toHaveBeenCalled();
      await expect(linksOf(user.id)).resolves.toEqual([]);
    });

    it('links nothing in a session the owner ends while the provider answers', async () => {
      const user = await account();
      answer('google').mockImplementation(async () => {
        await app().prisma.refreshToken.deleteMany();
        return identity();
      });

      const response = await add(user);

      expect(response.body).toMatchObject({ code: 'REAUTHENTICATION_REQUIRED' });
      await expect(linksOf(user.id)).resolves.toEqual([]);
      expect(mails()).toEqual([]);
    });

    it('links nothing to an account suspended while the provider answers', async () => {
      const user = await account();
      answer('google').mockImplementation(async () => {
        await app().prisma.user.update({
          where: { id: user.id },
          data: { suspendedAt: new Date() },
        });
        return identity();
      });

      const response = await add(user);

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
      await expect(linksOf(user.id)).resolves.toEqual([]);
      expect(mails()).toEqual([]);
    });

    it('answers what the provider refuses without a 401, which would end the session', async () => {
      answer('google').mockRejectedValue(new UnauthorizedException());

      const response = await add(await account());

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'PROOF_REFUSED' });
    });

    it('refuses a suspended account', async () => {
      answer('google', identity());

      const response = await add(await account({ suspendedAt: new Date() }));

      expect(response.body).toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
      await expect(app().prisma.linkedAccount.count()).resolves.toBe(0);
    });

    it.each([
      ['nothing', {}],
      ['two providers', { github: GIVEN.github, google: GIVEN.google }],
      ['a password', { password: PASSWORD }],
      ['a password beside a provider', { password: PASSWORD, google: GIVEN.google }],
    ])('reads %s as a bad request', async (_case, body) => {
      const session = await sessionOf(await account(), 1);

      await http().post('/auth/links').set('Authorization', session).send(body).expect(400);
    });

    it('links once when asked twice at the same moment', async () => {
      const user = await account();
      answer('google', identity());

      const responses = await Promise.all([add(user), add(user)]);

      expect(responses.map((response) => response.status)).toEqual([201, 201]);
      await expect(linksOf(user.id)).resolves.toHaveLength(1);
      expect(mails()).toHaveLength(1);
    });

    it('gives one outside account to one of two who ask at the same moment', async () => {
      const user = await account();
      const eve = await account({ email: 'eve@example.com', username: 'eve' });
      answer('google', identity());

      const responses = await Promise.all([add(user), add(eve)]);

      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      await expect(app().prisma.linkedAccount.count()).resolves.toBe(1);
    });
  });

  it.each([
    ['linking', (user: User) => add(user), 201],
    ['unlinking', (user: User) => remove(user, uuidOf(404)), 404],
  ])(
    'takes ten tries a minute of one account at %s, and still one of another',
    async (_case, ask, status) => {
      const user = await account();
      const eve = await account({ email: 'eve@example.com', username: 'eve' });
      answer('google', identity());
      for (let index = 0; index < 10; index++) {
        expect((await ask(user)).status).toBe(status);
      }

      expect((await ask(user)).status).toBe(429);
      expect((await ask(eve)).status).not.toBe(429);
    },
  );

  describe('unlinking', () => {
    it('stops it signing in, even by the address it shares, and says so by mail', async () => {
      const user = await account({ emailNotifications: false });
      await signIn('google', identity()).expect(201);

      expect((await remove(user, await idOf('ada-outside'))).status).toBe(204);

      await expect(linksOf(user.id)).resolves.toEqual([]);
      expect(mails().map((mail) => mail.subject)).toEqual([
        'Google was unlinked from your account',
      ]);
      const again = await signIn('google', identity());
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ code: 'ACCOUNT_LINK_REQUIRED', methods: ['password'] });
      await expect(linksOf(user.id)).resolves.toEqual([]);
    });

    it('stops any other linking by address, for good', async () => {
      const user = await account();
      await link(user, 'google', 'ada-outside');
      await remove(user, await idOf('ada-outside'));

      await signIn('github', identity({ subject: 'never-seen' })).expect(409);
      answer('google', identity());
      expect((await add(user)).status).toBe(201);
      await signIn('github', identity({ subject: 'never-seen' })).expect(409);
    });

    it('leaves what was unlinked no proof of the account', async () => {
      const user = await account();
      await link(user, 'google', 'ada-outside');
      await remove(user, await idOf('ada-outside'));
      const { body } = await signIn('google', identity()).expect(409);

      const again = await http()
        .post('/auth/reauthenticate')
        .set('Authorization', await sessionOf(user, 60))
        .send({ proof: { google: GIVEN.google } });
      const step = await http()
        .post('/auth/pending-link')
        .send({ pendingLink: body.pendingLink, proof: { google: GIVEN.google } });

      expect(again.body).toMatchObject({ code: 'PROOF_REFUSED' });
      expect(step.body).toMatchObject({ code: 'PROOF_REFUSED' });
      await expect(linksOf(user.id)).resolves.toEqual([]);
    });

    it('lets it back once the person proves the account and links it again', async () => {
      const user = await account();
      await link(user, 'google', 'ada-outside');
      await remove(user, await idOf('ada-outside'));
      const { body } = await signIn('google', identity()).expect(409);

      await http()
        .post('/auth/pending-link')
        .send({ pendingLink: body.pendingLink, proof: { password: PASSWORD } })
        .expect(201);

      await expect(signedInAs(await signIn('google', identity()))).resolves.toBe(user.id);
    });

    it('keeps the last way in', async () => {
      const user = await account({ password: null });
      await link(user, 'google', 'ada-outside');

      const response = await remove(user, await idOf('ada-outside'));

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: 'LAST_SIGN_IN_METHOD' });
      await expect(linksOf(user.id)).resolves.toHaveLength(1);
      await expect(
        app().prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
      ).resolves.toMatchObject({ linksByAddress: true });
      expect(mails()).toEqual([]);
    });

    it('keeps the last way in when the last two go at the same moment', async () => {
      const user = await account({ password: null });
      await link(user, 'google', 'first');
      await link(user, 'github', 'second');
      const ids = [await idOf('first'), await idOf('second')];

      const responses = await Promise.all(ids.map((id) => remove(user, id)));

      expect(responses.map((response) => response.status).sort()).toEqual([204, 409]);
      await expect(linksOf(user.id)).resolves.toHaveLength(1);
      expect(mails()).toHaveLength(1);
    });

    it.each([
      ['of somebody else', 'eve-outside'],
      ['that is not there', null],
    ])('answers 404 for a link %s', async (_case, subject) => {
      const user = await account();
      const eve = await account({ email: 'eve@example.com', username: 'eve' });
      await link(eve, 'google', 'eve-outside');

      const response = await remove(user, subject ? await idOf(subject) : uuidOf(404));

      expect(response.status).toBe(404);
      await expect(linksOf(eve.id)).resolves.toHaveLength(1);
      expect(mails()).toEqual([]);
    });

    it('asks again of an old session', async () => {
      const user = await account();
      await link(user, 'google', 'ada-outside');

      const response = await remove(user, await idOf('ada-outside'), 16);

      expect(response.body).toMatchObject({
        code: 'REAUTHENTICATION_REQUIRED',
        methods: ['password', 'google'],
      });
      await expect(linksOf(user.id)).resolves.toHaveLength(1);
    });

    it('is open to a suspended account', async () => {
      const user = await account({ suspendedAt: new Date() });
      await link(user, 'google', 'ada-outside');

      expect((await remove(user, await idOf('ada-outside'))).status).toBe(204);
    });
  });
});
