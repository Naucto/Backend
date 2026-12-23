import { User } from '@prisma/client';

import { OutsideIdentity } from '../../src/auth/auth.types';
import { EmailTokenService } from '../../src/auth/email-token.service';
import { AccountDeletionService } from '../../src/routes/user/account-deletion.service';
import { describeWithDatabase } from '../twins/twin-app';
import { EMAIL, GIVEN, identity, useSignInWorld } from './sign-in-world';

const NEW_PASSWORD = 'Another-456';

describeWithDatabase('signing in through a provider', () => {
  const { app, http, mails, answer, signIn, signedInAs, account, link, linksOf } = useSignInWorld();

  describe('an outside account already linked', () => {
    const linked = async (overrides: Partial<User> = {}): Promise<User> => {
      const user = await account(overrides);
      await link(user, 'google', 'ada-outside');
      return user;
    };

    it('opens its account whatever its address has become, which only its label follows', async () => {
      const user = await linked();

      const response = await signIn(
        'google',
        identity({ label: 'new@example.com', email: 'new@example.com' }),
      );

      await expect(signedInAs(response)).resolves.toBe(user.id);
      await expect(
        app().prisma.linkedAccount.findFirstOrThrow({ select: { label: true } }),
      ).resolves.toEqual({ label: 'new@example.com' });
      await expect(
        app().prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
      ).resolves.toMatchObject({ email: EMAIL });
    });

    it('opens its account, not the one that has its new address', async () => {
      const user = await linked();
      await account({ email: 'bob@example.com', username: 'bob' });

      const response = await signIn('google', identity({ email: 'bob@example.com' }));

      await expect(signedInAs(response)).resolves.toBe(user.id);
    });

    it('opens it without an address at all', async () => {
      const user = await linked();

      const response = await signIn('google', identity({ email: null, vouched: false }));

      await expect(signedInAs(response)).resolves.toBe(user.id);
    });

    it('is refused while the address of the account is not confirmed, even vouched for', async () => {
      await linked({ emailVerifiedAt: null });

      const response = await signIn('google', identity());

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({
        code: 'EMAIL_NOT_VERIFIED',
        email: EMAIL,
        mailed: true,
      });
      await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
    });

    it('stands for itself alone: the same identifier at another provider is somebody else', async () => {
      const user = await linked();

      const response = await signIn(
        'github',
        identity({ email: 'eve@example.com', label: 'eve', name: 'Eve' }),
      );

      await expect(signedInAs(response)).resolves.not.toBe(user.id);
    });
  });

  describe('an address the provider vouches for', () => {
    it.each([
      ['with a password', {}],
      ['with none', { password: null }],
    ])(
      'links to the account %s that has it, and leaves the account as it was',
      async (_case, columns) => {
        const user = await account(columns);

        const response = await signIn('google', identity({ email: 'Ada@Example.com' }));

        await expect(signedInAs(response)).resolves.toBe(user.id);
        await expect(linksOf(user.id)).resolves.toEqual([
          { provider: 'google', subject: 'ada-outside' },
        ]);
        await expect(
          app().prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
        ).resolves.toEqual(user);
        expect(mails()).toEqual([]);
      },
    );

    it('links beside what the account already has', async () => {
      const user = await account();
      await signIn('google', identity());
      await signIn('google', identity({ subject: 'ada-second' }));
      await signIn('github', identity({ label: 'ada' }));

      await expect(linksOf(user.id)).resolves.toHaveLength(3);
    });

    it('creates the account when there is none, confirmed and linked', async () => {
      const id = await signedInAs(await signIn('google', identity()));

      await expect(app().prisma.user.findUniqueOrThrow({ where: { id } })).resolves.toMatchObject({
        email: EMAIL,
        username: 'Ada',
        password: null,
        emailVerifiedAt: expect.any(Date),
      });
      await expect(linksOf(id)).resolves.toHaveLength(1);
      expect(mails()).toEqual([]);
    });

    it('takes over an unconfirmed account, and leaves whoever set it up no way in', async () => {
      const user = await account({ emailVerifiedAt: null });
      await link(user, 'microsoft', 'eve');
      await app().prisma.refreshToken.create({
        data: { userId: user.id, token: 'left-behind', expiresAt: new Date('2999-01-01') },
      });

      await expect(signedInAs(await signIn('google', identity()))).resolves.toBe(user.id);

      await expect(linksOf(user.id)).resolves.toEqual([
        { provider: 'google', subject: 'ada-outside' },
      ]);
      await expect(
        app().prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
      ).resolves.toMatchObject({ password: null, emailVerifiedAt: expect.any(Date) });
      await expect(
        app().prisma.refreshToken.count({ where: { token: 'left-behind' } }),
      ).resolves.toBe(0);
    });
  });

  describe('an address nobody vouches for', () => {
    const unvouched = (overrides: Partial<OutsideIdentity> = {}): OutsideIdentity =>
      identity({ subject: 'eve', vouched: false, ...overrides });

    it('creates the account unconfirmed, and mails the address what would sign in to it', async () => {
      const response = await signIn('microsoft', unvouched());

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        statusCode: 403,
        message: 'Confirm your email address before signing in',
        code: 'EMAIL_NOT_VERIFIED',
        email: EMAIL,
        mailed: true,
      });
      expect(response.headers['set-cookie']).toBeUndefined();
      await expect(
        app().prisma.user.findUniqueOrThrow({ where: { email: EMAIL } }),
      ).resolves.toMatchObject({ emailVerifiedAt: null, password: null });
      expect(mails()).toHaveLength(1);
      expect(mails()[0]).toMatchObject({
        to: EMAIL,
        text: expect.stringContaining(`the Microsoft account ${EMAIL}`),
      });
    });

    it('mails no second link within the minute, and says so', async () => {
      await signIn('microsoft', unvouched());

      const response = await signIn('microsoft', unvouched());

      expect(response.body).toMatchObject({ code: 'EMAIL_NOT_VERIFIED', mailed: false });
      await expect(app().prisma.user.count()).resolves.toBe(1);
      expect(mails()).toHaveLength(1);
    });

    it('signs in once the address is confirmed', async () => {
      await signIn('microsoft', unvouched());
      const { id } = await app().prisma.user.update({
        where: { email: EMAIL },
        data: { emailVerifiedAt: new Date() },
      });

      await expect(signedInAs(await signIn('microsoft', unvouched()))).resolves.toBe(id);
    });

    it.each([
      ['confirmed', {}],
      ['without a password', { password: null }],
      ['unconfirmed', { emailVerifiedAt: null }],
    ])('opens nothing of the account that has it (%s)', async (_case, columns) => {
      const user = await account(columns);

      const response = await signIn('microsoft', unvouched());

      expect(response.status).toBe(409);
      expect(response.headers['set-cookie']).toBeUndefined();
      await expect(linksOf(user.id)).resolves.toEqual([]);
      await expect(app().prisma.refreshToken.count()).resolves.toBe(0);
    });

    it.each([null, 'not an address', 'ada@example.com, eve@example.com'])(
      'signs nobody up without an address to write to (%p)',
      async (email) => {
        const response = await signIn('microsoft', unvouched({ email }));

        expect(response.status).toBe(401);
        await expect(app().prisma.user.count()).resolves.toBe(0);
        expect(mails()).toEqual([]);
      },
    );

    it('loses its way in when the owner of the address resets the password', async () => {
      await signIn('microsoft', unvouched());
      const { id } = await app().prisma.user.findUniqueOrThrow({ where: { email: EMAIL } });
      const token = await app()
        .nest.get(EmailTokenService, { strict: false })
        .issue(id, 'RESET_PASSWORD');

      await http()
        .post('/auth/reset-password')
        .send({ token, newPassword: NEW_PASSWORD })
        .expect(201);

      await expect(linksOf(id)).resolves.toEqual([]);
      const response = await signIn('microsoft', unvouched());
      expect(response.status).toBe(409);
    });
  });

  describe('at the same moment', () => {
    it('makes one account of two first sign-ins, and opens it to both', async () => {
      const [first, second] = await Promise.all([
        signIn('google', identity()),
        signIn('google', identity()),
      ]);

      expect(await signedInAs(first)).toBe(await signedInAs(second));
      await expect(app().prisma.user.count()).resolves.toBe(1);
      await expect(app().prisma.linkedAccount.count()).resolves.toBe(1);
    });

    it('makes two accounts of two people of one name', async () => {
      answer(
        'github',
        ...[1, 2].map((number) =>
          identity({ subject: String(number), email: `ada-${number}@example.com` }),
        ),
      );

      const responses = await Promise.all(
        [1, 2].map(() => http().post('/auth/github').send(GIVEN.github)),
      );

      expect(responses.map((response) => response.status)).toEqual([201, 201]);
      await expect(app().prisma.user.count()).resolves.toBe(2);
    });
  });

  it('lets a suspended account in, as its password would', async () => {
    const user = await account({ suspendedAt: new Date() });

    await expect(signedInAs(await signIn('google', identity()))).resolves.toBe(user.id);
  });

  it('starts over once the account it was linked to is erased', async () => {
    const erased = await signedInAs(await signIn('google', identity()));
    await app()
      .nest.get(AccountDeletionService, { strict: false })
      .deleteAccount(erased, true, { by: 'admin' });
    await expect(app().prisma.linkedAccount.count()).resolves.toBe(0);

    await expect(signedInAs(await signIn('google', identity()))).resolves.not.toBe(erased);
  });

  it('starts over when a link was left on an account since erased', async () => {
    const erased = await account({ deletedAt: new Date(), email: 'deleted@naucto.invalid' });
    await link(erased, 'google', 'ada-outside');

    const id = await signedInAs(await signIn('google', identity()));

    expect(id).not.toBe(erased.id);
    await expect(linksOf(erased.id)).resolves.toEqual([]);
    await expect(linksOf(id)).resolves.toHaveLength(1);
  });
});
