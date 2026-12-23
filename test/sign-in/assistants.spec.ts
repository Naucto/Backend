import { User } from '@prisma/client';
import request from 'supertest';

import { describeWithDatabase } from '../twins/twin-app';
import { useSignInWorld } from './sign-in-world';

const DEVICE_CODE = 'urn:ietf:params:oauth:grant-type:device_code';

interface Tokens {
  access_token: string;
  refresh_token: string;
}

describeWithDatabase('disconnecting every assistant', () => {
  const { app, http, sessionOf, account } = useSignInWorld();

  /** What an assistant waits with, once the person approved it. */
  const approved = async (user: User): Promise<string> => {
    const { body } = await http().post('/ai/oauth/device').send({}).expect(200);
    await http()
      .post(`/ai/device/${body.user_code}/approve`)
      .set('Authorization', await sessionOf(user, 1))
      .expect(204);
    return body.device_code as string;
  };
  const exchange = (device_code: string): request.Test =>
    http().post('/ai/oauth/token').send({ grant_type: DEVICE_CODE, device_code });
  const connected = async (user: User): Promise<Tokens> =>
    (await exchange(await approved(user)).expect(200)).body as Tokens;
  const disconnectAll = async (user: User, minutesAgo = 60): Promise<request.Response> =>
    http()
      .delete('/ai/grants')
      .set('Authorization', await sessionOf(user, minutesAgo));
  const renewal = ({ refresh_token }: Tokens): request.Test =>
    http().post('/ai/oauth/token').send({ grant_type: 'refresh_token', refresh_token });
  const reach = async ({ access_token }: Tokens): Promise<number> =>
    (await http().get('/ai/mcp/projects').set('Authorization', `Bearer ${access_token}`)).status;

  it('cuts off all of them at once, without asking who one is again', async () => {
    const user = await account();
    const assistants = [await connected(user), await connected(user)];
    await expect(reach(assistants[0]!)).resolves.toBe(200);

    expect((await disconnectAll(user)).status).toBe(204);

    for (const assistant of assistants) {
      await expect(reach(assistant)).resolves.toBe(401);
      await renewal(assistant).expect(400);
    }
    const { body } = await http()
      .get('/ai/grants')
      .set('Authorization', await sessionOf(user, 60))
      .expect(200);
    expect(body).toEqual([]);
  });

  it('spends an approval nobody came for, and leaves a code still waiting for one', async () => {
    const user = await account();
    const deviceCode = await approved(user);
    const { body: waiting } = await http().post('/ai/oauth/device').send({}).expect(200);

    await disconnectAll(user);

    await exchange(deviceCode).expect(400);
    await expect(app().prisma.aiGrant.count()).resolves.toBe(0);
    await http()
      .get(`/ai/device/${waiting.user_code}`)
      .set('Authorization', await sessionOf(user, 60))
      .expect(200);
  });

  it('hands tokens once for a code exchanged twice at the same moment', async () => {
    const deviceCode = await approved(await account());

    const responses = await Promise.all([exchange(deviceCode), exchange(deviceCode)]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    await expect(app().prisma.aiGrant.count()).resolves.toBe(1);
  });

  it("touches nobody else's, and has nothing to say when there is none", async () => {
    const eve = await account({ email: 'eve@example.com', username: 'eve' });
    const theirs = await connected(eve);
    const pending = await approved(eve);

    expect((await disconnectAll(await account())).status).toBe(204);

    await expect(reach(theirs)).resolves.toBe(200);
    await exchange(pending).expect(200);
  });

  it('leaves one to be disconnected alone', async () => {
    const user = await account();
    const [first, second] = [await connected(user), await connected(user)];
    const { id } = await app().prisma.aiGrant.findFirstOrThrow({ orderBy: { createdAt: 'asc' } });

    await http()
      .delete(`/ai/grants/${id}`)
      .set('Authorization', await sessionOf(user, 60))
      .expect(204);

    await expect(reach(first)).resolves.toBe(401);
    await expect(reach(second)).resolves.toBe(200);
  });

  it('is not what signing out the other devices does', async () => {
    const user = await account();
    const assistant = await connected(user);

    await http()
      .post('/auth/logout/others')
      .set('Authorization', await sessionOf(user, 60))
      .expect(204);

    await expect(reach(assistant)).resolves.toBe(200);
  });
});
