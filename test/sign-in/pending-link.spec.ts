import { User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';

import { EmailTokenService } from '../../src/auth/email-token.service';
import { describeWithDatabase } from '../twins/twin-app';
import { EMAIL, GIVEN, identity, PASSWORD, useSignInWorld } from './sign-in-world';

/** An outside account with the address of Ada, which may not be theirs. */
const unvouched = identity({ subject: 'waiting', vouched: false });
const WAITING = { provider: 'microsoft', subject: 'waiting' } as const;

describeWithDatabase('linking an outside account while signing in', () => {
  const { app, http, answer, signIn, signedInAs, account, link, linksOf, mails } = useSignInWorld();

  /** What signing in with the outside account answers, for a proof to be given with. */
  const offered = async (): Promise<string> => {
    const { body } = await signIn('microsoft', unvouched).expect(409);
    return body.pendingLink as string;
  };

  const complete = (pendingLink: string, proof: object): request.Test =>
    http().post('/auth/pending-link').send({ pendingLink, proof });

  const linksNothing = async (
    response: request.Response,
    status: number,
    code: string,
  ): Promise<void> => {
    expect(response.status).toBe(status);
    expect(response.body).toMatchObject({ code });
    expect(response.headers['set-cookie']).toBeUndefined();
    await expect(app().prisma.linkedAccount.count({ where: WAITING })).resolves.toBe(0);
    await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
    expect(mails().filter((mail) => mail.subject.includes('linked'))).toEqual([]);
  };

  describe('what is offered', () => {
    it('names the account, what proves it, and what waits', async () => {
      const user = await account();
      await link(user, 'google', 'ada-outside');

      const response = await signIn('microsoft', unvouched);

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        statusCode: 409,
        message: 'An account already has this address',
        code: 'ACCOUNT_LINK_REQUIRED',
        provider: 'microsoft',
        email: EMAIL,
        methods: ['password', 'google'],
        pendingLink: expect.any(String),
      });
    });

    it.each([
      ['microsoft', ['google', 'github']],
      ['github', ['google']],
    ] as const)(
      'offers an account made before links were recorded what is not being linked (%s)',
      async (provider, methods) => {
        await account({ password: null });

        const response = await signIn(provider, unvouched);

        expect(response.body).toMatchObject({ code: 'ACCOUNT_LINK_REQUIRED', methods });
      },
    );

    it('keeps no token that could be given back', async () => {
      await account();
      const token = await offered();

      const row = await app().prisma.pendingLink.findFirstOrThrow();

      expect(Object.values(row)).not.toContain(token);
    });

    it('forgets the ones nobody came back to', async () => {
      const user = await account();
      await app().prisma.pendingLink.create({
        data: {
          userId: user.id,
          provider: 'github',
          subject: 'long-ago',
          label: 'someone',
          tokenHash: 'hash',
          expiresAt: new Date(Date.now() - 1),
        },
      });

      await offered();

      await expect(
        app().prisma.pendingLink.findMany({ select: { subject: true } }),
      ).resolves.toEqual([{ subject: 'waiting' }]);
    });
  });

  describe('with a proof of the account', () => {
    it('links with the password, signs in, and says so by mail', async () => {
      const user = await account({ nickname: 'Ada L.', emailNotifications: false });

      const response = await complete(await offered(), { password: PASSWORD });

      await expect(signedInAs(response)).resolves.toBe(user.id);
      expect(response.body.recent_for).toBeGreaterThan(890);
      await expect(linksOf(user.id)).resolves.toEqual([WAITING]);
      expect(mails()).toHaveLength(1);
      expect(mails()[0]).toMatchObject({
        to: EMAIL,
        subject: 'Microsoft was linked to your account',
        text: expect.stringContaining(`Hi Ada L., ${EMAIL} can now sign in`),
      });
      await expect(signedInAs(await signIn('microsoft', unvouched))).resolves.toBe(user.id);
    });

    it('links with an outside account already linked to it', async () => {
      const user = await account({ password: null });
      await link(user, 'google', 'ada-outside');
      const pendingLink = await offered();
      answer('google', identity());

      const response = await complete(pendingLink, { google: GIVEN.google });

      await expect(signedInAs(response)).resolves.toBe(user.id);
      await expect(linksOf(user.id)).resolves.toHaveLength(2);
    });

    it('links both on an account made before links were recorded, and mails the one asked for', async () => {
      const user = await account({ password: null });
      const pendingLink = await offered();
      answer('google', identity());

      const response = await complete(pendingLink, { google: GIVEN.google });

      await expect(signedInAs(response)).resolves.toBe(user.id);
      await expect(linksOf(user.id)).resolves.toEqual([
        { provider: 'google', subject: 'ada-outside' },
        WAITING,
      ]);
      expect(mails().map((mail) => mail.subject)).toEqual(['Microsoft was linked to your account']);
    });

    it('can be tried again after a wrong one', async () => {
      const user = await account();
      const pendingLink = await offered();
      await linksNothing(
        await complete(pendingLink, { password: 'Wrong-123' }),
        403,
        'PROOF_REFUSED',
      );

      await expect(signedInAs(await complete(pendingLink, { password: PASSWORD }))).resolves.toBe(
        user.id,
      );
    });
  });

  describe('is refused', () => {
    it('any password on an account that has none', async () => {
      await account({ password: null });

      await linksNothing(
        await complete(await offered(), { password: PASSWORD }),
        403,
        'PROOF_REFUSED',
      );
    });

    it('a proof of another account, whoever gives it', async () => {
      const user = await account();
      const eve = await account({
        email: 'eve@example.com',
        username: 'eve',
        password: await bcrypt.hash('Eves-own-1', 4),
      });
      await link(eve, 'google', 'eve-outside');
      const pendingLink = await offered();

      await linksNothing(
        await complete(pendingLink, { password: 'Eves-own-1' }),
        403,
        'PROOF_REFUSED',
      );
      // Eve's provider says Eve now has Ada's address: the link still says whose account it is.
      answer('google', identity({ subject: 'eve-outside' }));
      await linksNothing(
        await complete(pendingLink, { google: GIVEN.google }),
        403,
        'PROOF_REFUSED',
      );
      await expect(linksOf(user.id)).resolves.toEqual([]);
      await expect(linksOf(eve.id)).resolves.toHaveLength(1);
    });

    it('the outside account that waits, given as its own proof', async () => {
      await account({ password: null });
      const pendingLink = await offered();
      answer('microsoft', unvouched);

      await linksNothing(
        await complete(pendingLink, { microsoft: GIVEN.microsoft }),
        403,
        'PROOF_REFUSED',
      );
    });

    it('a proof that opens no account, which creates none', async () => {
      await account();
      const pendingLink = await offered();
      answer('google', identity({ email: 'someone@example.com' }));

      await linksNothing(
        await complete(pendingLink, { google: GIVEN.google }),
        403,
        'PROOF_REFUSED',
      );
      await expect(app().prisma.user.count()).resolves.toBe(1);
    });

    it('a second use, even by whoever proves the account again', async () => {
      const user = await account();
      const pendingLink = await offered();
      await complete(pendingLink, { password: PASSWORD }).expect(201);
      await app().prisma.linkedAccount.deleteMany();
      await app().prisma.refreshToken.deleteMany();
      mails().length = 0;

      await linksNothing(
        await complete(pendingLink, { password: PASSWORD }),
        410,
        'PENDING_LINK_EXPIRED',
      );
      await expect(linksOf(user.id)).resolves.toEqual([]);
    });

    it('a token that expired', async () => {
      await account();
      const pendingLink = await offered();
      await app().prisma.pendingLink.updateMany({ data: { expiresAt: new Date(Date.now() - 1) } });

      await linksNothing(
        await complete(pendingLink, { password: PASSWORD }),
        410,
        'PENDING_LINK_EXPIRED',
      );
    });

    it('a token a later sign-in replaced', async () => {
      await account();
      const first = await offered();
      const second = await offered();

      await linksNothing(
        await complete(first, { password: PASSWORD }),
        410,
        'PENDING_LINK_EXPIRED',
      );
      await complete(second, { password: PASSWORD }).expect(201);
    });

    it('a token nobody was given', async () => {
      await account();
      await offered();

      await linksNothing(
        await complete('made-up', { password: PASSWORD }),
        410,
        'PENDING_LINK_EXPIRED',
      );
    });

    it('a token from before the password was reset', async () => {
      const user = await account();
      const pendingLink = await offered();
      const token = await app()
        .nest.get(EmailTokenService, { strict: false })
        .issue(user.id, 'RESET_PASSWORD');
      await http()
        .post('/auth/reset-password')
        .send({ token, newPassword: 'Another-456' })
        .expect(201);
      await app().prisma.refreshToken.deleteMany();

      await linksNothing(
        await complete(pendingLink, { password: 'Another-456' }),
        410,
        'PENDING_LINK_EXPIRED',
      );
    });

    it('an account whose address is not confirmed, which is mailed the link that does it', async () => {
      const user = await account({ emailVerifiedAt: null });
      const pendingLink = await offered();

      const response = await complete(pendingLink, { password: PASSWORD });

      expect(response.body).toMatchObject({ email: EMAIL, mailed: true });
      await linksNothing(response, 403, 'EMAIL_NOT_VERIFIED');
      await app().prisma.user.update({
        where: { id: user.id },
        data: { emailVerifiedAt: new Date() },
      });
      await expect(signedInAs(await complete(pendingLink, { password: PASSWORD }))).resolves.toBe(
        user.id,
      );
    });

    it('a suspended account', async () => {
      await account({ suspendedAt: new Date() });

      await linksNothing(
        await complete(await offered(), { password: PASSWORD }),
        403,
        'ACCOUNT_SUSPENDED',
      );
    });

    it('a sixth try of one offer within a minute, and not the first of another', async () => {
      await account();
      await account({ email: 'bob@example.com', username: 'bob' });
      const pendingLink = await offered();
      for (let index = 0; index < 5; index++) {
        await complete(pendingLink, { password: 'Wrong-123' }).expect(403);
      }

      await complete(pendingLink, { password: PASSWORD }).expect(429);
      const { body } = await signIn(
        'microsoft',
        identity({ subject: 'bobs', email: 'bob@example.com', vouched: false }),
      ).expect(409);
      await complete(body.pendingLink, { password: PASSWORD }).expect(201);
    });

    it.each([{ toString: 1 }, null, ['made-up'], 7, undefined])(
      'an offer that is not one, as a bad request (%j)',
      async (pendingLink) => {
        await http()
          .post('/auth/pending-link')
          .send({ pendingLink, proof: { password: PASSWORD } })
          .expect(400);
      },
    );

    it('the sixty-first try of an address within a minute, whatever it tries', async () => {
      for (let index = 0; index < 60; index++) {
        await complete(`made-up-${String(index)}`, { password: PASSWORD }).expect(410);
      }

      await complete('made-up', { password: PASSWORD }).expect(429);
    });

    it('a vouched-for proof of an unconfirmed account, which it does not link either', async () => {
      const user = await account({ emailVerifiedAt: null });
      const pendingLink = await offered();
      answer('google', identity());

      await linksNothing(
        await complete(pendingLink, { google: GIVEN.google }),
        403,
        'PROOF_REFUSED',
      );
      await expect(linksOf(user.id)).resolves.toEqual([]);
    });
  });

  it('links once when the same token is given twice at the same moment', async () => {
    const user: User = await account();
    const pendingLink = await offered();

    const responses = await Promise.all(
      [1, 2].map(() => complete(pendingLink, { password: PASSWORD })),
    );

    expect(responses.map((response) => response.status).sort()).toEqual([201, 410]);
    await expect(linksOf(user.id)).resolves.toEqual([WAITING]);
    expect(mails()).toHaveLength(1);
  });

  it('is dropped by whoever proves the address is theirs, with the account they take over', async () => {
    await account({ emailVerifiedAt: null });
    const pendingLink = await offered();
    await signIn('google', identity()).expect(201);
    await app().prisma.refreshToken.deleteMany();

    await linksNothing(
      await complete(pendingLink, { password: PASSWORD }),
      410,
      'PENDING_LINK_EXPIRED',
    );
  });
});
