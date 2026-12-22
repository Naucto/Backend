import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService, JwtVerifyOptions } from '@nestjs/jwt';
import { Cron, CronExpression } from '@nestjs/schedule';
import { GameSession, GameSessionVisibility, Prisma, SessionJoinPolicy } from '@prisma/client';
import { randomBytes } from 'crypto';

import { ACTIVITY_CHANGED, ActivityChangedEvent } from '../../common/domain-events';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  isSerializationConflict,
  isUniqueViolation,
  PrismaService,
} from '../../prisma/prisma.service';
import { VisibilityService } from '../../visibility/visibility.service';
import { visibleTo } from '../../visibility/visible-to';
import { SyncedGameTableWebRTCServer } from '../../webrtc/server/webrtc.server.synced-game-table';
import {
  isSyncedGameTableTicketPayload,
  seatsForGuests,
  SYNCED_GAME_TABLE_TICKET_KIND,
  SyncedGameTableRole,
  SyncedGameTableTicket,
  SyncedGameTableTicketPayload,
} from '../../webrtc/server/webrtc.server.synced-game-table.ticket';
import { WebRTCService } from '../../webrtc/webrtc.service';
import { FriendsService } from '../friends/friends.service';
import { ProjectService } from '../project/project.service';
import { ProjectLook, PUBLISHED } from '../project/project-select';
import { CreateGameSessionDto } from './dto/create-game-session.dto';
import { GameSessionConnectionResponseDto } from './dto/game-session-connection.dto';
import { JOIN_CODE_LENGTH, SESSION_LIST_MAX } from './dto/game-session-limits';
import { SessionRosterResponseDto } from './dto/session-roster.dto';
import { UpdateGameSessionDto } from './dto/update-game-session.dto';
import { canJoin, isListedTo, SESSION_AUDIENCE, sessionsReachableBy } from './game-session-access';
import {
  MultiplayerForbiddenError,
  MultiplayerGameSessionNotFoundError,
  MultiplayerInvalidJoinCodeError,
  MultiplayerInvalidStateError,
  MultiplayerSessionFullError,
  MultiplayerUserAlreadyJoinedError,
  MultiplayerUserNotFoundError,
  MultiplayerUserNotInSessionError,
} from './multiplayer.error';
import { MultiplayerAccountingService } from './multiplayer-accounting.service';

const PLAYER_SELECT = { id: true, username: true, nickname: true, playerNumber: true } as const;

const SESSION_RELATIONS = {
  otherUsers: { select: PLAYER_SELECT },
  host: { select: PLAYER_SELECT },
  project: {
    select: {
      id: true,
      name: true,
      publishedName: true,
      iconUrl: true,
      coverVersion: true,
      clipVersion: true,
      diskColor: true,
      diskFinish: true,
      diskColor2: true,
      diskGradDir: true,
    },
  },
} as const;

export type GameSessionEx = Prisma.GameSessionGetPayload<{
  include: typeof SESSION_RELATIONS;
}>;

/** A session as one person is shown it: `otherUsers` leaves out whoever they may not see. */
export type SeenGameSession = GameSessionEx & {
  /** Seats taken, the host's included and those of players left unnamed. */
  seatsTaken: number;
};

const HOSTED_SESSION_SELECT = {
  sessionId: true,
  projectId: true,
  title: true,
  maxPlayers: true,
  visibility: true,
  project: { select: { publishedAt: true, hiddenAt: true, iconUrl: true, name: true } },
  _count: { select: { otherUsers: true } },
} as const;

/** The live session a user hosts, as someone who follows that user sees it. */
export type HostedSession = Omit<
  Prisma.GameSessionGetPayload<{ select: typeof HOSTED_SESSION_SELECT }>,
  '_count' | 'visibility'
> & {
  /** Seats taken, the host's included. */
  players: number;
  /** Whether a friend of the host may join without a code. */
  openToFriends: boolean;
};

/** Attempts at a write that collided (a lost race, a join code already taken) before giving up. */
export const MAX_DB_RETRIES = 5;

/** Who a connection seats, as its ticket says it. */
type Seat = Pick<SyncedGameTableTicket, 'playerNumber' | 'userId'>;

@Injectable()
export class MultiplayerService {
  private static readonly JOIN_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  private static readonly TICKET_TTL = '60s';
  private static readonly VISIBILITY_RANK: Record<GameSessionVisibility, number> = {
    [GameSessionVisibility.PUBLIC]: 0,
    [GameSessionVisibility.FRIENDS_ONLY]: 1,
    [GameSessionVisibility.INVITE_CODE]: 2,
  };
  private static readonly POLICY_FLOOR: Record<SessionJoinPolicy, GameSessionVisibility> = {
    [SessionJoinPolicy.ANYONE]: GameSessionVisibility.PUBLIC,
    [SessionJoinPolicy.FRIENDS]: GameSessionVisibility.FRIENDS_ONLY,
    [SessionJoinPolicy.CODE_ONLY]: GameSessionVisibility.INVITE_CODE,
  };
  // Backstop for sessions orphaned by an ungraceful server shutdown (the
  // heartbeat + host-disconnect hook handle the normal cases live).
  private static readonly MAX_SESSION_AGE_MS = 12 * 60 * 60 * 1000;

  private readonly _logger = new Logger(MultiplayerService.name);
  private readonly _syncServer: SyncedGameTableWebRTCServer;

  constructor(
    private readonly _webrtcService: WebRTCService,
    private readonly _projectService: ProjectService,
    private readonly _prismaService: PrismaService,
    private readonly _jwtService: JwtService,
    private readonly _friendsService: FriendsService,
    private readonly _notifications: NotificationsService,
    private readonly _accounting: MultiplayerAccountingService,
    private readonly _eventEmitter: EventEmitter2,
    private readonly _visibility: VisibilityService,
  ) {
    this._syncServer = new SyncedGameTableWebRTCServer(
      _webrtcService,
      'Multiplayer',
      (raw) => this._verifyTicket(raw),
      // The host leaving (reload/disconnect/ping timeout) ends the session: it is
      // the sole authority, and there is no promotion.
      (sessionId) => void this.endSession(sessionId),
      _accounting,
    );
  }

  async create(
    userId: string,
    dto: CreateGameSessionDto,
  ): Promise<GameSessionConnectionResponseDto> {
    const project = await this._projectService.findOne(dto.projectId);

    // Nobody plays a withheld game together, its collaborators included: a session is a way in.
    if (project.hiddenAt) {
      throw new MultiplayerForbiddenError('This game is unavailable');
    }

    if (
      !project.publishedAt &&
      project.creator.id !== userId &&
      !project.collaborators.some((collaborator) => collaborator.id === userId)
    ) {
      throw new MultiplayerForbiddenError('Only its collaborators can host an unpublished project');
    }

    // A host has one open session per project: hosting again, as an editor reload does, replaces the previous one.
    const existing = await this._prismaService.gameSession.findFirst({
      where: { hostId: userId, projectId: dto.projectId, endedAt: null },
    });
    if (existing) {
      await this.endSession(existing.sessionId);
      this._syncServer.closeRoom(existing.sessionId);
    }

    const visibility = await this._applyHostPolicy(userId, dto.visibility);

    const baseData = {
      hostId: userId,
      projectId: dto.projectId,
      title: dto.title,
      maxPlayers: dto.maxPlayers,
      visibility,
    };

    const created =
      visibility === GameSessionVisibility.INVITE_CODE
        ? await this._withFreshJoinCode((joinCode) =>
            this._prismaService.gameSession.create({
              data: { ...baseData, joinCode },
            }),
          )
        : await this._prismaService.gameSession.create({
            data: { ...baseData, joinCode: null },
          });

    await this._accounting.roomCreated(
      created.sessionId,
      created.projectId,
      dto.editorTest === true,
    );

    this._eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(userId));

    return this._buildConnection(created, await this._seatOf(userId), 'host');
  }

  /**
   * Open sessions the caller may see, the latest first, narrowed to those whose title or game name
   * contains `search`: one game's when a project is named, else the latest across the games on
   * the hub, without the rooms an editor opened to test. A withheld game lists none. A host the
   * caller may not see lists none to them, not even one the caller has a seat in: it would say
   * that the host is still there.
   */
  async list(
    projectId: string | undefined,
    userId: string,
    search?: string,
  ): Promise<SeenGameSession[]> {
    const term = search?.trim();
    const contains = { contains: term ?? '', mode: 'insensitive' } as const;

    const sessions = await this._prismaService.gameSession.findMany({
      include: SESSION_RELATIONS,
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      where: {
        endedAt: null,
        host: visibleTo(userId, 'activity'),
        ...(projectId === undefined
          ? { project: PUBLISHED }
          : { projectId, project: { hiddenAt: null } }),
        ...(term
          ? {
              OR: [
                { title: contains },
                { project: { publishedName: contains } },
                { project: { name: contains } },
              ],
            }
          : {}),
      },
    });

    const friendIds = new Set(await this._friendsService.friendIdsOf(userId, 'activity'));

    const listed = sessions.filter((session) =>
      isListedTo(session.visibility, {
        isMember: this._isMember(session, userId),
        isHostFriend: friendIds.has(session.hostId),
      }),
    );
    if (projectId !== undefined) {
      return this._asSeenBy(userId, listed);
    }

    const editorTests = await this._accounting.editorTests(
      listed.map((session) => session.sessionId),
    );

    return this._asSeenBy(
      userId,
      listed.filter((session) => !editorTests.has(session.sessionId)).slice(0, SESSION_LIST_MAX),
    );
  }

  // Live connected-player count (host + slaves) from the WebRTC room, so the
  // figure includes editor self-joins that aren't persisted as members.
  connectedPlayerCount(sessionId: string): number {
    return this._syncServer.connectedCount(sessionId);
  }

  /** How the game a session plays is drawn, from the session's own row. */
  lookOf(session: GameSessionEx): ProjectLook {
    return this._projectService.lookOf(session.project);
  }

  /** A session as someone who may see it does: its members, whoever it is listed to, and whoever holds its join code. */
  async get(sessionId: string, userId: string, joinCode?: string): Promise<SeenGameSession> {
    const session = await this._findSessionOrThrow(sessionId, userId);

    const visible =
      this._isMember(session, userId) ||
      (joinCode !== undefined && joinCode === session.joinCode) ||
      isListedTo(session.visibility, {
        isMember: false,
        isHostFriend: await this._friendsService.areFriends({
          viewerId: userId,
          personId: session.hostId,
          sight: 'activity',
        }),
      });

    const [seen] = visible ? await this._asSeenBy(userId, [session]) : [];

    // Not-found rather than forbidden, so a known UUID does not confirm that a hidden session exists.
    if (!seen) {
      throw new MultiplayerGameSessionNotFoundError(`No game session found for UUID ${sessionId}`);
    }

    return seen;
  }

  /** The live session the user hosts, the latest when there are several. */
  async hostedSession(hostId: string): Promise<HostedSession | null> {
    const hosted = await this._prismaService.gameSession.findFirst({
      where: { hostId, endedAt: null },
      orderBy: { startedAt: 'desc' },
      select: HOSTED_SESSION_SELECT,
    });

    if (!hosted) {
      return null;
    }

    const { _count, visibility, ...session } = hosted;

    return {
      ...session,
      players: _count.otherUsers + 1,
      openToFriends: canJoin(visibility, { isHostFriend: true, holdsCode: false }),
    };
  }

  /**
   * Who is in the session, host first. Reuses `get`, so the same visibility rule applies: a
   * non-member of a non-discoverable session gets a 404, not a roster.
   */
  async roster(sessionId: string, userId: string): Promise<SessionRosterResponseDto> {
    const session = await this.get(sessionId, userId);

    return {
      players: [
        {
          userId: session.host.id,
          username: session.host.username,
          nickname: session.host.nickname,
          host: true,
          playerId: session.host.playerNumber,
        },
        ...session.otherUsers.map((otherUser) => ({
          userId: otherUser.id,
          username: otherUser.username,
          nickname: otherUser.nickname,
          host: false,
          playerId: otherUser.playerNumber,
        })),
      ],
      maxPlayers: session.maxPlayers,
    };
  }

  /** Notifies the invitee that the host invited them to the session. */
  async invite(sessionId: string, hostId: string, inviteeId: string): Promise<void> {
    const session = await this._findSessionOrThrow(sessionId, hostId);

    this._assertHost(session, hostId);

    if (inviteeId === hostId) {
      return;
    }

    // Working on the same game is a tie that outlives a block, and an invitation from someone who
    // blocked the invitee would say that they are there.
    const invitee = await this._prismaService.user.findUnique({
      where: { id: inviteeId, AND: visibleTo(hostId, 'person') },
      select: { deletedAt: true },
    });

    if (!invitee || invitee.deletedAt) {
      throw new MultiplayerUserNotFoundError(`No user found for ID ${inviteeId}`);
    }

    // An invitation carries text the host wrote, so it only reaches someone the host has a tie with.
    const tied =
      (await this._friendsService.areFriends({
        viewerId: hostId,
        personId: inviteeId,
        sight: 'person',
      })) ||
      (await this._prismaService.project.count({
        where: {
          id: session.projectId,
          OR: [{ userId: inviteeId }, { collaborators: { some: { id: inviteeId } } }],
        },
      })) > 0;

    if (!tied) {
      throw new MultiplayerForbiddenError(
        'Only a friend or someone who works on the game can be invited',
      );
    }

    await this._notifications.createNotification({
      userId: inviteeId,
      actorId: hostId,
      title: session.title,
      message: `${session.host.nickname ?? session.host.username} invited you to play ${session.project.publishedName || session.project.name}`,
      type: 'INFO',
      kind: 'GENERIC',
      // The code is what turns the notification into a way in; without it the invitee can see
      // there is a session and still not reach it.
      data: {
        sessionId: session.sessionId,
        joinCode: session.joinCode ?? undefined,
        projectId: session.projectId,
      },
    });
  }

  async update(sessionId: string, userId: string, dto: UpdateGameSessionDto): Promise<GameSession> {
    const session = await this._findSessionOrThrow(sessionId, userId);

    this._assertHost(session, userId);

    const data: Prisma.GameSessionUpdateInput = {};
    let needsFreshJoinCode = false;

    if (dto.title !== undefined) {
      data.title = dto.title;
    }
    if (dto.maxPlayers !== undefined) {
      data.maxPlayers = dto.maxPlayers;
    }
    if (dto.visibility !== undefined) {
      const visibility = await this._applyHostPolicy(userId, dto.visibility);
      data.visibility = visibility;

      // A join code lives as long as its session, so the one the host already shared keeps working while the session is listed.
      needsFreshJoinCode = visibility === GameSessionVisibility.INVITE_CODE && !session.joinCode;
    }

    const updated = needsFreshJoinCode
      ? await this._withFreshJoinCode((joinCode) =>
          this._prismaService.gameSession.update({
            where: { sessionId },
            data: { ...data, joinCode },
          }),
        )
      : await this._prismaService.gameSession.update({
          where: { sessionId },
          data,
        });

    if (dto.maxPlayers !== undefined) {
      this._syncServer.resizeRoom(sessionId, updated.maxPlayers);
    }
    this._eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(userId));

    return updated;
  }

  async delete(sessionId: string, userId: string): Promise<void> {
    const session = await this._findSessionOrThrow(sessionId, userId);

    this._assertHost(session, userId);

    // Soft-end keeps history instead of hard-deleting the row.
    await this._softEnd(sessionId);
    this._syncServer.closeRoom(sessionId);
  }

  // Idempotent, and never throws: a failure is logged, because the disconnect callback that runs it is not awaited.
  async endSession(sessionId: string): Promise<void> {
    try {
      await this._softEnd(sessionId);
    } catch (err) {
      this._logger.error(`Failed to end session ${sessionId}: ${err}`);
    }
  }

  /**
   * Takes an account out of multiplayer: the sessions it hosts end and their rooms close, and it
   * gives up its seat in the sessions of others.
   */
  async removeAccount(userId: string): Promise<void> {
    const hosted = await this._prismaService.gameSession.findMany({
      where: { hostId: userId, endedAt: null },
      select: { sessionId: true },
    });
    for (const { sessionId } of hosted) {
      await this._softEnd(sessionId);
      this._syncServer.closeRoom(sessionId);
    }

    const joined = await this._prismaService.gameSession.findMany({
      where: { endedAt: null, otherUsers: { some: { id: userId } } },
      select: { sessionId: true, hostId: true },
    });
    for (const session of joined) {
      await this._prismaService.gameSession.update({
        where: { sessionId: session.sessionId },
        data: { otherUsers: { disconnect: { id: userId } } },
      });
      this._eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(session.hostId));
    }
  }

  /** Ends every live session of a game, whoever hosts it. */
  async endSessionsOfProject(projectId: string): Promise<void> {
    const live = await this._prismaService.gameSession.findMany({
      where: { projectId, endedAt: null },
      select: { sessionId: true },
    });
    for (const { sessionId } of live) {
      await this._softEnd(sessionId);
      this._syncServer.closeRoom(sessionId);
    }
  }

  @Cron(CronExpression.EVERY_30_MINUTES)
  async reapStaleSessions(): Promise<void> {
    const cutoff = new Date(Date.now() - MultiplayerService.MAX_SESSION_AGE_MS);

    const candidates = await this._prismaService.gameSession.findMany({
      where: { endedAt: null, startedAt: { lt: cutoff } },
      select: { sessionId: true, hostId: true },
    });

    // Age alone also matches a long-running session whose room is still live; ending its row would desync it from that room.
    const orphaned = candidates.filter(
      (session) => this.connectedPlayerCount(session.sessionId) === 0,
    );

    if (orphaned.length === 0) {
      return;
    }

    await this._prismaService.gameSession.updateMany({
      where: { sessionId: { in: orphaned.map((session) => session.sessionId) } },
      data: { endedAt: new Date() },
    });

    orphaned.forEach((session) => this._syncServer.closeRoom(session.sessionId));
    await Promise.all(orphaned.map((session) => this._accounting.sessionEnded(session.sessionId)));
    orphaned.forEach((session) =>
      this._eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(session.hostId)),
    );

    this._logger.log(`Reaped ${orphaned.length} stale game session(s)`);
  }

  async join(
    sessionId: string,
    userId: string,
    joinCode?: string,
    editorTest = false,
  ): Promise<GameSessionConnectionResponseDto> {
    const session = await this._findSessionOrThrow(sessionId, userId);

    if (this._isMember(session, userId)) {
      // Membership outlives a connection, so a member who comes back is handed a new one for the seat they already hold.
      if (session.hostId !== userId) {
        return this._buildConnection(session, await this._seatOf(userId), 'slave');
      }

      // Host only: any other member could mint synthetic players without limit and fill the session against real ones.
      if (editorTest) {
        await this._accounting.editorJoined(sessionId);
        return this._buildConnection(
          session,
          { playerNumber: this._syntheticPlayerNumber(), userId: null },
          'slave',
        );
      }

      throw new MultiplayerUserAlreadyJoinedError('User is the host of this game session');
    }

    const joiner = {
      // The friendship as the joiner knows it. Whether they may see the host is asked above and
      // again with the seat, where a no reads as an ended session: asked here, a block falling in
      // between would answer someone who still has the host in their list that they are no friend.
      isHostFriend: await this._friendsService.areFriends({
        viewerId: userId,
        personId: session.hostId,
        sight: 'person',
      }),
      holdsCode: joinCode !== undefined && joinCode === session.joinCode,
    };

    if (!canJoin(session.visibility, joiner)) {
      throw SESSION_AUDIENCE[session.visibility] === 'code-holders'
        ? new MultiplayerInvalidJoinCodeError('Invalid join code')
        : new MultiplayerForbiddenError("Only the host's friends can join this game session");
    }

    await this._claimSeat(sessionId, userId);
    this._eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(session.hostId));

    return this._buildConnection(session, await this._seatOf(userId), 'slave');
  }

  // Lets a player in without knowing the session UUID, which a hidden session never reveals.
  async joinByCode(
    joinCode: string,
    userId: string,
    editorTest = false,
  ): Promise<GameSessionConnectionResponseDto> {
    const session = await this._prismaService.gameSession.findFirst({
      where: { joinCode, endedAt: null, AND: sessionsReachableBy(userId) },
    });

    if (!session) {
      throw new MultiplayerInvalidJoinCodeError('Invalid join code');
    }

    return this.join(session.sessionId, userId, joinCode, editorTest);
  }

  // The host's editor self-join plays under a synthetic player number that no account lookup can recover, so that seat
  // alone is carried over from the ticket being replaced; every other seat is minted from the caller's account,
  // whichever ticket is presented.
  async refreshTicket(
    sessionId: string,
    userId: string,
    ticket?: string,
  ): Promise<GameSessionConnectionResponseDto> {
    const session = await this._findSessionOrThrow(sessionId, userId);
    const accountRole = this._roleOf(session, userId);
    const previous = ticket === undefined ? null : this._replacedTicket(ticket, session.sessionId);

    if (
      previous &&
      accountRole === 'host' &&
      previous.role === 'slave' &&
      previous.userId === null
    ) {
      return this._buildConnection(session, previous, previous.role);
    }

    return this._buildConnection(session, await this._seatOf(userId), accountRole);
  }

  async leave(sessionId: string, userId: string): Promise<void> {
    const session = await this._findSessionOrThrow(sessionId, userId);

    if (session.hostId === userId) {
      throw new MultiplayerUserNotInSessionError(
        'The host cannot leave; delete the session instead',
      );
    }
    if (!session.otherUsers.some((user) => user.id === userId)) {
      throw new MultiplayerUserNotInSessionError('User is not part of this game session');
    }

    await this._prismaService.gameSession.update({
      where: { sessionId },
      data: { otherUsers: { disconnect: { id: userId } } },
    });
    this._eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(session.hostId));
  }

  /**
   * Re-checks the capacity and takes the seat in one Serializable transaction: a read then a write
   * would let two joiners both see the last seat free. Taking a seat already held is a no-op.
   *
   * It also asks again whether the session is there for the joiner, whom the host may have blocked
   * since it was found. A block that lands during the transaction itself does not stop it: the
   * joiner then sat down just before, in a session that runs to its end.
   */
  private async _claimSeat(sessionId: string, userId: string): Promise<void> {
    await this._retry(
      () =>
        this._prismaService.$transaction(
          async (tx) => {
            const fresh = await tx.gameSession.findUnique({
              where: { sessionId, AND: sessionsReachableBy(userId) },
              include: { otherUsers: { select: { id: true } } },
            });

            if (!fresh || fresh.endedAt) {
              throw new MultiplayerGameSessionNotFoundError(
                `No game session found for UUID ${sessionId}`,
              );
            }
            if (fresh.otherUsers.some((user) => user.id === userId)) {
              return;
            }
            if (fresh.otherUsers.length >= seatsForGuests(fresh.maxPlayers)) {
              throw new MultiplayerSessionFullError('Game session is full');
            }

            await tx.gameSession.update({
              where: { sessionId },
              data: { otherUsers: { connect: { id: userId } } },
            });
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      isSerializationConflict,
      'Exhausted transaction retries',
    );
  }

  private async _softEnd(sessionId: string): Promise<void> {
    const ended = await this._prismaService.gameSession.updateManyAndReturn({
      where: { sessionId, endedAt: null },
      data: { endedAt: new Date() },
      select: { hostId: true },
    });
    await this._accounting.sessionEnded(sessionId);

    for (const { hostId } of ended) {
      this._eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(hostId));
    }
  }

  /**
   * Leaves unnamed the players the viewer may not see, still counted. At their own table a host
   * goes on seeing everyone: a player hidden from them can only have sat down before that, and
   * must not lose their name in front of them.
   */
  private async _asSeenBy(viewerId: string, sessions: GameSessionEx[]): Promise<SeenGameSession[]> {
    const others = sessions
      .filter((session) => session.hostId !== viewerId)
      .flatMap((session) => session.otherUsers.map((player) => player.id))
      .filter((playerId) => playerId !== viewerId);
    const visible = await this._visibility.visibleAmong(viewerId, [...new Set(others)], 'activity');

    return sessions.map((session) => ({
      ...session,
      otherUsers: session.otherUsers.filter(
        ({ id }) => session.hostId === viewerId || id === viewerId || visible.has(id),
      ),
      seatsTaken: session.otherUsers.length + 1,
    }));
  }

  private async _findSessionOrThrow(sessionId: string, userId: string): Promise<GameSessionEx> {
    // Ended sessions are treated as gone for every membership/host operation, and so are those the
    // caller may not know of: any other answer would tell one from the other.
    const session = await this._prismaService.gameSession.findFirst({
      where: { sessionId, endedAt: null, AND: sessionsReachableBy(userId) },
      include: SESSION_RELATIONS,
    });

    if (!session) {
      throw new MultiplayerGameSessionNotFoundError(`No game session found for UUID ${sessionId}`);
    }

    return session;
  }

  // A random positive 31-bit player number for an editor self-join. The wide range makes a
  // clash with an account's (small, auto-increment) player number — or another self-join —
  // negligible. It is never persisted (no User row): it only keys the WebRTC room
  // and surfaces as net.id().
  private _syntheticPlayerNumber(): number {
    return randomBytes(4).readUInt32BE(0) & 0x7fffffff || 1;
  }

  /** The seat an account takes: its own player number, the same at every table. */
  private async _seatOf(userId: string): Promise<Seat> {
    const account = await this._prismaService.user.findUnique({
      where: { id: userId },
      select: { playerNumber: true },
    });

    if (!account) {
      throw new MultiplayerUserNotFoundError(`No user found for ID ${userId}`);
    }

    return { playerNumber: account.playerNumber, userId };
  }

  // The host's account-level join policy is a floor on session visibility; a stricter per-session choice is kept.
  private async _applyHostPolicy(
    hostId: string,
    requested: GameSessionVisibility,
  ): Promise<GameSessionVisibility> {
    const host = await this._prismaService.user.findUnique({
      where: { id: hostId },
      select: { sessionJoinPolicy: true },
    });

    const floor =
      MultiplayerService.POLICY_FLOOR[host?.sessionJoinPolicy ?? SessionJoinPolicy.ANYONE];

    return MultiplayerService.VISIBILITY_RANK[requested] >=
      MultiplayerService.VISIBILITY_RANK[floor]
      ? requested
      : floor;
  }

  private _isMember(session: GameSessionEx, userId: string): boolean {
    return session.hostId === userId || session.otherUsers.some((user) => user.id === userId);
  }

  private _assertHost(session: GameSession, userId: string): void {
    if (session.hostId !== userId) {
      throw new MultiplayerForbiddenError('Only the host can perform this action');
    }
  }

  private _roleOf(session: GameSessionEx, userId: string): SyncedGameTableRole {
    if (session.hostId === userId) {
      return 'host';
    }
    if (this._isMember(session, userId)) {
      return 'slave';
    }

    throw new MultiplayerUserNotInSessionError('User is not part of this game session');
  }

  private _buildConnection(
    session: GameSession,
    seat: Seat,
    role: SyncedGameTableRole,
  ): GameSessionConnectionResponseDto {
    const response = new GameSessionConnectionResponseDto();
    const ticket: SyncedGameTableTicketPayload = {
      kind: SYNCED_GAME_TABLE_TICKET_KIND,
      sessionId: session.sessionId,
      playerNumber: seat.playerNumber,
      userId: seat.userId,
      role,
      maxPlayers: session.maxPlayers,
    };

    response.sessionUuid = session.sessionId;
    response.playerId = seat.playerNumber;
    response.webrtcConfig = this._webrtcService.buildOffer(this._syncServer);
    response.connectionTicket = this._jwtService.sign(ticket, {
      expiresIn: MultiplayerService.TICKET_TTL,
    });

    if (
      role === 'host' &&
      session.visibility === GameSessionVisibility.INVITE_CODE &&
      session.joinCode
    ) {
      response.joinCode = session.joinCode;
    }

    return response;
  }

  // Expiry is what a refresh is for, so only the signature and the session are
  // asked to match; anything else falls back to the caller's account.
  private _replacedTicket(raw: string, sessionId: string): SyncedGameTableTicket | null {
    try {
      const ticket = this._verifyTicket(raw, { ignoreExpiration: true });

      return ticket.sessionId === sessionId ? ticket : null;
    } catch {
      return null;
    }
  }

  private _verifyTicket(raw: string, options?: JwtVerifyOptions): SyncedGameTableTicket {
    const payload: unknown = this._jwtService.verify(raw, options);

    if (!isSyncedGameTableTicketPayload(payload)) {
      throw new MultiplayerInvalidStateError('Malformed game-table ticket');
    }

    return {
      sessionId: payload.sessionId,
      playerNumber: payload.playerNumber,
      userId: payload.userId,
      role: payload.role,
      maxPlayers: payload.maxPlayers,
    };
  }

  // Draws another code when the one drawn is taken; `op` must write no other unique value, because any
  // unique-constraint violation is read as a taken code.
  private async _withFreshJoinCode<T>(op: (joinCode: string) => Promise<T>): Promise<T> {
    return this._retry(
      () => op(this._randomJoinCode()),
      isUniqueViolation,
      'Failed to generate a unique join code',
    );
  }

  private async _retry<T>(
    op: () => Promise<T>,
    isRetryable: (err: unknown) => boolean,
    exhaustedMessage: string,
  ): Promise<T> {
    for (let attempt = 0; attempt < MAX_DB_RETRIES; attempt++) {
      try {
        return await op();
      } catch (err) {
        if (!isRetryable(err)) {
          throw err;
        }
      }
    }

    throw new MultiplayerInvalidStateError(exhaustedMessage);
  }

  private _randomJoinCode(): string {
    const { JOIN_CODE_ALPHABET } = MultiplayerService;
    const alphabetLength = JOIN_CODE_ALPHABET.length;
    const maxUnbiasedByte = Math.floor(256 / alphabetLength) * alphabetLength;

    let code = '';
    while (code.length < JOIN_CODE_LENGTH) {
      const bytes = randomBytes(JOIN_CODE_LENGTH - code.length);
      for (const byte of bytes) {
        if (byte >= maxUnbiasedByte) {
          continue;
        }

        code += JOIN_CODE_ALPHABET[byte % alphabetLength];
        if (code.length === JOIN_CODE_LENGTH) {
          break;
        }
      }
    }

    return code;
  }
}
