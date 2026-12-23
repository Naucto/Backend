import { Prisma, User } from '@prisma/client';

/**
 * The account as it stands once nobody else can change it, until the transaction ends, or null once
 * it is erased. What a sign-in reads of an account decides who gets in, so it may not be read before
 * a reset, a deletion or another sign-in that is changing it has committed.
 */
export async function holdAccount(
  where: { id: string } | { email: string },
  tx: Prisma.TransactionClient,
): Promise<User | null> {
  const found = await tx.user.findUnique({ where, select: { id: true } });
  if (!found) {
    return null;
  }
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${found.id}::uuid FOR UPDATE`;
  return tx.user.findFirst({ where: { ...where, deletedAt: null } });
}
