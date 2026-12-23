import { Prisma } from '@prisma/client';

import { uuidOf } from '../../test/uuid';
import { PrismaService } from '../prisma/prisma.service';
import { UserService } from '../routes/user/user.service';
import { AccountMailService } from './account-mail.service';
import { HANDLE_MAX, HANDLE_MIN, HANDLE_PATTERN } from './handle-policy';
import { LinkedAccountsService } from './linked-accounts.service';

// What a sign-in decides is held against a real database, in test/sign-in/provider-sign-in.spec.ts.
describe('LinkedAccountsService', () => {
  const createOAuthUser = jest.fn();
  const service = new LinkedAccountsService(
    {} as PrismaService,
    { createOAuthUser } as unknown as UserService,
    {} as AccountMailService,
  );

  const mintedFrom = async (name: string, handleTaken: boolean): Promise<string> => {
    createOAuthUser.mockReset().mockResolvedValue({ id: uuidOf(5) });
    const tx = {
      user: {
        findUnique: async ({ where }: { where: { username?: string } }) =>
          where.username !== undefined && handleTaken ? { id: uuidOf(1) } : null,
      },
      linkedAccount: { findUnique: async () => null, create: jest.fn() },
      pendingLink: { deleteMany: jest.fn() },
    } as unknown as Prisma.TransactionClient;

    await service.accountFor(
      {
        provider: 'google',
        subject: '1',
        label: 'someone@example.com',
        email: 'someone@example.com',
        vouched: true,
        name,
      },
      tx,
    );
    return createOAuthUser.mock.calls[0][0].username as string;
  };

  it.each([
    ['Ada Lovelace', 'Ada_Lovelace'],
    ['José García', 'Jose_Garcia'],
    ['山田太郎', 'user'],
    ['AC/DC Fan', 'AC_DC_Fan'],
    ['Li', 'user'],
    ['A display name of thirty chars', 'A_display_name_of_'],
  ])('mints a handle the profile rule accepts from %s', async (name, expected) => {
    await expect(mintedFrom(name, false)).resolves.toBe(expected);

    const suffixed = await mintedFrom(name, true);
    expect(suffixed).toMatch(new RegExp(`^${expected}_[0-9a-f]{5}$`));
    expect(suffixed).toMatch(HANDLE_PATTERN);
    expect(suffixed.length).toBeGreaterThanOrEqual(HANDLE_MIN);
    expect(suffixed.length).toBeLessThanOrEqual(HANDLE_MAX);
  });
});
