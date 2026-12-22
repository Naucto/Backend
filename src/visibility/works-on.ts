import { Prisma } from '@prisma/client';

/**
 * The projects someone works on, as far as they know. A block leaves alone those the two already
 * share, whoever owns them. Someone they blocked may still add them to another, and is answered as
 * ever, but it gives them nothing: neither a project in their lists, nor a way into it, until they
 * unblock. It is shared from then on, and a later block leaves it alone.
 */
export function worksOn(userId: string): Prisma.ProjectWhereInput {
  return {
    collaborators: { some: { id: userId } },
    addedWhileBlocked: { none: { blockerId: userId } },
  };
}

/**
 * The projects that count `memberId` among their authors for this reader. Whoever works on one sees
 * everybody who was added to it. Anybody else, the member included, sees those `worksOn` allows, so
 * nobody is made the author of a game by someone they had blocked.
 */
export function creditedTo(memberId: string, viewerId: string | null): Prisma.ProjectWhereInput {
  if (viewerId === null || viewerId === memberId) {
    return worksOn(memberId);
  }

  return {
    OR: [
      worksOn(memberId),
      { AND: [{ collaborators: { some: { id: memberId } } }, worksOn(viewerId)] },
    ],
  };
}
