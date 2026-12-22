export const ACTIVITY_CHANGED = 'activity.changed';

export class ActivityChangedEvent {
  constructor(readonly userId: string) {}
}

export const FRIENDSHIP_CHANGED = 'friendship.changed';

export class FriendshipChangedEvent {
  constructor(
    readonly userId: string,
    readonly otherId: string,
  ) {}
}

export const PERSON_BLOCKED = 'person.blocked';

/**
 * Someone blocks another, whether or not the other already blocked them. `SIGHT_CHANGED` is silent
 * then, so what hangs on it alone would tell whoever blocks back that they were blocked.
 */
export class PersonBlockedEvent {
  constructor(
    readonly blockerId: string,
    readonly blockedId: string,
  ) {}
}

export const SIGHT_CHANGED = 'sight.changed';

/** Two people stop or start again seeing what the other does, by a block between them. */
export class SightChangedEvent {
  constructor(
    readonly blockerId: string,
    readonly blockedId: string,
    readonly visible: boolean,
  ) {}
}

export const PROJECT_CHANGED = 'project.changed';

export class ProjectChangedEvent {
  constructor(readonly projectId: string) {}
}
