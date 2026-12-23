import { User } from '@prisma/client';
import request from 'supertest';
import { WebSocket } from 'ws';

import { EmailTokenService } from '../../src/auth/email-token.service';
import { TasksService } from '../../src/tasks/tasks/tasks.service';
import { describeWithDatabase } from '../twins/twin-app';
import { EMAIL, GIVEN, identity, PASSWORD, useSignInWorld } from './sign-in-world';

const NEW_PASSWORD = 'Another-456';

interface Device {
  bearer: string;
  cookie: string;
}

describeWithDatabase('an account on several devices', () => {
  const { app, http, answer, account, sessionOf } = useSignInWorld();

  const deviceOf = (response: request.Response): Device => ({
    bearer: `Bearer ${response.body.access_token}`,
    cookie: String(response.headers['set-cookie']?.[0]).split(';')[0]!,
  });

  const signedIn = async (): Promise<Device> =>
    deviceOf(
      await http().post('/auth/login').send({ email: EMAIL, password: PASSWORD }).expect(201),
    );

  const renew = ({ cookie }: Device): request.Test =>
    http().post('/auth/refresh').set('Cookie', cookie);

  const signOut = (bearer: string): request.Test =>
    http().post('/auth/logout').set('Authorization', bearer);

  const signOutOthers = (bearer: string): request.Test =>
    http().post('/auth/logout/others').set('Authorization', bearer);

  const reads = async (bearer: string): Promise<number> =>
    (await http().get('/users/profile').set('Authorization', bearer)).status;

  const isOut = async (device: Device): Promise<void> => {
    await expect(reads(device.bearer)).resolves.toBe(401);
    await renew(device).expect(401);
  };

  const isIn = async (device: Device): Promise<void> => {
    await expect(reads(device.bearer)).resolves.toBe(200);
    await renew(device).expect(201);
  };

  describe('signing in', () => {
    it('leaves the others signed in, whichever way each did', async () => {
      await account();
      answer('google', identity());
      const devices = [
        await signedIn(),
        deviceOf(await http().post('/auth/google/code').send(GIVEN.google).expect(201)),
        await signedIn(),
      ];

      for (const device of devices) {
        await isIn(device);
      }
    });
  });

  it('forgets the sessions that expired, of whoever they are, and no other', async () => {
    const user = await account();
    const open = await sessionOf(user, 60);
    await app().prisma.refreshToken.create({
      data: { userId: user.id, token: 'expired', expiresAt: new Date(Date.now() - 1000) },
    });

    await app().nest.get(TasksService, { strict: false }).deleteExpiredSessions();

    await expect(app().prisma.refreshToken.count()).resolves.toBe(1);
    await expect(reads(open)).resolves.toBe(200);
  });

  describe('signing out', () => {
    it('signs out the device it is asked from, at once, and no other', async () => {
      await account();
      const phone = await signedIn();
      const laptop = await signedIn();

      await signOut(phone.bearer).expect(200);

      await isOut(phone);
      await isIn(laptop);
    });

    it('signs out all of them with a token that does not say which is its own', async () => {
      const user = await account();
      const phone = await signedIn();

      await signOut(`Bearer ${app().tokenOf(user)}`).expect(200);

      await isOut(phone);
    });
  });

  describe('signing out the others', () => {
    it('leaves the one it is asked from, renewed or not', async () => {
      await account();
      const phone = await signedIn();
      const tablet = await signedIn();
      const laptop = await signedIn();

      await signOutOthers(laptop.bearer).expect(204);

      await isOut(phone);
      await isOut(tablet);
      await isIn(laptop);
    });

    it('has nothing to say when there is no other', async () => {
      await account();
      const laptop = await signedIn();

      await signOutOthers(laptop.bearer).expect(204);
      await signOutOthers(laptop.bearer).expect(204);

      await isIn(laptop);
    });

    it("touches nobody else's", async () => {
      await account();
      const eve = await account({ email: 'eve@example.com', username: 'eve' });
      const theirs = await sessionOf(eve, 1);

      await signOutOthers((await signedIn()).bearer).expect(204);

      await expect(reads(theirs)).resolves.toBe(200);
    });

    it('does not ask who one is again, nor whether the account is suspended', async () => {
      const user = await account({ suspendedAt: new Date() });

      await signOutOthers(await sessionOf(user, 60)).expect(204);
    });

    it('answers a token that names no session as one to renew, and signs nobody out', async () => {
      const user = await account();
      const phone = await signedIn();

      await signOutOthers(`Bearer ${app().tokenOf(user)}`).expect(401);

      await isIn(phone);
    });

    it('asks for a session', async () => {
      await http().post('/auth/logout/others').expect(401);
    });

    it('leaves one of two that sign each other out at the same moment', async () => {
      await account();
      const devices = [await signedIn(), await signedIn()];

      const responses = await Promise.all(devices.map(({ bearer }) => signOutOthers(bearer)));

      expect(responses.map((response) => response.status).sort()).toEqual([204, 401]);
      await expect(app().prisma.refreshToken.count()).resolves.toBe(1);
      await isIn(devices[responses.findIndex((response) => response.status === 204)]!);
    });
  });

  describe('a proof', () => {
    const change = (bearer: string): request.Test =>
      http()
        .patch('/auth/password')
        .set('Authorization', bearer)
        .send({ newPassword: NEW_PASSWORD });

    it('is not lent by another device that just gave one', async () => {
      const user = await account();
      const old = await sessionOf(user, 60);
      await signedIn();

      const response = await change(old);

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'REAUTHENTICATION_REQUIRED' });
    });

    it('takes the place of the session it is given from, and leaves the others', async () => {
      const user = await account();
      const old = await sessionOf(user, 60);
      const other = await sessionOf(user, 60);

      const { body } = await http()
        .post('/auth/reauthenticate')
        .set('Authorization', old)
        .send({ proof: { password: PASSWORD } })
        .expect(201);

      await expect(reads(old)).resolves.toBe(401);
      await expect(reads(other)).resolves.toBe(200);
      await expect(reads(`Bearer ${body.access_token}`)).resolves.toBe(200);
    });
  });

  describe('what a device holds open', () => {
    const sockets: WebSocket[] = [];

    /** A notifications socket, once it heard its first message or was closed. */
    const listening = async (bearer: string): Promise<WebSocket> => {
      const socket = new WebSocket(app().notificationsUrl);
      sockets.push(socket);
      await new Promise((resolve) => {
        socket.once('open', () =>
          socket.send(JSON.stringify({ type: 'auth', token: bearer.replace('Bearer ', '') })),
        );
        socket.once('message', resolve);
        socket.once('close', resolve);
      });
      return socket;
    };
    const closed = (socket: WebSocket): Promise<unknown> =>
      socket.readyState === WebSocket.CLOSED
        ? Promise.resolve()
        : new Promise((resolve) => socket.once('close', resolve));

    afterEach(() => sockets.splice(0).forEach((socket) => socket.terminate()));

    it('closes with it, and stays open on the one that signed it out', async () => {
      await account();
      const phone = await signedIn();
      const laptop = await signedIn();
      const [onPhone, onLaptop] = [await listening(phone.bearer), await listening(laptop.bearer)];

      await signOutOthers(laptop.bearer).expect(204);

      await closed(onPhone);
      expect(onLaptop.readyState).toBe(WebSocket.OPEN);
    });

    it.each([
      [
        'a proof given from it',
        ({ bearer }: Device) =>
          http()
            .post('/auth/reauthenticate')
            .set('Authorization', bearer)
            .send({ proof: { password: PASSWORD } }),
      ],
      ['its sign-out', ({ bearer }: Device) => signOut(bearer)],
      [
        'a password changed from it',
        ({ bearer }: Device) =>
          http()
            .patch('/auth/password')
            .set('Authorization', bearer)
            .send({ newPassword: NEW_PASSWORD }),
      ],
    ])('closes with %s', async (_case, end) => {
      await account();
      const device = await signedIn();
      const socket = await listening(device.bearer);
      expect(socket.readyState).toBe(WebSocket.OPEN);

      expect((await end(device)).status).toBeLessThan(300);

      await closed(socket);
    });

    it('closes with a password reset', async () => {
      const user = await account();
      const socket = await listening((await signedIn()).bearer);
      expect(socket.readyState).toBe(WebSocket.OPEN);
      const token = await app()
        .nest.get(EmailTokenService, { strict: false })
        .issue(user.id, 'RESET_PASSWORD');

      await http()
        .post('/auth/reset-password')
        .send({ token, newPassword: NEW_PASSWORD })
        .expect(201);

      await closed(socket);
    });

    it('does not open again with the token it kept', async () => {
      await account();
      const phone = await signedIn();
      await signOutOthers((await signedIn()).bearer).expect(204);

      const socket = await listening(phone.bearer);

      await closed(socket);
    });
  });

  it.each([
    [
      'a request under way',
      (device: Device) => http().get('/users/profile').set('Authorization', device.bearer),
    ],
  ])('goes on with %s while its session is renewed', async (_case, ask) => {
    await account();
    const device = await signedIn();

    const [renewed, ...answers] = await Promise.all([
      renew(device),
      ...Array.from({ length: 20 }, () => ask(device)),
    ]);

    expect(renewed.status).toBe(201);
    expect(new Set(answers.map((response) => response.status))).toEqual(new Set([200]));
    await expect(reads(device.bearer)).resolves.toBe(200);
  });

  it('loses the token a page kept through its own password change, and goes on by renewing', async () => {
    const user: User = await account();
    const device = await signedIn();
    const other = await signedIn();
    const changed = await http()
      .patch('/auth/password')
      .set('Authorization', device.bearer)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(200);

    await expect(reads(device.bearer)).resolves.toBe(401);
    const renewed = await renew(deviceOf(changed)).expect(201);
    await expect(reads(`Bearer ${renewed.body.access_token}`)).resolves.toBe(200);
    await isOut(other);
    await expect(app().prisma.refreshToken.count({ where: { userId: user.id } })).resolves.toBe(1);
  });
});
