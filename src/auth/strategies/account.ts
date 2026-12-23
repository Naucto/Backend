import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { User } from '@prisma/client';

import { UserService } from '../../routes/user/user.service';

/**
 * The account a verified token speaks for, as a request carries it: without its password hash or
 * its player number, which only a game table hands out. A token can outlive its account, and a
 * soft-deleted one keeps its row: both are a failure to authenticate, not a missing page. So is a
 * session that ended, for a token that names one.
 */
export async function accountOf(
  users: UserService,
  id: string,
  sessionId?: string,
): Promise<Omit<User, 'password' | 'playerNumber'>> {
  const {
    password: _password,
    playerNumber: _playerNumber,
    ...account
  } = await users.findOne(id, sessionId).catch((error: unknown) => {
    if (error instanceof NotFoundException) {
      throw new UnauthorizedException(
        sessionId === undefined ? 'Account not found' : 'This session has ended',
      );
    }
    throw error;
  });
  if (account.deletedAt) {
    throw new UnauthorizedException('Account deleted');
  }
  return account;
}
