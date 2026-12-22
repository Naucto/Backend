import { GameSessionVisibility, Prisma } from '@prisma/client';

import { visibleTo } from '../../visibility/visible-to';

/** Who, outside a session, it is open to. */
export type SessionAudience = 'everyone' | 'host-friends' | 'code-holders';

/** Every visibility names its audience, so a new one cannot be added without deciding who it admits. */
export const SESSION_AUDIENCE: Record<GameSessionVisibility, SessionAudience> = {
  [GameSessionVisibility.PUBLIC]: 'everyone',
  [GameSessionVisibility.FRIENDS_ONLY]: 'host-friends',
  [GameSessionVisibility.INVITE_CODE]: 'code-holders',
};

/**
 * The sessions that are there for someone at all: a session is something its host does, so one whose
 * host they may not see has ended as far as they can tell. Whoever holds a seat keeps it, since a
 * session two people are in outlives a block between them.
 *
 * For a session reached by its id or its code. A list asks `visibleTo` of the host instead: showing
 * someone a session they still have a seat in would say that its host is there.
 */
export function sessionsReachableBy(userId: string): Prisma.GameSessionWhereInput {
  return {
    OR: [{ host: visibleTo(userId, 'activity') }, { otherUsers: { some: { id: userId } } }],
  };
}

/**
 * Whether a session is listed to a viewer. A code-only session never is, not even to its members: it
 * is reached by its code. Fetching one by id is also open to its members, whatever its audience.
 */
export function isListedTo(
  visibility: GameSessionVisibility,
  viewer: { isMember: boolean; isHostFriend: boolean },
): boolean {
  switch (SESSION_AUDIENCE[visibility]) {
    case 'everyone':
      return true;
    case 'host-friends':
      return viewer.isMember || viewer.isHostFriend;
    case 'code-holders':
      return false;
  }
}

/** Whether someone outside the session may take a seat in it. */
export function canJoin(
  visibility: GameSessionVisibility,
  joiner: { isHostFriend: boolean; holdsCode: boolean },
): boolean {
  switch (SESSION_AUDIENCE[visibility]) {
    case 'everyone':
      return true;
    case 'host-friends':
      return joiner.isHostFriend;
    case 'code-holders':
      return joiner.holdsCode;
  }
}
