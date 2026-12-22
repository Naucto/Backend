import { Prisma } from '@prisma/client';

import { visibleTo } from './visible-to';

/**
 * The projects someone works on, as far as they know: those they were added to by an owner they
 * see. Someone they blocked may still add them, and is answered as ever, but it gives them nothing:
 * neither a project in their lists, nor a way into it, until they unblock.
 */
export function worksOn(userId: string): Prisma.ProjectWhereInput {
  return {
    collaborators: { some: { id: userId } },
    creator: visibleTo(userId, 'person'),
  };
}

/**
 * The projects that count `memberId` among their authors for this reader. Whoever works on one sees
 * everybody who was added to it. Anybody else, the member included, sees those `worksOn` allows, so
 * nobody is made the author of a game by someone they blocked.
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
