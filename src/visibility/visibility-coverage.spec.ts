import {
  callersOfBlocks,
  filesNamingBlocks,
  lookupsOfMember,
  PersonReader,
  personReaders,
} from '../../test/person-readers';

/** Where everything is staff's, who see everyone whatever they blocked, or a notice staff sends. */
const STAFF_FILES = [
  'routes/admin/',
  'routes/moderation/',
  'routes/reports/admin-reports.service.ts',
  'routes/analytics/analytics-query.service.ts',
];

/** Readers that show nobody to anybody, or show the same people to every reader, by reason. */
const DOES_NOT_ASK: Record<string, string[]> = {
  'reads the account that asks, or one named by a token, a guard or a job, and shows it to no other':
    [
      'AiService.exchangeDevice',
      'AnalyticsFactService.record',
      'AnalyticsSamplerService.sample',
      'AuthService.changePassword',
      'AuthService.refreshToken',
      'AuthService.resetPassword',
      'BlocksService.block',
      'NotificationsController.sendTestNotification',
      'NotificationsService.isActiveUser',
      'NotificationsService.mailNotification',
      'ProjectCreatorGuard.canActivate',
      'UserService.findAll',
      'UserService.findByEmail',
      'UserService.findOne',
      'UserService.getMe',
      'UserService.getUserRole',
      'UserService.updateMyProfile',
    ],
  'erases an account and what ties others to it': [
    'AccountDeletionService.deleteAccount',
    'AccountDeletionService.purgeAndAnonymise',
  ],
  'ends a friendship, which either side may do whatever the other blocked': [
    'FriendsService.remove',
  ],
  'lists the people somebody blocked, to them alone': ['BlocksService.list'],
  'takes back what whoever blocks had asked of the other': ['FriendsService.onPersonBlocked'],
  'hands who caused it to the bell, which asks for whoever it belongs to': [
    'FriendsService.notify',
    'NotificationsService.notifyBestEffort',
    'ProjectService.notify',
    'ProjectService.onPersonBlocked',
    'ProjectService.removeCollaborator',
  ],
  'finds the account somebody names, or reads among those its caller asked about': [
    'FriendsService.playedGamesOf',
    'FriendsService.resolveTarget',
    'ProjectService.findUserByIdentifier',
  ],
  'derives what one person is doing; who is told is decided where it is sent': [
    'MultiplayerService.hostedSession',
    'PresenceService.building',
    'PresenceService.declared',
    'PresenceService.derive',
  ],
  'opens a profile by its address, which a block leaves reachable: it is where one unblocks': [
    'HubService.fetchUserTotals',
    'UserService.findPublicProfile',
    'UserService.findPublicProfileByUsername',
  ],
  'opens a game or a collection by its address, or acts on it, which a block leaves possible': [
    'CollectionsService.addGame',
    'CollectionsService.requireReadable',
    'CollectionsService.update',
    'HubService.fetchRelease',
    'HubService.fork',
    'HubService.requirePublished',
    'PublishedReleasesService.isPublished',
  ],
  "lists the reader's own, and hands what others made to one that asks": [
    'CollectionsService.create',
    'CollectionsService.listMine',
  ],
  'shows an account what is recorded about it, and to no other but staff': [
    'UserAnalyticsService.playedGames',
  ],
  'works something out for everyone alike, or under the condition its caller gives it': [
    'HubService.discussedIds',
    'HubSnapshotService.readCandidates',
    'HubSnapshotService.readSignals',
    'PublishStateRepair.run',
    'PublishedReleasesService.reload',
    'ShareService.gamesSitemap',
  ],
  'shows a project to those who work on it, each other included': [
    'ProjectContentService.import',
    'ProjectService.addCollaborator',
    'ProjectService.create',
    'ProjectService.findAll',
    'ProjectService.findOne',
    'WorkSessionService.electHost',
    'WorkSessionService.evictEverywhere',
    'WorkSessionService.getInfo',
    'WorkSessionService.join',
    'WorkSessionService.requireSession',
    'WorkSessionService.sweepAbandoned',
  ],
  'hands on what another reader was answered, which asks': ['MultiplayerService.roster'],
  "runs a session, or changes the caller's own": [
    'MultiplayerAccountingService.classifyAtFirstConnection',
    'MultiplayerService._applyHostPolicy',
    'MultiplayerService._seatOf',
    'MultiplayerService.create',
    'MultiplayerService.endSessionsOfProject',
    'MultiplayerService.reapStaleSessions',
    'MultiplayerService.removeAccount',
  ],
  "changes the author's own comment": [
    'ProjectCommentService.createComment',
    'ProjectCommentService.deleteComment',
    'ProjectCommentService.updateComment',
  ],
};

/**
 * Readers that still show one person to another without the rule, or with only a part of it. It
 * only gets shorter: nothing may let an account block while one is left.
 */
const STILL_TO_ASK: Record<string, string[]> = {};

const listed = (lists: Record<string, string[]>): string[] => Object.values(lists).flat();

const forgotten = (readers: PersonReader[]): string =>
  `${readers
    .map((reader) => `  ${reader.name} (src/${reader.file}) reads ${reader.reads.join(', ')}`)
    .join('\n')}

This shows, names, counts or connects people without asking who may see whom, so someone who was
blocked would still be seen there, or could tell that they were.

Read "Who sees whom" in AGENTS.md, then:
  1. ask the rule of src/visibility: visibleTo(viewerId, 'person' | 'activity') in the query, or
     VisibilityService when the ids are already in hand;
  2. add what the person blocked would try to test/twins/scripts, so the twin runs prove they
     cannot tell.
If it shows nobody to anybody, list it under its reason in DOES_NOT_ASK, in
src/visibility/visibility-coverage.spec.ts, and say so in the pull request.`;

describe('who sees whom', () => {
  const readers = personReaders();
  const isStaff = (reader: PersonReader): boolean =>
    STAFF_FILES.some((path) => reader.file.startsWith(path));

  it('is asked by every reader of people, friendships, presence, sessions, comments and games', () => {
    const known = new Set([...listed(DOES_NOT_ASK), ...listed(STILL_TO_ASK)]);
    const silent = readers.filter(
      (reader) => !reader.asks && !isStaff(reader) && !known.has(reader.name),
    );

    if (silent.length > 0) {
      throw new Error(forgotten(silent));
    }
    expect(readers.filter((reader) => reader.asks)).not.toEqual([]);
  });

  it('has no reader listed that is gone, or that asks after all', () => {
    const names = new Set(readers.map((reader) => reader.name));
    const asking = new Set(readers.filter((reader) => reader.asks).map((reader) => reader.name));

    expect(listed(STILL_TO_ASK).filter((name) => !names.has(name))).toEqual([]);
    expect(listed(DOES_NOT_ASK).filter((name) => !names.has(name) || asking.has(name))).toEqual([]);
  });

  // A reader with a condition of its own would miss the next change of the rule.
  it('is decided in one place: nothing else reads a block', () => {
    expect(filesNamingBlocks()).toEqual([
      'routes/user/account-deletion.service.ts',
      'visibility/blocks.service.ts',
      'visibility/visibility.service.ts',
      'visibility/visible-to.ts',
    ]);
  });

  // Someone they blocked may have added them: only `worksOn` says which projects are theirs.
  it('decides what a person works on, wherever it is asked', () => {
    expect(lookupsOfMember()).toEqual([
      // Whom a host may invite: their bell decides whether they hear of it.
      'MultiplayerService.invite',
      // Whether someone was added, said to the owner who adds or removes them.
      'ProjectService.addCollaborator',
      // The projects of one that the other is on, for a block to take them off.
      'ProjectService.onPersonBlocked',
      'ProjectService.removeCollaborator',
      // Shuts someone out of every room, which gives them nothing.
      'WorkSessionService.evictEverywhere',
      'creditedTo',
      'worksOn',
    ]);
  });

  it('is asked everywhere before anyone can block', () => {
    if (listed(STILL_TO_ASK).length > 0) {
      expect(callersOfBlocks()).toEqual([]);
    }
  });
});
