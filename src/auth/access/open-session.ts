import { Prisma } from '@prisma/client';

/**
 * The account of a token whose session is still open, as a condition of the read that finds it. A
 * token outlives its session by up to its own lifetime, and a device signed out has to be out at
 * once. One issued before tokens named their session is taken for the time it has left.
 */
export const inOpenSession = (
  sessionId: string | undefined,
): Pick<Prisma.UserWhereInput, 'refreshTokens'> =>
  sessionId === undefined
    ? {}
    : { refreshTokens: { some: { id: sessionId, expiresAt: { gt: new Date() } } } };
