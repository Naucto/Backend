import { UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';

import { uuidOf } from '../../../test/uuid';
import { PrismaService } from '../../prisma/prisma.service';
import { RecentAuthentication, recentFor } from './recent-authentication';

const minutesAgo = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);

describe('recentFor', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-12-23T14:10:00Z')));
  afterEach(() => jest.useRealTimers());

  it.each([
    [0, 900],
    [5, 600],
    [15, 0],
    [60, 0],
  ])('leaves an authentication %d minutes old %d seconds', (minutes, seconds) => {
    expect(recentFor(minutesAgo(minutes))).toBe(seconds);
  });

  it('counts one that was never recorded as too old', () => {
    expect(recentFor(null)).toBe(0);
  });
});

describe('RecentAuthentication', () => {
  const findUniqueOrThrow = jest.fn();
  const findFirst = jest.fn();
  const recent = new RecentAuthentication({
    user: { findUniqueOrThrow },
    refreshToken: { findFirst },
  } as unknown as PrismaService);
  const SESSION = uuidOf(9);
  const refusal = { status: 403, response: { code: 'REAUTHENTICATION_REQUIRED' } };

  beforeEach(() => {
    findFirst.mockReset();
    findUniqueOrThrow.mockReset().mockResolvedValue({ password: 'hash', linkedAccounts: [] });
  });

  it('lets through a session proven recently, and says when', async () => {
    const authenticatedAt = minutesAgo(14);
    findFirst.mockResolvedValue({ authenticatedAt });

    await expect(recent.require(uuidOf(1), SESSION)).resolves.toBe(authenticatedAt);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: SESSION, userId: uuidOf(1), expiresAt: { gt: expect.any(Date) } },
      }),
    );
  });

  it('refuses a session that is no longer open', async () => {
    findFirst.mockResolvedValue(null);

    await expect(recent.require(uuidOf(1), SESSION)).rejects.toMatchObject(refusal);
  });

  it('refuses a token that names none, and looks for none', async () => {
    await expect(recent.require(uuidOf(1), undefined)).rejects.toMatchObject(refusal);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['a password', 'hash', [], ['password']],
    [
      'outside accounts, each provider once',
      null,
      ['github', 'google', 'google'],
      ['google', 'github'],
    ],
    ['both', 'hash', ['microsoft'], ['password', 'microsoft']],
    ['neither, made before links were recorded', null, [], ['google', 'github']],
  ])(
    'refuses an old one, naming what the account can prove itself with: %s',
    async (_case, password, providers, methods) => {
      findUniqueOrThrow.mockResolvedValue({
        password,
        linkedAccounts: providers.map((provider) => ({ provider })),
      });

      findFirst.mockResolvedValue({ authenticatedAt: minutesAgo(16) });

      await expect(recent.require(uuidOf(1), SESSION)).rejects.toMatchObject({
        status: 403,
        response: { code: 'REAUTHENTICATION_REQUIRED', methods },
      });
    },
  );

  describe('or the password sent along', () => {
    const account = { id: uuidOf(1), password: bcrypt.hashSync('right', 4) };

    it('takes the right one in place of a recent session, and as a new proof', async () => {
      const provenAt = await recent.requireOrPassword(account, {
        password: 'right',
      });

      expect(recentFor(provenAt)).toBeGreaterThan(890);
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('refuses a wrong one, however recent the session', async () => {
      await expect(
        recent.requireOrPassword(account, { password: 'wrong', sessionId: SESSION }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('takes a recent session without one, and leaves the proof its age', async () => {
      const authenticatedAt = minutesAgo(10);
      findFirst.mockResolvedValue({ authenticatedAt });

      await expect(recent.requireOrPassword(account, { sessionId: SESSION })).resolves.toBe(
        authenticatedAt,
      );
    });

    it('refuses an old session without one', async () => {
      findFirst.mockResolvedValue({ authenticatedAt: minutesAgo(16) });

      await expect(recent.requireOrPassword(account, { sessionId: SESSION })).rejects.toMatchObject(
        refusal,
      );
    });

    it('is not taken for an account that has none', async () => {
      await expect(
        recent.requireOrPassword({ ...account, password: null }, { password: 'anything' }),
      ).rejects.toMatchObject(refusal);
    });
  });
});
