import { Logger, NotFoundException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { I18nModule } from 'nestjs-i18n';

import { uuidOf } from '../../test/uuid';
import { MailService } from '../mail/mail.service';
import { MAIL_I18N_OPTIONS } from '../mail/mail-i18n';
import { MailRenderer } from '../mail/mail-renderer.service';
import { PrismaService } from '../prisma/prisma.service';
import { VisibilityService } from '../visibility/visibility.service';
import { WebRTCService } from '../webrtc/webrtc.service';
import { NotificationsService } from './notifications.service';
import { CreateNotificationInput, NOTIFICATION_KINDS } from './notifications.types';

const mockNotificationServer = {
  sendToUser: jest.fn(),
};

jest.mock('./notifications.webrtc-server', () => ({
  NotificationWebRTCServer: jest.fn().mockImplementation(() => mockNotificationServer),
}));

describe('NotificationsService', () => {
  let service: NotificationsService;
  let prisma: {
    $transaction: jest.Mock;
    notification: {
      create: jest.Mock;
      deleteMany: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
      updateMany: jest.Mock;
    };
    user: {
      findUnique: jest.Mock;
    };
  };
  let webrtcService: { buildOffer: jest.Mock };
  let mail: { enabled: boolean; send: jest.Mock };
  const visibility = { canSee: jest.fn() };

  const notificationRecord = {
    id: uuidOf(7),
    userId: uuidOf(42),
    title: 'Build complete',
    message: 'Your build is ready.',
    type: 'INFO' as const,
    kind: 'GENERIC' as const,
    data: null,
    read: false,
    createdAt: new Date('2026-06-07T09:00:00.000Z'),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    prisma = {
      $transaction: jest.fn(async (callback: (tx: typeof prisma) => Promise<unknown>) =>
        callback(prisma),
      ),
      notification: {
        create: jest.fn(),
        deleteMany: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
      },
    };

    webrtcService = {
      buildOffer: jest.fn(),
    };

    // Disabled unless a test turns it on, so the cases about storage never look a recipient up.
    mail = { enabled: false, send: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      imports: [I18nModule.forRoot(MAIL_I18N_OPTIONS)],
      providers: [
        NotificationsService,
        MailRenderer,
        {
          provide: PrismaService,
          useValue: prisma,
        },
        {
          provide: WebRTCService,
          useValue: webrtcService,
        },
        {
          provide: JwtService,
          useValue: {},
        },
        {
          provide: MailService,
          useValue: mail,
        },
        {
          provide: VisibilityService,
          useValue: visibility,
        },
      ],
    }).compile();
    await module.init();

    service = module.get<NotificationsService>(NotificationsService);
  });

  it('should build a websocket offer from the notification server', () => {
    const offer = { signaling: ['ws://localhost:4098'] };
    webrtcService.buildOffer.mockReturnValue(offer);

    expect(service.getWebRTCOffer()).toBe(offer);
    expect(webrtcService.buildOffer).toHaveBeenCalledWith(mockNotificationServer);
  });

  it.each([
    ['a live account', { deletedAt: null }, true],
    ['a deleted account', { deletedAt: new Date('2026-09-01T00:00:00Z') }, false],
    ['an account that is gone', null, false],
  ])('should tell whether a user can still sign in (%s)', async (_case, row, active) => {
    prisma.user.findUnique.mockResolvedValue(row);

    await expect(service.isActiveUser(uuidOf(42))).resolves.toBe(active);
    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: uuidOf(42) },
      select: { deletedAt: true },
    });
  });

  it('should return the latest notifications as API payloads', async () => {
    prisma.notification.findMany.mockResolvedValue([notificationRecord]);

    await expect(service.getUserNotifications(uuidOf(42))).resolves.toEqual([
      {
        id: uuidOf(7),
        userId: uuidOf(42),
        title: 'Build complete',
        message: 'Your build is ready.',
        type: 'INFO',
        kind: 'GENERIC',
        data: null,
        read: false,
        createdAt: '2026-06-07T09:00:00.000Z',
      },
    ]);

    expect(prisma.notification.findMany).toHaveBeenCalledWith({
      where: { userId: uuidOf(42) },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  });

  it('logs a notification it cannot write instead of raising it', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    prisma.$transaction.mockRejectedValueOnce(new Error('database down'));

    await expect(
      service.notifyBestEffort({
        userId: uuidOf(42),
        actorId: null,
        title: 'Hi',
        message: 'Hello',
        type: 'INFO',
      }),
    ).resolves.toBeUndefined();

    expect(warned).toHaveBeenCalledTimes(1);
    warned.mockRestore();
  });

  it('should create a notification, prune old records, and send it in realtime', async () => {
    prisma.notification.create.mockResolvedValue(notificationRecord);
    prisma.notification.findMany.mockResolvedValue([{ id: uuidOf(1) }, { id: uuidOf(2) }]);
    prisma.notification.deleteMany.mockResolvedValue({ count: 2 });

    await expect(
      service.createNotification({
        userId: uuidOf(42),
        actorId: null,
        title: 'Build complete',
        message: 'Your build is ready.',
        type: 'INFO',
      }),
    ).resolves.toEqual({
      id: uuidOf(7),
      userId: uuidOf(42),
      title: 'Build complete',
      message: 'Your build is ready.',
      type: 'INFO',
      kind: 'GENERIC',
      data: null,
      read: false,
      createdAt: '2026-06-07T09:00:00.000Z',
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.notification.create).toHaveBeenCalledWith({
      data: {
        userId: uuidOf(42),
        title: 'Build complete',
        message: 'Your build is ready.',
        type: 'INFO',
        kind: 'GENERIC',
      },
    });
    expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: [uuidOf(1), uuidOf(2)] },
      },
    });
    expect(mockNotificationServer.sendToUser).toHaveBeenCalledWith(
      uuidOf(42),
      expect.objectContaining({ id: uuidOf(7), userId: uuidOf(42) }),
    );
  });

  it.each([
    ['delivers what someone they see caused', true],
    ['leaves nothing of what someone they do not see caused', false],
  ])('%s', async (_case, seen) => {
    visibility.canSee.mockResolvedValue(seen);
    prisma.notification.create.mockResolvedValue(notificationRecord);
    prisma.notification.findMany.mockResolvedValue([{ id: uuidOf(1) }]);

    await expect(
      service.createNotification({
        userId: uuidOf(42),
        actorId: uuidOf(9),
        title: 'Build complete',
        message: 'Your build is ready.',
        type: 'INFO',
      }),
    ).resolves.toMatchObject({ id: uuidOf(7) });

    expect(visibility.canSee).toHaveBeenCalledWith({
      viewerId: uuidOf(42),
      personId: uuidOf(9),
      sight: 'person',
    });
    // A full bell takes the same three statements either way: only what is dropped changes.
    expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [seen ? uuidOf(1) : uuidOf(7)] } },
    });
    expect(mockNotificationServer.sendToUser).toHaveBeenCalledTimes(seen ? 1 : 0);
  });

  it('should persist the kind and data payload when provided', async () => {
    prisma.notification.create.mockResolvedValue({
      ...notificationRecord,
      kind: 'FRIEND_REQUEST',
      data: { requestId: uuidOf(3), fromUserId: uuidOf(9) },
    });
    prisma.notification.findMany.mockResolvedValue([]);

    const payload = await service.createNotification({
      userId: uuidOf(42),
      actorId: null,
      title: 'New friend request',
      message: 'x wants to be your friend',
      type: 'INFO',
      kind: 'FRIEND_REQUEST',
      data: { requestId: uuidOf(3), fromUserId: uuidOf(9) },
    });

    expect(prisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: 'FRIEND_REQUEST',
        data: { requestId: uuidOf(3), fromUserId: uuidOf(9) },
      }),
    });
    expect(payload.kind).toBe('FRIEND_REQUEST');
    expect(payload.data).toEqual({ requestId: uuidOf(3), fromUserId: uuidOf(9) });
  });

  it('should not prune when the user has no extra notifications', async () => {
    prisma.notification.create.mockResolvedValue(notificationRecord);
    prisma.notification.findMany.mockResolvedValue([]);

    await service.createNotification({
      userId: uuidOf(42),
      actorId: null,
      title: 'Build complete',
      message: 'Your build is ready.',
      type: 'INFO',
    });

    expect(prisma.notification.deleteMany).not.toHaveBeenCalled();
  });

  it('should mark one notification as read', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 1 });
    prisma.notification.findUnique.mockResolvedValue({
      ...notificationRecord,
      read: true,
    });

    await expect(service.markAsRead(uuidOf(42), uuidOf(7))).resolves.toEqual({
      id: uuidOf(7),
      userId: uuidOf(42),
      title: 'Build complete',
      message: 'Your build is ready.',
      type: 'INFO',
      kind: 'GENERIC',
      data: null,
      read: true,
      createdAt: '2026-06-07T09:00:00.000Z',
    });

    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { id: uuidOf(7), userId: uuidOf(42) },
      data: { read: true },
    });
  });

  it('should reject notifications owned by another user', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.markAsRead(uuidOf(42), uuidOf(7))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { id: uuidOf(7), userId: uuidOf(42) },
      data: { read: true },
    });
    expect(prisma.notification.findUnique).not.toHaveBeenCalled();
  });

  it('should mark all unread notifications as read', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 3 });

    await expect(service.markAllAsRead(uuidOf(42))).resolves.toBe(3);
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: {
        userId: uuidOf(42),
        read: false,
      },
      data: {
        read: true,
      },
    });
  });

  describe('mailing a notification', () => {
    const recipient = {
      email: 'ada@example.com',
      username: 'ada',
      nickname: 'Ada',
      emailNotifications: true,
      emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
      deletedAt: null,
    };

    const notify = async (
      overrides: Partial<Pick<CreateNotificationInput, 'title' | 'message' | 'kind'>> = {},
    ): Promise<void> => {
      prisma.notification.create.mockResolvedValue(notificationRecord);
      prisma.notification.findMany.mockResolvedValue([]);
      await service.createNotification({
        userId: uuidOf(42),
        actorId: null,
        title: 'Build complete',
        message: 'Your build is ready.',
        type: 'INFO',
        kind: 'MODERATION',
        ...overrides,
      });
      // The mail goes out after the call answers.
      await new Promise((resolve) => setImmediate(resolve));
    };

    beforeEach(() => {
      mail.enabled = true;
    });

    it('should mail a moderation notice as staff wrote it', async () => {
      prisma.user.findUnique.mockResolvedValue(recipient);

      await notify({
        title: 'Your game was hidden',
        message: 'Your game doesnt respect the rules',
      });

      expect(mail.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'ada@example.com',
          subject: 'Your game was hidden',
          text: expect.stringContaining('Your game doesnt respect the rules'),
        }),
      );
    });

    it.each(NOTIFICATION_KINDS.filter((kind) => kind !== 'MODERATION' && kind !== 'FEATURED'))(
      'should keep a %s notification in the app and mail nothing',
      async (kind) => {
        await notify({ kind });

        expect(prisma.user.findUnique).not.toHaveBeenCalled();
        expect(mail.send).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['who turned these mails off', { emailNotifications: false }],
      ['whose address is not confirmed', { emailVerifiedAt: null }],
      ['who deleted the account', { deletedAt: new Date() }],
    ])('should mail nobody %s', async (_case, override) => {
      prisma.user.findUnique.mockResolvedValue({ ...recipient, ...override });

      await notify();

      expect(mail.send).not.toHaveBeenCalled();
    });

    it('should still deliver the notification when its mail fails', async () => {
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      prisma.user.findUnique.mockResolvedValue(recipient);
      mail.send.mockRejectedValueOnce(new Error('smtp down'));

      await notify();

      expect(mockNotificationServer.sendToUser).toHaveBeenCalled();
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('smtp down'));
      warned.mockRestore();
    });

    it('should not look the recipient up when mail is disabled', async () => {
      mail.enabled = false;

      await notify();

      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });
  });
});
