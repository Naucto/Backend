import { describeWithDatabase } from '../twins/twin-app';
import { EMAIL, useSignInWorld } from './sign-in-world';

describeWithDatabase('asking for a link to choose a password', () => {
  const { http, account, mails } = useSignInWorld();

  it.each([
    ['resets the one there is', {}, 'Reset your password'],
    ['sets a first one', { password: null }, 'Set a password'],
  ])('%s, and only the mail says which', async (_case, columns, subject) => {
    await account(columns);

    const response = await http().post('/auth/forgot-password').send({ email: EMAIL });

    expect(response.status).toBe(204);
    expect(response.text).toBe('');
    expect(mails()).toHaveLength(1);
    expect(mails()[0]).toMatchObject({ to: EMAIL, subject });
    const token = /token=([\w-]+)/.exec(mails()[0]!.text)?.[1];
    await http()
      .post('/auth/reset-password')
      .send({ token, newPassword: 'Another-456' })
      .expect(201);
    await http().post('/auth/login').send({ email: EMAIL, password: 'Another-456' }).expect(201);
  });
});
