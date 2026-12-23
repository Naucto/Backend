import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';

import { Credentials, RecentAuthentication } from '../../auth/access/recent-authentication';
import { USER } from '../../auth/access/roles';
import { holdAccount } from '../../auth/hold-account';
import {
  ACTIVITY_CHANGED,
  ActivityChangedEvent,
  FRIENDSHIP_CHANGED,
  FriendshipChangedEvent,
  SESSIONS_ENDED,
  SessionsEndedEvent,
} from '../../common/domain-events';
import { PrismaService } from '../../prisma/prisma.service';
import { AnalyticsErasureService } from '../analytics/analytics-erasure.service';
import { friendIdOf } from '../friends/friend-id-of';
import { ModerationLogService } from '../moderation/moderation-log.service';
import { ProjectService } from '../project/project.service';
import { S3Service } from '../s3/s3.service';
import { PROFILE_ASSETS, ProfileAssetService } from './profile-asset.service';

/** Every relation of a user, the name the User model gives it. */
export type UserRelation = Exclude<keyof Prisma.UserInclude, '_count'>;

/**
 * What a deletion does to the rows each relation of the user reaches. A relation added to the
 * User model fails to compile here until its fate is decided, and the spec checks this list
 * against the schema; a fate other than `kept` has to be carried out below.
 *
 * - `deleted`: the rows go.
 * - `unlinked`: the rows stay, without the user among them.
 * - `ended`: the rows stay, closed.
 * - `kept`: the rows stay pointing at the anonymised user.
 */
export const USER_RELATION_FATES: Record<UserRelation, 'deleted' | 'unlinked' | 'ended' | 'kept'> =
  {
    friendsInitiated: 'deleted',
    friendsReceived: 'deleted',
    sentRequests: 'deleted',
    receivedRequests: 'deleted',
    blocksMade: 'deleted',
    blocksReceived: 'deleted',
    refreshTokens: 'deleted',
    emailTokens: 'deleted',
    linkedAccounts: 'deleted',
    pendingLinks: 'deleted',
    notifications: 'deleted',
    hostingSession: 'deleted',
    // Unpublished projects go, published ones only when the user asks.
    creator: 'deleted',
    collaborators: 'unlinked',
    workSession: 'unlinked',
    joinedGameSessions: 'unlinked',
    hostingGameSessions: 'ended',
    comments: 'kept',
    likes: 'kept',
    featuredReleases: 'kept',
    analyticsVisitors: 'deleted',
    analyticsDays: 'deleted',
    analyticsProjectionWork: 'deleted',
    feedbackPrompt: 'deleted',
    collections: 'deleted',
    // An assistant's grant would otherwise go on reaching the projects the account kept.
    aiGrants: 'deleted',
    // An approved code would otherwise turn into a grant on the assistant's next poll.
    aiDeviceCodes: 'deleted',
    // A report stays with the platform once its author is anonymised. Its screenshot goes, since an
    // image can show the person.
    reports: 'kept',
    // The moderation record outlives the account it is about and the staff member who wrote it.
    flagsFiled: 'kept',
    flagsResolved: 'kept',
    moderationActionsTaken: 'kept',
    moderationRecord: 'kept',
  };

/**
 * Who asks for the deletion. The account's owner shows that they are still there, so a stolen
 * access token is not enough; an administrator acting on someone else's account cannot.
 */
export type DeletionRequester = ({ by: 'self' } & Credentials) | { by: 'admin' };

// Soft-deletes an account: the User row stays (so comments, likes and kept
// published games keep a valid author) but every identifying field is
// anonymised, sessions/tokens/social links are purged and the JWT strategy
// rejects the account from then on.
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly projectService: ProjectService,
    private readonly profileAssetService: ProfileAssetService,
    private readonly analyticsErasure: AnalyticsErasureService,
    private readonly eventEmitter: EventEmitter2,
    private readonly s3Service: S3Service,
    private readonly moderationLog: ModerationLogService,
    private readonly recentAuthentication: RecentAuthentication,
  ) {}

  private async requireProof(
    account: { id: string; password: string | null },
    requester: DeletionRequester,
    db: Prisma.TransactionClient,
  ): Promise<void> {
    if (requester.by === 'self') {
      await this.recentAuthentication.requireOrPassword(account, requester, db);
    }
  }

  async deleteAccount(
    userId: string,
    removePublishedGames: boolean,
    requester: DeletionRequester,
    alongside?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, password: true, deletedAt: true },
    });

    if (!user || user.deletedAt) {
      throw new NotFoundException('User not found');
    }

    // Before anything goes, and again in the transaction that erases the account.
    await this.requireProof(user, requester, this.prisma);

    await this.removeOwnedProjects(userId, removePublishedGames);
    await this.purgeAndAnonymise(userId, requester, alongside);
    await this.removeProfileAssets(userId);
    await this.removeReportScreenshots(userId);

    this.logger.log(`Account ${userId} deleted`);
  }

  // Published games are kept unless the user asked otherwise; a project's live sessions go first
  // because their foreign keys block its delete.
  private async removeOwnedProjects(userId: string, removePublished: boolean): Promise<void> {
    const projects = await this.prisma.project.findMany({
      where: {
        userId,
        // A withheld game goes with the drafts: kept, it would stay hidden with nobody to answer
        // for it.
        ...(removePublished ? {} : { OR: [{ publishedAt: null }, { hiddenAt: { not: null } }] }),
      },
      select: { id: true },
    });

    for (const project of projects) {
      await this.prisma.$transaction([
        this.prisma.gameSession.deleteMany({ where: { projectId: project.id } }),
        this.prisma.workSession.deleteMany({ where: { projectId: project.id } }),
      ]);
      await this.projectService.remove(project.id);
    }
  }

  /**
   * `alongside` runs last in the transaction, for a caller whose own record of the deletion must
   * exist exactly when the account is gone.
   */
  private async purgeAndAnonymise(
    userId: string,
    requester: DeletionRequester,
    alongside?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    const now = new Date();
    // The handle and the email are unique columns anyone may claim, so a tombstone that could be
    // guessed could be taken in advance and make this update fail.
    const tag = randomBytes(8).toString('hex');

    // One commit with the analytics erasure, under its account lock: a business fact written
    // concurrently either lands before and is unlinked here, or waits and sees the account deleted.
    const { friendIds, builderIds } = await this.prisma.$transaction(async (tx) => {
      await this.analyticsErasure.eraseWithin(tx, userId);
      // Before the rows a sign-in, a reset or a sign-out takes once it holds the account, or each
      // would wait for the other. After the analytics locks, which linking a visitor and creating a
      // project take before they write what points at the account.
      const account = await holdAccount({ id: userId }, tx);
      if (!account) {
        throw new NotFoundException('User not found');
      }
      // A reset or a sign-out may have ended, while the projects went, what allowed this.
      await this.requireProof(account, requester, tx);
      await tx.refreshToken.deleteMany({ where: { userId } });
      const friendships = await tx.friendship.findMany({
        where: { OR: [{ userAId: userId }, { userBId: userId }] },
        select: { userAId: true, userBId: true },
      });
      await tx.emailToken.deleteMany({ where: { userId } });
      await tx.linkedAccount.deleteMany({ where: { userId } });
      await tx.pendingLink.deleteMany({ where: { userId } });
      await tx.friendship.deleteMany({
        where: { OR: [{ userAId: userId }, { userBId: userId }] },
      });
      await tx.friendRequest.deleteMany({
        where: { OR: [{ fromId: userId }, { toId: userId }] },
      });
      await tx.userBlock.deleteMany({
        where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      });
      await tx.notification.deleteMany({ where: { userId } });
      await tx.feedbackPrompt.deleteMany({ where: { userId } });
      await tx.collection.deleteMany({ where: { ownerId: userId } });
      await tx.aiGrant.deleteMany({ where: { userId } });
      await tx.aiDeviceCode.deleteMany({ where: { userId } });
      await tx.gameSession.updateMany({
        where: { hostId: userId, endedAt: null },
        data: { endedAt: now },
      });
      // Collaborators recreate a work session on their next join.
      const workSessions = await tx.workSession.findMany({
        where: { hostId: userId },
        select: { users: { select: { id: true } } },
      });
      await tx.workSession.deleteMany({ where: { hostId: userId } });
      await tx.user.update({
        where: { id: userId },
        data: {
          email: `deleted-${userId}-${tag}@deleted.naucto.invalid`,
          username: `deleted_${userId}_${tag}`,
          nickname: 'Deleted user',
          description: null,
          password: null,
          friendCode: null,
          deletedAt: now,
          role: USER,
          collaborators: { set: [] },
          workSession: { set: [] },
          joinedGameSessions: { set: [] },
        },
        select: { id: true },
      });
      // The moderation record stays, without what it kept of the person: their words and profile.
      await this.moderationLog.scrubAccount(tx, userId);
      await alongside?.(tx);

      return {
        friendIds: friendships.map((friendship) => friendIdOf(friendship, userId)),
        builderIds: workSessions.flatMap((session) => session.users.map((user) => user.id)),
      };
    });

    this.eventEmitter.emit(SESSIONS_ENDED, new SessionsEndedEvent(userId));
    for (const friendId of friendIds) {
      this.eventEmitter.emit(FRIENDSHIP_CHANGED, new FriendshipChangedEvent(userId, friendId));
    }
    for (const builderId of builderIds) {
      this.eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(builderId));
    }
  }

  private async removeProfileAssets(userId: string): Promise<void> {
    for (const asset of PROFILE_ASSETS) {
      try {
        await this.profileAssetService.remove(userId, asset);
      } catch (error) {
        this.logger.warn(`Failed to delete the ${asset} image of user ${userId}: ${error}`);
      }
    }
  }

  private async removeReportScreenshots(userId: string): Promise<void> {
    const reports = await this.prisma.report.findMany({
      where: { userId, screenshotKey: { not: null } },
      select: { id: true, screenshotKey: true },
    });
    // A key is cleared only once its file is gone, so a failed delete stays findable: a report of a
    // deleted account that still holds a key is a screenshot left to remove.
    const removed: string[] = [];
    for (const report of reports) {
      if (!report.screenshotKey) {
        continue;
      }
      try {
        await this.s3Service.deleteFile({ key: report.screenshotKey });
        removed.push(report.id);
      } catch (error) {
        this.logger.warn(`Failed to delete the screenshot of report ${report.id}: ${error}`);
      }
    }
    if (removed.length > 0) {
      await this.prisma.report.updateMany({
        where: { id: { in: removed } },
        data: { screenshotKey: null, screenshotMime: null, screenshotBytes: null },
      });
    }
  }
}
