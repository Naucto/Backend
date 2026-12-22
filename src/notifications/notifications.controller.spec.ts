import { HttpStatus } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import { uuidOf } from '../../test/uuid';
import { RequestWithUser } from '../auth/auth.types';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

describe('NotificationsController', () => {
  let controller: NotificationsController;
  let notificationsService: {
    createNotification: jest.Mock;
    getWebRTCOffer: jest.Mock;
    markAsRead: jest.Mock;
    markAllAsRead: jest.Mock;
  };

  const request = {
    user: {
      id: uuidOf(42),
    },
  } as RequestWithUser;

  const notificationPayload = {
    id: uuidOf(7),
    userId: uuidOf(42),
    title: 'Build complete',
    message: 'Your build is ready.',
    type: 'INFO' as const,
    kind: 'GENERIC' as const,
    data: null,
    read: false,
    createdAt: '2026-06-07T09:00:00.000Z',
  };

  beforeEach(async () => {
    notificationsService = {
      createNotification: jest.fn(),
      getWebRTCOffer: jest.fn(),
      markAsRead: jest.fn(),
      markAllAsRead: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [NotificationsController],
      providers: [
        {
          provide: NotificationsService,
          useValue: notificationsService,
        },
      ],
    }).compile();

    controller = module.get<NotificationsController>(NotificationsController);
  });

  it('should return the notification websocket offer', () => {
    const offer = {
      signaling: ['ws://localhost:4098'],
      maxConns: 50,
      peerOpts: { config: { iceServers: [] } },
    };
    notificationsService.getWebRTCOffer.mockReturnValue(offer);

    expect(controller.getWebRTCOffer()).toEqual({
      statusCode: HttpStatus.OK,
      message: 'Notification websocket configuration retrieved',
      data: offer,
    });
  });

  it('should create a test notification for the current user', async () => {
    notificationsService.createNotification.mockResolvedValue(notificationPayload);

    await expect(
      controller.sendTestNotification(request, {
        title: 'Build complete',
        message: 'Your build is ready.',
        type: 'INFO',
      }),
    ).resolves.toEqual({
      statusCode: HttpStatus.OK,
      message: 'Notification sent',
      data: notificationPayload,
    });

    expect(notificationsService.createNotification).toHaveBeenCalledWith({
      userId: uuidOf(42),
      actorId: uuidOf(42),
      title: 'Build complete',
      message: 'Your build is ready.',
      type: 'INFO',
    });
  });

  it('should mark a notification as read for the current user', async () => {
    notificationsService.markAsRead.mockResolvedValue({
      ...notificationPayload,
      read: true,
    });

    await expect(controller.markAsRead(request, uuidOf(7))).resolves.toEqual({
      statusCode: HttpStatus.OK,
      message: 'Notification marked as read',
      data: {
        ...notificationPayload,
        read: true,
      },
    });

    expect(notificationsService.markAsRead).toHaveBeenCalledWith(uuidOf(42), uuidOf(7));
  });

  it('should mark all notifications as read for the current user', async () => {
    notificationsService.markAllAsRead.mockResolvedValue(3);

    await expect(controller.markAllAsRead(request)).resolves.toEqual({
      statusCode: HttpStatus.OK,
      message: 'Notifications marked as read',
      data: { count: 3 },
    });
    expect(notificationsService.markAllAsRead).toHaveBeenCalledWith(uuidOf(42));
  });
});
