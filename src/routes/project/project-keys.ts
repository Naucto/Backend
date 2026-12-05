/**
 * Where a project's objects sit in the bucket. Every reader, writer and sweeper of project content
 * goes through these, so a key that changes here changes everywhere at once.
 */
export const projectKeys = {
  /** The published game, at one key for the life of the project. */
  release: (projectId: string): string => `release/${projectId}`,

  /** One autosave slot; `slot` is the millisecond the slot was opened. */
  save: (projectId: string, slot: string): string => `save/${projectId}/${slot}`,
  saves: (projectId: string): string => `save/${projectId}/`,

  /** One named version. */
  checkpoint: (projectId: string, name: string): string => `checkpoint/${projectId}/${name}`,
  checkpoints: (projectId: string): string => `checkpoint/${projectId}/`,

  cover: (projectId: string): string => `projects/${projectId}/image`,

  /**
   * One state of the assistant's workspace, its draft or its base. Each write gets keys of its own,
   * so two writers racing on one revision never overwrite each other's blob before one of them wins.
   */
  aiState: (projectId: string, part: 'draft' | 'base', write: string): string =>
    `ai/${projectId}/${part}/${write}`,
  aiStates: (projectId: string): string => `ai/${projectId}/`,

  /** The short gameplay video, at one key whatever its container. */
  clip: (projectId: string): string => `projects/${projectId}/clip`,

  /**
   * Where the release, the cover and the clip of a game sit while moderation withholds it. Never
   * made public-read, so the edge stops serving them the moment they are moved here.
   */
  withheldRelease: (projectId: string): string => `withheld/${projectId}/release`,
  withheldCover: (projectId: string): string => `withheld/${projectId}/cover`,
  withheldClip: (projectId: string): string => `withheld/${projectId}/clip`,

  /**
   * Everything the project owns in the bucket, as single keys and as prefixes to list. A new kind
   * of object belongs here too, or deleting the project leaves it behind.
   */
  owned: (projectId: string): { keys: string[]; prefixes: string[] } => ({
    keys: [
      projectKeys.release(projectId),
      projectKeys.cover(projectId),
      projectKeys.clip(projectId),
      projectKeys.withheldRelease(projectId),
      projectKeys.withheldCover(projectId),
      projectKeys.withheldClip(projectId),
    ],
    prefixes: [
      projectKeys.checkpoints(projectId),
      projectKeys.saves(projectId),
      projectKeys.aiStates(projectId),
    ],
  }),
};
