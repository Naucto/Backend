import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';

import { inOpenSession } from '../auth/access/open-session';
import { SESSIONS_ENDED, SessionsEndedEvent } from '../common/domain-events';
import { frontendLink } from '../config/frontend';
import { MailService } from '../mail/mail.service';
import { DEFAULT_MAIL_LOCALE } from '../mail/mail.types';
import { MailRenderer } from '../mail/mail-renderer.service';
import { PresenceServerMessage } from '../presence/dto/presence-message.dto';
import { PresenceSocketHandler } from '../presence/presence.types';
import { PrismaService } from '../prisma/prisma.service';
import { VisibilityService } from '../visibility/visibility.service';
import { WebRTCOfferDto } from '../webrtc/webrtc.dto';
import { WebRTCService } from '../webrtc/webrtc.service';
import {
  CreateNotificationInput,
  NotificationData,
  NotificationKind,
  NotificationPayload,
  NotificationType,
} from './notifications.types';
import { NotificationWebRTCServer } from './notifications.webrtc-server';

const MAX_NOTIFICATIONS_PER_USER = 50;

/**
 * The kinds also sent by mail. Staff or the server raise them; a kind an account can raise at
 * someone else (a friend request, a collaborator added) stays in the app, or any account could make
 * the server mail anyone, as often and in whatever words it liked.
 */
const MAILED_KINDS: ReadonlySet<NotificationKind> = new Set(['MODERATION', 'FEATURED']);

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly notificationServer: NotificationWebRTCServer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly webrtcService: WebRTCService,
    jwtService: JwtService,
    private readonly mail: MailService,
    private readonly mailRenderer: MailRenderer,
    private readonly visibility: VisibilityService,
  ) {
    this.notificationServer = new NotificationWebRTCServer(
      this.webrtcService,
      'Notifications',
      jwtService,
      this,
    );
  }

  attachPresence(handler: PresenceSocketHandler): void {
    this.notificationServer.setPresenceHandler(handler);
  }

  sendPresenceToUser(userId: string, message: PresenceServerMessage): void {
    this.notificationServer.sendMessageToUser(userId, message);
  }

  getWebRTCOffer(): WebRTCOfferDto {
    return this.webrtcService.buildOffer(this.notificationServer);
  }

  /**
   * False for a soft-deleted account, whose row and still-valid tokens outlive it, and for a session
   * that ended, whose token does too.
   */
  async isActiveUser(userId: string, sessionId?: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId, ...inOpenSession(sessionId) },
      select: { deletedAt: true },
    });

    return user !== null && user.deletedAt === null;
  }

  /** A device signed out would otherwise go on hearing until it closes the page. */
  @OnEvent(SESSIONS_ENDED)
  async onSessionsEnded({ userId }: SessionsEndedEvent): Promise<void> {
    await this.notificationServer.closeEndedSessions(userId);
  }

  async getUserNotifications(userId: string): Promise<NotificationPayload[]> {
    const notifications = await this.prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: MAX_NOTIFICATIONS_PER_USER,
    });

    return notifications.map((notification) => this.toPayload(notification));
  }

  /**
   * Notifies about a change the caller has already written, logging a failure instead of raising
   * it: the caller must not answer that its change failed when only the notice about it did.
   */
  async notifyBestEffort(input: CreateNotificationInput): Promise<void> {
    try {
      await this.createNotification(input);
    } catch (error) {
      this.logger.warn(
        `Could not notify user ${input.userId} (${input.kind ?? 'GENERIC'}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Stores a notification and delivers it, unless its recipient does not see who caused it. It is
   * then written and taken back in one transaction, and answered as if it stood: whoever caused it
   * waits for a write and its commit either way, and nothing is left to surface after an unblock.
   */
  async createNotification(input: CreateNotificationInput): Promise<NotificationPayload> {
    const { userId, actorId } = input;
    const heard =
      actorId === null ||
      (await this.visibility.canSee({ viewerId: userId, personId: actorId, sight: 'person' }));

    const created = await this.prisma.$transaction(async (tx) => {
      const notification = await tx.notification.create({
        data: {
          userId: input.userId,
          title: input.title,
          message: input.message,
          type: input.type,
          kind: input.kind ?? 'GENERIC',
          ...(input.data !== undefined ? { data: input.data as Prisma.InputJsonObject } : {}),
        },
      });

      const overflow = await tx.notification.findMany({
        where: { userId: input.userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: MAX_NOTIFICATIONS_PER_USER,
        select: { id: true },
      });
      // An older one is never dropped to make room for one that does not stay.
      const extraNotifications = heard ? overflow : [notification];

      if (extraNotifications.length > 0) {
        await tx.notification.deleteMany({
          where: {
            id: { in: extraNotifications.map((entry) => entry.id) },
          },
        });
      }

      return notification;
    });

    const payload = this.toPayload(created);
    if (heard) {
      this.notificationServer.sendToUser(input.userId, payload);
      this.mailInBackground(input);
    }
    return payload;
  }

  /** The notification is already stored and delivered in-app; its mail never holds that up. */
  private mailInBackground(input: CreateNotificationInput): void {
    this.mailNotification(input).catch((error: unknown) => {
      this.logger.warn(
        `Could not mail notification to user ${input.userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private async mailNotification(input: CreateNotificationInput): Promise<void> {
    if (!this.mail.enabled || !MAILED_KINDS.has(input.kind ?? 'GENERIC')) {
      return;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: {
        email: true,
        username: true,
        nickname: true,
        emailNotifications: true,
        emailVerifiedAt: true,
        deletedAt: true,
      },
    });
    // Only to an address its owner has confirmed and still wants these at.
    if (!user || user.deletedAt || user.emailVerifiedAt === null || !user.emailNotifications) {
      return;
    }

    const rendered = this.mailRenderer.notification(DEFAULT_MAIL_LOCALE, {
      name: user.nickname ?? user.username,
      title: input.title,
      message: input.message,
      url: frontendLink('/'),
    });
    await this.mail.send({ to: user.email, ...rendered });
  }

  async markAsRead(userId: string, notificationId: string): Promise<NotificationPayload> {
    const result = await this.prisma.notification.updateMany({
      where: { id: notificationId, userId },
      data: { read: true },
    });

    if (result.count === 0) {
      throw new NotFoundException('Notification not found');
    }

    const updated = await this.prisma.notification.findUnique({ where: { id: notificationId } });
    if (!updated) {
      throw new NotFoundException('Notification not found');
    }

    return this.toPayload(updated);
  }

  async markAllAsRead(userId: string): Promise<number> {
    const result = await this.prisma.notification.updateMany({
      where: {
        userId,
        read: false,
      },
      data: {
        read: true,
      },
    });

    return result.count;
  }

  private toData(value: Prisma.JsonValue): NotificationData | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as NotificationData)
      : null;
  }

  private toPayload(notification: {
    id: string;
    userId: string;
    title: string;
    message: string;
    type: NotificationType;
    kind: NotificationKind;
    data: Prisma.JsonValue;
    read: boolean;
    createdAt: Date;
  }): NotificationPayload {
    return {
      id: notification.id,
      userId: notification.userId,
      title: notification.title,
      message: notification.message,
      type: notification.type,
      kind: notification.kind,
      data: this.toData(notification.data),
      read: notification.read,
      createdAt: notification.createdAt.toISOString(),
    };
  }
}
