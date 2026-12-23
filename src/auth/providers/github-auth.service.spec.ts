import {
  BadGatewayException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import { withEnv } from '../../../test/env';
import { GithubAuthService } from './github-auth.service';

const FULL_CONFIG = {
  GITHUB_CLIENT_ID: 'client-id',
  GITHUB_CLIENT_SECRET: 'client-secret',
};

describe('GithubAuthService', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('disables itself (no throw) when configuration is missing', async () => {
    withEnv({ GITHUB_CLIENT_ID: undefined, GITHUB_CLIENT_SECRET: undefined });
    const service = new GithubAuthService();

    expect(service.isAvailable).toBe(false);
    await expect(service.authenticate('code')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('is available when fully configured', () => {
    withEnv(FULL_CONFIG);
    expect(new GithubAuthService().isAvailable).toBe(true);
  });

  /** GitHub answering a code, a profile and the addresses of the account, in that order. */
  const signIn = async (profile: object, emails: object[]): Promise<unknown> => {
    withEnv(FULL_CONFIG);
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'at' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => profile })
      .mockResolvedValueOnce({ ok: true, json: async () => emails }) as unknown as typeof fetch;

    return new GithubAuthService().authenticate('code');
  };

  const profile = { id: 42, login: 'ada', name: 'Ada', email: 'public@example.com' };

  it('knows the account by its number, and takes its primary address over its public one', async () => {
    await expect(
      signIn(profile, [
        { email: 'public@example.com', primary: false, verified: true },
        { email: 'ada@example.com', primary: true, verified: true },
      ]),
    ).resolves.toEqual({
      subject: '42',
      label: 'ada',
      email: 'ada@example.com',
      vouched: true,
      name: 'Ada',
    });
  });

  it('does not vouch for a primary address GitHub has not verified', async () => {
    await expect(
      signIn(profile, [
        { email: 'ada@example.com', primary: true, verified: false },
        { email: 'other@example.com', primary: false, verified: true },
      ]),
    ).resolves.toMatchObject({ email: 'ada@example.com', vouched: false });
  });

  it('answers no address when the account shows none', async () => {
    await expect(signIn(profile, [])).resolves.toMatchObject({ email: null, vouched: false });
  });

  it('refuses a profile without its number, which is all a link goes by', async () => {
    await expect(signIn({ login: 'ada', name: null }, [])).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('answers 503, not 401, when the provider cannot be reached', async () => {
    withEnv(FULL_CONFIG);
    const service = new GithubAuthService();
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;

    await expect(service.authenticate('code')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('answers 502 when the provider replies with something that is not JSON', async () => {
    withEnv(FULL_CONFIG);
    const service = new GithubAuthService();
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: async () => {
        throw new SyntaxError("Unexpected token '<'");
      },
    }) as unknown as typeof fetch;

    await expect(service.authenticate('code')).rejects.toBeInstanceOf(BadGatewayException);
  });
});
