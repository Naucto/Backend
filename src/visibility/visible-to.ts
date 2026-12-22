import { Prisma } from '@prisma/client';

/**
 * What of a person is looked at.
 *
 * - `person`: that they are there at all, by name, in a list, in a count or behind a message. One-way:
 *   whoever blocks stops seeing the other, who goes on seeing them and is told nothing.
 * - `activity`: what they are doing or lately did (online, playing, hosting). Both ways: a block by
 *   either side hides each from the other, so whoever cannot see it does not show their own either.
 */
export type Sight = 'person' | 'activity';

/** Who looks at whom, and at what. `viewerId` is null for a reader without an account. */
export interface Look {
  viewerId: string | null;
  personId: string;
  sight: Sight;
}

/** One person looking at another, for a reader that shows several to several at once. */
export interface Pair {
  viewerId: string;
  personId: string;
}

/**
 * The rule of who may see whom, and the only file that says which blocks count: the people
 * `viewerId` may see, as a condition on `User`. It goes on any relation that leads to a person (`author`, `host`,
 * `userA`), so the database leaves the others out before a page is cut or a count made, and no
 * query is added.
 *
 * It only takes people away. A reader that shows an activity to friends still asks for the
 * friendship.
 */
export function visibleTo(viewerId: string | null, sight: Sight): Prisma.UserWhereInput {
  if (viewerId === null) {
    return {};
  }

  return {
    blocksReceived: { none: { blockerId: viewerId } },
    ...(sight === 'activity' ? { blocksMade: { none: { blockedId: viewerId } } } : {}),
  };
}

/**
 * The same rule for `'activity'`, read from the blocks: those that hide one of these people from
 * the viewer, or the viewer from them. For a reader of the past, who needs to know since when.
 */
export function hidingActivityOf(
  viewerId: string,
  personIds: string[],
): Prisma.UserBlockWhereInput {
  return {
    OR: [
      { blockerId: viewerId, blockedId: { in: personIds } },
      { blockerId: { in: personIds }, blockedId: viewerId },
    ],
  };
}

/** The same rule for `'person'`, read from the blocks: those that hide one of these pairs. */
export function hidingAnyOf(pairs: Pair[]): Prisma.UserBlockWhereInput {
  return {
    OR: pairs.map(({ viewerId, personId }) => ({ blockerId: viewerId, blockedId: personId })),
  };
}

/** The same rule for a raw query, on the column that holds the id of the person. */
export function visibleToSql(
  viewerId: string | null,
  sight: Sight,
  personId: Prisma.Sql,
): Prisma.Sql {
  if (viewerId === null) {
    return Prisma.sql`TRUE`;
  }

  const blocked = Prisma.sql`("blockerId" = ${viewerId}::uuid AND "blockedId" = ${personId})`;
  const blockedBack = Prisma.sql`("blockerId" = ${personId} AND "blockedId" = ${viewerId}::uuid)`;

  return Prisma.sql`NOT EXISTS (SELECT 1 FROM "UserBlock" WHERE ${
    sight === 'activity' ? Prisma.sql`${blocked} OR ${blockedBack}` : blocked
  })`;
}
