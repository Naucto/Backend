import { User } from '@prisma/client';
import request from 'supertest';

import { describeWithDatabase } from '../twins/twin-app';
import { useSignInWorld } from './sign-in-world';

const REFUSED = { statusCode: 403, code: 'REAUTHENTICATION_REQUIRED', methods: ['password'] };

describeWithDatabase('a change that asks who one is again', () => {
  const { app, http, sessionOf, account } = useSignInWorld();

  describe('another handle', () => {
    const edit = async (user: User, body: object, minutesAgo: number): Promise<request.Response> =>
      http()
        .patch('/users/profile')
        .set('Authorization', await sessionOf(user, minutesAgo))
        .send(body);
    const read = (user: User): Promise<User> =>
      app().prisma.user.findUniqueOrThrow({ where: { id: user.id } });

    it('is refused in an old session, with all that came with it', async () => {
      const user = await account();

      const response = await edit(user, { username: 'louis', nickname: 'Louis' }, 16);

      expect(response.body).toMatchObject(REFUSED);
      await expect(read(user)).resolves.toMatchObject({ username: 'ada', nickname: null });
    });

    it('is taken in a recent one', async () => {
      const user = await account();

      expect((await edit(user, { username: 'louis' }, 1)).status).toBe(200);
      await expect(read(user)).resolves.toMatchObject({ username: 'louis' });
    });

    it.each([
      ['the handle they already have', { username: 'ada', nickname: 'Ada L.' }],
      ['the rest of the profile', { nickname: 'Ada L.', description: 'Hello', colour: 'JADE' }],
    ])('asks nothing for %s', async (_case, body) => {
      const user = await account();

      expect((await edit(user, body, 60)).status).toBe(200);
      await expect(read(user)).resolves.toMatchObject({ nickname: 'Ada L.' });
    });
  });

  describe('deleting a project', () => {
    const project = async (user: User): Promise<string> =>
      (
        await app().prisma.project.create({
          data: { name: 'Game', shortDesc: 'A game', userId: user.id },
        })
      ).id;
    const remove = async (user: User, id: string, minutesAgo: number): Promise<request.Response> =>
      http()
        .delete(`/projects/${id}`)
        .set('Authorization', await sessionOf(user, minutesAgo));

    it.each([
      ['refused in an old session', 16, 403, 1],
      ['done in a recent one', 1, 204, 0],
    ])('is %s', async (_case, minutesAgo, status, left) => {
      const user = await account();

      const response = await remove(user, await project(user), minutesAgo);

      expect(response.status).toBe(status);
      await expect(app().prisma.project.count()).resolves.toBe(left);
    });

    it('stays its owner’s to do, however recent the session of another', async () => {
      const id = await project(await account());
      const eve = await account({ email: 'eve@example.com', username: 'eve' });

      expect((await remove(eve, id, 1)).status).toBe(403);
      await expect(app().prisma.project.count()).resolves.toBe(1);
    });
  });

  describe('connecting an assistant', () => {
    const CODE = 'ACDE-FGHJ';
    const answered = async (user: User, verb: string, minutesAgo: number): Promise<number> => {
      const session = await sessionOf(user, minutesAgo);
      return (await http().post(`/ai/device/${CODE}/${verb}`).set('Authorization', session)).status;
    };
    const approval = async (): Promise<boolean | null> =>
      (await app().prisma.aiDeviceCode.findUniqueOrThrow({ where: { userCode: CODE } })).approved;

    beforeEach(async () => {
      await app().prisma.aiDeviceCode.create({
        data: {
          deviceCodeHash: 'hash',
          userCode: CODE,
          clientName: 'Assistant',
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    });

    it('is refused in an old session, and the code waits', async () => {
      const user = await account();

      await expect(answered(user, 'approve', 16)).resolves.toBe(403);
      await expect(approval()).resolves.toBeNull();

      await expect(answered(user, 'approve', 1)).resolves.toBe(204);
      await expect(approval()).resolves.toBe(true);
    });

    it('is turned down without being asked anything', async () => {
      await expect(answered(await account(), 'deny', 60)).resolves.toBe(204);
      await expect(approval()).resolves.toBe(false);
    });
  });
});
