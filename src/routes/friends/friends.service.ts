import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';

import {
  FRIENDSHIP_CHANGED,
  FriendshipChangedEvent,
  PERSON_BLOCKED,
  PersonBlockedEvent,
} from '../../common/domain-events';
import { compareIds } from '../../common/ids';
import { NotificationsService } from '../../notifications/notifications.service';
import { isUniqueViolation, PrismaService } from '../../prisma/prisma.service';
import { VisibilityService } from '../../visibility/visibility.service';
import { Look, Sight, visibleTo } from '../../visibility/visible-to';
import { UserService } from '../user/user.service';
import {
  FriendDto,
  FriendRequestDto,
  FriendshipStatus,
  RecentPlayerDto,
  UserSummaryDto,
} from './dto/friend.dto';
import { SendFriendRequestDto } from './dto/send-friend-request.dto';
import { friendIdOf } from './friend-id-of';

const USER_SUMMARY_SELECT = {
  id: true,
  username: true,
  nickname: true,
  deletedAt: true,
} as const;

/** A look between two accounts: a reader without one has no friends. */
type FriendLook = Look & { viewerId: string };

type UserSummaryRow = Prisma.UserGetPayload<{ select: typeof USER_SUMMARY_SELECT }>;

export const DEFAULT_RECENT_PLAYERS_DAYS = 30;
const MAX_RECENT_PLAYERS_DAYS = 365;
const MAX_RECENT_PLAYERS = 50;
const MAX_RECENT_SESSIONS_SCANNED = 200;

@Injectable()
export class FriendsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly userService: UserService,
    private readonly notificationsService: NotificationsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly visibility: VisibilityService,
  ) {}

  /**
   * The friendships of the viewer with those of whom they may see what `sight` says. A friendship
   * outlives a block, so every reader says which of the two views it takes: there is no way to
   * ask for the rows alone.
   */
  private friendshipsSeenBy(viewerId: string, sight: Sight): Prisma.FriendshipWhereInput {
    const visible = visibleTo(viewerId, sight);

    return {
      OR: [{ userAId: viewerId }, { userBId: viewerId }],
      // One of the two is the viewer, whom the rule never hides from themselves.
      userA: visible,
      userB: visible,
    };
  }

  /**
   * The pending requests the viewer sees. One they receive is something its sender does, so a block
   * by either side hides it: whoever blocks hears nothing of it, and whoever is blocked finds it
   * withdrawn. One they sent stays theirs whatever the other side blocked: it reads as ignored.
   */
  private requestsSeenBy(viewerId: string): Prisma.FriendRequestWhereInput {
    return {
      OR: [
        { toId: viewerId, from: visibleTo(viewerId, 'activity') },
        { fromId: viewerId, to: visibleTo(viewerId, 'person') },
      ],
    };
  }

  /** Whether the person is a friend of the viewer, of whom the viewer may see what `sight` says. */
  async areFriends({ viewerId, personId, sight }: FriendLook): Promise<boolean> {
    if (viewerId === personId) {
      return false;
    }

    const visible = visibleTo(viewerId, sight);
    const friendship = await this.prisma.friendship.findUnique({
      where: {
        userAId_userBId: this.canonicalPair(viewerId, personId),
        userA: visible,
        userB: visible,
      },
      select: { id: true },
    });

    return friendship !== null;
  }

  /**
   * The friends of whom the viewer may see what `sight` says. For `activity` they are also those
   * who may see the viewer's, since that sight goes both ways.
   */
  async friendIdsOf(viewerId: string, sight: Sight): Promise<string[]> {
    const friendships = await this.prisma.friendship.findMany({
      where: this.friendshipsSeenBy(viewerId, sight),
      select: { userAId: true, userBId: true },
    });

    return friendships.map((friendship) => friendIdOf(friendship, viewerId));
  }

  /** `BLOCKED` is what the user did themselves. One who was blocked reads what they would without. */
  async friendshipStatus(userId: string, otherId: string): Promise<FriendshipStatus> {
    const blocked = await this.visibility.hiddenAmong([{ viewerId: userId, personId: otherId }]);
    if (blocked.length > 0) {
      return 'BLOCKED';
    }
    if (await this.areFriends({ viewerId: userId, personId: otherId, sight: 'person' })) {
      return 'FRIENDS';
    }

    const pending = await this.prisma.friendRequest.findFirst({
      where: {
        ...this.requestsSeenBy(userId),
        AND: {
          OR: [
            { fromId: userId, toId: otherId },
            { fromId: otherId, toId: userId },
          ],
        },
      },
      select: { id: true },
    });

    return pending ? 'PENDING' : 'NONE';
  }

  async list(userId: string): Promise<FriendDto[]> {
    const friendships = await this.prisma.friendship.findMany({
      where: this.friendshipsSeenBy(userId, 'person'),
      include: {
        userA: { select: USER_SUMMARY_SELECT },
        userB: { select: USER_SUMMARY_SELECT },
      },
      orderBy: { createdAt: 'desc' },
    });

    const friends: FriendDto[] = [];

    for (const friendship of friendships) {
      const other = friendship.userAId === userId ? friendship.userB : friendship.userA;
      if (other.deletedAt) {
        continue;
      }

      friends.push({
        ...this.toSummary(other),
        since: friendship.createdAt.toISOString(),
      });
    }

    return friends;
  }

  async remove(userId: string, friendUserId: string): Promise<void> {
    if (userId === friendUserId) {
      throw new BadRequestException('Cannot unfriend yourself');
    }

    const result = await this.prisma.friendship.deleteMany({
      where: this.canonicalPair(userId, friendUserId),
    });

    if (result.count === 0) {
      throw new NotFoundException('Friendship not found');
    }

    this.eventEmitter.emit(FRIENDSHIP_CHANGED, new FriendshipChangedEvent(userId, friendUserId));
  }

  /** How many friends the user shares with each of `otherIds`, keyed by that id. */
  private async mutualFriendCounts(
    userId: string,
    otherIds: string[],
  ): Promise<Map<string, number>> {
    const [myFriendIds, theirFriendships] = await Promise.all([
      this.friendIdsOf(userId, 'person'),
      this.prisma.friendship.findMany({
        where: {
          OR: [{ userAId: { in: otherIds } }, { userBId: { in: otherIds } }],
        },
        select: { userAId: true, userBId: true },
      }),
    ]);

    const friendsOf = new Map(otherIds.map((id) => [id, new Set<string>()]));
    for (const { userAId, userBId } of theirFriendships) {
      friendsOf.get(userAId)?.add(userBId);
      friendsOf.get(userBId)?.add(userAId);
    }

    const mine = new Set(myFriendIds);
    return new Map(
      [...friendsOf].map(([id, theirs]) => [
        id,
        [...theirs].filter((friendId) => mine.has(friendId)).length,
      ]),
    );
  }

  /** Those of `candidateIds` who joined or hosted a session of one of the user's games. */
  private async playedGamesOf(userId: string, candidateIds: string[]): Promise<Set<string>> {
    const players = await this.prisma.user.findMany({
      where: {
        id: { in: candidateIds },
        OR: [
          { hostingGameSessions: { some: { project: { userId } } } },
          { joinedGameSessions: { some: { project: { userId } } } },
        ],
      },
      select: { id: true },
    });

    return new Set(players.map((player) => player.id));
  }

  // Incoming and outgoing pending requests for the caller.
  async requests(userId: string): Promise<FriendRequestDto[]> {
    const requests = await this.prisma.friendRequest.findMany({
      where: this.requestsSeenBy(userId),
      include: {
        from: { select: USER_SUMMARY_SELECT },
        to: { select: USER_SUMMARY_SELECT },
      },
      orderBy: { createdAt: 'desc' },
    });

    const live = requests.filter((request) => !request.from.deletedAt && !request.to.deletedAt);
    const otherIds = live.map((request) =>
      request.fromId === userId ? request.toId : request.fromId,
    );
    const senderIds = live
      .filter((request) => request.toId === userId)
      .map((request) => request.fromId);

    const [mutuals, played] = await Promise.all([
      this.mutualFriendCounts(userId, otherIds),
      this.playedGamesOf(userId, senderIds),
    ]);

    return live.map((request) => {
      const incoming = request.toId === userId;

      return {
        id: request.id,
        from: this.toSummary(request.from),
        to: this.toSummary(request.to),
        createdAt: request.createdAt.toISOString(),
        mutuals: mutuals.get(incoming ? request.fromId : request.toId) ?? 0,
        // Only meaningful on incoming requests.
        ...(incoming ? { playedYourGame: played.has(request.fromId) } : {}),
      };
    });
  }

  async sendRequest(userId: string, dto: SendFriendRequestDto): Promise<FriendRequestDto | null> {
    const targetId = await this.resolveTarget(userId, dto);

    if (targetId === userId) {
      throw new BadRequestException('Cannot send a friend request to yourself');
    }
    // Only whoever blocks is ever told, and before anything that would accept a crossed request.
    if (
      !(await this.visibility.canSee({ viewerId: userId, personId: targetId, sight: 'person' }))
    ) {
      throw new ConflictException('You blocked this person. Unblock them to send a request');
    }
    if (await this.areFriends({ viewerId: userId, personId: targetId, sight: 'person' })) {
      throw new ConflictException('Already friends');
    }

    // A pending request in the other direction means both want it: accept it
    // instead of leaving two crossed requests.
    const reverse = await this.prisma.friendRequest.findFirst({
      where: { fromId: targetId, toId: userId, ...this.requestsSeenBy(userId) },
      select: { id: true },
    });
    if (reverse) {
      await this.accept(userId, reverse.id);
      return null;
    }

    const request = await this.prisma.friendRequest
      .create({
        data: { fromId: userId, toId: targetId },
        include: {
          from: { select: USER_SUMMARY_SELECT },
          to: { select: USER_SUMMARY_SELECT },
        },
      })
      .catch((error: unknown) => {
        // The pair is unique, so the insert itself is the check: reading first would leave two
        // concurrent sends both passing it.
        if (isUniqueViolation(error)) {
          throw new ConflictException('Friend request already sent');
        }
        throw error;
      });

    await this.notify(targetId, {
      actorId: userId,
      title: 'New friend request',
      message: `${this.displayName(request.from)} wants to be your friend`,
      kind: 'FRIEND_REQUEST',
      data: { requestId: request.id, fromUserId: userId },
    });

    return {
      id: request.id,
      from: this.toSummary(request.from),
      to: this.toSummary(request.to),
      createdAt: request.createdAt.toISOString(),
    };
  }

  async accept(userId: string, requestId: string): Promise<void> {
    const received = {
      id: requestId,
      toId: userId,
      ...this.requestsSeenBy(userId),
    } satisfies Prisma.FriendRequestWhereInput;
    const request = await this.prisma.friendRequest.findFirst({
      where: received,
      include: { to: { select: USER_SUMMARY_SELECT } },
    });

    if (!request) {
      throw new NotFoundException('Friend request not found');
    }

    await this.prisma.$transaction(async (tx) => {
      // The request may have been cancelled or accepted since it was read above, or its sender
      // may have blocked whoever accepts it.
      const { count } = await tx.friendRequest.deleteMany({ where: received });
      if (count === 0) {
        throw new NotFoundException('Friend request not found');
      }
      // Also drop a crossed request the other way, if any.
      await tx.friendRequest.deleteMany({
        where: { fromId: userId, toId: request.fromId },
      });

      // A failed insert would abort the whole transaction, so an existing friendship has to be
      // skipped by the statement rather than caught after it.
      await tx.friendship.createMany({
        data: [this.canonicalPair(userId, request.fromId)],
        skipDuplicates: true,
      });
    });

    this.eventEmitter.emit(FRIENDSHIP_CHANGED, new FriendshipChangedEvent(userId, request.fromId));

    await this.notify(request.fromId, {
      actorId: userId,
      title: 'Friend request accepted',
      message: `${this.displayName(request.to)} accepted your friend request`,
      kind: 'FRIEND_ACCEPTED',
      data: { userId },
    });
  }

  // Declines an incoming request or cancels an outgoing one.
  async decline(userId: string, requestId: string): Promise<void> {
    const result = await this.prisma.friendRequest.deleteMany({
      where: { id: requestId, ...this.requestsSeenBy(userId) },
    });

    if (result.count === 0) {
      throw new NotFoundException('Friend request not found');
    }
  }

  /**
   * Whoever blocks takes back what they had asked. Kept until an unblock, their request would come
   * back to the other as old as it was, where one that was cancelled never does.
   */
  @OnEvent(PERSON_BLOCKED)
  async onPersonBlocked({ blockerId, blockedId }: PersonBlockedEvent): Promise<void> {
    await this.prisma.friendRequest.deleteMany({
      where: { fromId: blockerId, toId: blockedId },
    });
  }

  // People the caller shared a game session with in the last `days` days, most
  // recent first, one entry per user.
  async recentPlayers(
    userId: string,
    days = DEFAULT_RECENT_PLAYERS_DAYS,
  ): Promise<RecentPlayerDto[]> {
    const window = Math.min(Math.max(days, 1), MAX_RECENT_PLAYERS_DAYS);
    const since = new Date(Date.now() - window * 24 * 60 * 60 * 1000);

    const sessions = await this.prisma.gameSession.findMany({
      where: {
        startedAt: { gte: since },
        OR: [{ hostId: userId }, { otherUsers: { some: { id: userId } } }],
      },
      include: {
        host: { select: USER_SUMMARY_SELECT },
        otherUsers: { select: USER_SUMMARY_SELECT },
        project: { select: { name: true, publishedName: true } },
      },
      orderBy: { startedAt: 'desc' },
      take: MAX_RECENT_SESSIONS_SCANNED,
    });

    const participantsOf = (session: (typeof sessions)[number]): UserSummaryRow[] =>
      [session.host, ...session.otherUsers].filter((participant) => participant.id !== userId);
    // With the host at the table, one of the two sat down before any block. Beside another guest,
    // nothing says who sat down when: a table that was open during the block may be one they came
    // to out of the viewer's sight, and stays unsaid once it closes.
    const isGuestBeside = (
      session: (typeof sessions)[number],
      participant: UserSummaryRow,
    ): boolean => ![userId, participant.id].includes(session.hostId);
    const [friendIds, visible, hiddenSince] = await Promise.all([
      this.friendIdsOf(userId, 'person').then((ids) => new Set(ids)),
      this.visibility.visibleAmong(
        userId,
        [...new Set(sessions.flatMap(participantsOf).map((participant) => participant.id))],
        'person',
      ),
      this.visibility.hiddenSince(
        userId,
        sessions.flatMap((session) =>
          participantsOf(session)
            .filter((participant) => isGuestBeside(session, participant))
            .map((participant) => participant.id),
        ),
      ),
    ]);
    const seen = new Map<string, RecentPlayerDto>();

    for (const session of sessions) {
      for (const participant of participantsOf(session)) {
        const since = isGuestBeside(session, participant)
          ? hiddenSince.get(participant.id)
          : undefined;
        const isUnsaid =
          since !== undefined && (session.endedAt === null || session.endedAt > since);
        if (
          participant.deletedAt ||
          !visible.has(participant.id) ||
          isUnsaid ||
          seen.has(participant.id)
        ) {
          continue;
        }

        seen.set(participant.id, {
          ...this.toSummary(participant),
          game: session.project.publishedName || session.project.name,
          playedAt: session.startedAt.toISOString(),
          friend: friendIds.has(participant.id),
        });

        if (seen.size >= MAX_RECENT_PLAYERS) {
          return [...seen.values()];
        }
      }
    }

    return [...seen.values()];
  }

  private canonicalPair(userId: string, otherId: string): { userAId: string; userBId: string } {
    return compareIds(userId, otherId) < 0
      ? { userAId: userId, userBId: otherId }
      : { userAId: otherId, userBId: userId };
  }

  private async resolveTarget(userId: string, dto: SendFriendRequestDto): Promise<string> {
    if (dto.userId !== undefined) {
      const user = await this.prisma.user.findUnique({
        where: { id: dto.userId },
        select: { id: true, deletedAt: true },
      });
      if (!user || user.deletedAt) {
        throw new NotFoundException('User not found');
      }
      return user.id;
    }

    if (dto.username !== undefined) {
      const user = await this.prisma.user.findUnique({
        where: { username: dto.username },
        select: { id: true, deletedAt: true },
      });
      if (!user || user.deletedAt) {
        throw new NotFoundException('No user with this handle');
      }
      return user.id;
    }

    if (dto.friendCode !== undefined) {
      const id = await this.userService.findIdByFriendCode(userId, dto.friendCode);
      if (id === null) {
        throw new NotFoundException('No user with this friend code');
      }
      return id;
    }

    throw new BadRequestException('userId, username or friendCode is required');
  }

  private async notify(
    userId: string,
    input: {
      actorId: string;
      title: string;
      message: string;
      kind: 'FRIEND_REQUEST' | 'FRIEND_ACCEPTED';
      data: Record<string, string>;
    },
  ): Promise<void> {
    await this.notificationsService.notifyBestEffort({ userId, type: 'INFO', ...input });
  }

  private toSummary(user: UserSummaryRow): UserSummaryDto {
    return { id: user.id, username: user.username, nickname: user.nickname };
  }

  private displayName(user: UserSummaryRow): string {
    return user.nickname ?? user.username;
  }
}
