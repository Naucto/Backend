import { NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';

import { uuidOf } from '../../../test/uuid';
import { ACTIVITY_CHANGED, ActivityChangedEvent } from '../../common/domain-events';
import { PrismaService } from '../../prisma/prisma.service';
import { YjsWebRTCServer } from '../../webrtc/server/webrtc.server.yjs';
import { WebRTCService } from '../../webrtc/webrtc.service';
import { WorkSessionService } from './work-session.service';

jest.mock('../../webrtc/server/webrtc.server.yjs');

describe('WorkSessionService', () => {
  let service: WorkSessionService;

  const prismaMock = {
    $connect: jest.fn(),
    $disconnect: jest.fn(),
    workSession: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
      deleteMany: jest.fn(),
    },
  };
  const eventEmitter = { emit: jest.fn() };
  const me = { id: uuidOf(7) } as Parameters<WorkSessionService['join']>[1];

  const collab = (): jest.Mocked<YjsWebRTCServer> => {
    const { instances } = jest.mocked(YjsWebRTCServer).mock;
    return instances[instances.length - 1] as jest.Mocked<YjsWebRTCServer>;
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WorkSessionService,
        {
          provide: PrismaService,
          useValue: prismaMock,
        },
        {
          provide: WebRTCService,
          useValue: {
            registerServer: jest.fn(),
            shutdownAllServers: jest.fn(),
            buildOffer: jest.fn(),
          },
        },
        { provide: EventEmitter2, useValue: eventEmitter },
      ],
    }).compile();

    // Ensure the mock was created without starting a server
    expect(YjsWebRTCServer).toHaveBeenCalledTimes(1);

    service = module.get<WorkSessionService>(WorkSessionService);
  });

  describe('evictEverywhere', () => {
    it('evicts the account from the session of each project it can open, present in it or not', async () => {
      prismaMock.workSession.findMany.mockResolvedValue([
        { projectId: uuidOf(5) },
        { projectId: uuidOf(8) },
      ]);
      const evict = jest.spyOn(service, 'evict').mockResolvedValue(undefined);

      await service.evictEverywhere(uuidOf(7));

      expect(prismaMock.workSession.findMany).toHaveBeenCalledWith({
        where: { project: { collaborators: { some: { id: uuidOf(7) } } } },
        select: { projectId: true },
      });
      expect(evict.mock.calls).toEqual([
        [uuidOf(5), uuidOf(7)],
        [uuidOf(8), uuidOf(7)],
      ]);
    });
  });

  describe('join', () => {
    const HOUR_MS = 60 * 60 * 1000;
    const recorded = (hostId: number, age = 0): object => ({
      id: uuidOf(1),
      projectId: uuidOf(5),
      hostId: uuidOf(hostId),
      roomId: 'room-uuid',
      lastActiveAt: new Date(Date.now() - age),
    });
    const present = (hostId: number, users: number[]): void => {
      prismaMock.workSession.findUnique.mockResolvedValueOnce({
        id: uuidOf(1),
        hostId: uuidOf(hostId),
        users: users.map((id) => ({ id: uuidOf(id) })),
      });
    };
    const joined = {
      where: { projectId: uuidOf(5) },
      data: { users: { connect: { id: uuidOf(7) } }, lastActiveAt: expect.any(Date) },
    };

    it('opens a session with the caller as host when the project has none', async () => {
      prismaMock.workSession.findUnique.mockResolvedValueOnce(null);
      prismaMock.workSession.create.mockResolvedValueOnce(recorded(7));
      present(7, [7]);

      await expect(service.join(uuidOf(5), me)).resolves.toMatchObject({
        roomId: 'room-uuid',
        hostId: uuidOf(7),
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        ACTIVITY_CHANGED,
        new ActivityChangedEvent(uuidOf(7)),
      );
      expect(prismaMock.workSession.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          project: { connect: { id: uuidOf(5) } },
          users: { connect: { id: uuidOf(7) } },
          host: { connect: { id: uuidOf(7) } },
        }),
      });
    });

    it('joins the session a project already has and reports its host', async () => {
      prismaMock.workSession.findUnique.mockResolvedValueOnce(recorded(3));
      prismaMock.workSession.update.mockResolvedValueOnce(recorded(3));
      present(3, [3, 7]);

      await expect(service.join(uuidOf(5), me)).resolves.toMatchObject({
        roomId: 'room-uuid',
        hostId: uuidOf(3),
      });
      expect(prismaMock.workSession.update).toHaveBeenCalledWith(joined);
      expect(prismaMock.workSession.create).not.toHaveBeenCalled();
    });

    it('keeps the room of a session nobody joined or left for hours', async () => {
      prismaMock.workSession.findUnique.mockResolvedValueOnce(recorded(3, 7 * HOUR_MS));
      prismaMock.workSession.update.mockResolvedValueOnce(recorded(3));
      present(3, [3, 7]);

      await expect(service.join(uuidOf(5), me)).resolves.toMatchObject({
        roomId: 'room-uuid',
        hostId: uuidOf(3),
      });
      expect(prismaMock.workSession.create).not.toHaveBeenCalled();
    });

    it('joins the session another collaborator opened at the same moment', async () => {
      prismaMock.workSession.findUnique.mockResolvedValueOnce(null);
      prismaMock.workSession.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('refused', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );
      prismaMock.workSession.update.mockResolvedValueOnce(recorded(3));
      present(3, [3, 7]);

      await expect(service.join(uuidOf(5), me)).resolves.toMatchObject({
        roomId: 'room-uuid',
        hostId: uuidOf(3),
      });
      expect(prismaMock.workSession.update).toHaveBeenCalledWith(joined);
    });

    it('rethrows a creation that failed for another reason', async () => {
      const failure = new Error('database is gone');
      prismaMock.workSession.findUnique.mockResolvedValueOnce(null);
      prismaMock.workSession.create.mockRejectedValueOnce(failure);

      await expect(service.join(uuidOf(5), me)).rejects.toBe(failure);
      expect(prismaMock.workSession.update).not.toHaveBeenCalled();
    });

    it('makes the caller host when the recorded host is no longer present', async () => {
      prismaMock.workSession.findUnique.mockResolvedValueOnce(recorded(3));
      prismaMock.workSession.update.mockResolvedValueOnce(recorded(3));
      present(3, [7]);

      await expect(service.join(uuidOf(5), me)).resolves.toMatchObject({ hostId: uuidOf(7) });
    });
  });

  describe('getInfo', () => {
    it('reports who is in the session of a project, and not its room', async () => {
      const startedAt = new Date();
      prismaMock.workSession.findFirst.mockResolvedValueOnce({
        id: uuidOf(1),
        projectId: uuidOf(5),
        hostId: uuidOf(3),
        roomId: 'room-uuid',
        startedAt,
        users: [{ id: uuidOf(3) }, { id: uuidOf(7) }],
      });

      await expect(service.getInfo(uuidOf(5))).resolves.toEqual({
        users: [uuidOf(3), uuidOf(7)],
        hostId: uuidOf(3),
        project: uuidOf(5),
        startedAt,
      });
    });

    it('reports a project that has no session', async () => {
      prismaMock.workSession.findFirst.mockResolvedValueOnce(null);

      await expect(service.getInfo(uuidOf(5))).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('host election', () => {
    const room = (hostId: number, present: number[]): void => {
      prismaMock.workSession.findFirst.mockResolvedValue({
        id: uuidOf(1),
        projectId: uuidOf(5),
        hostId: uuidOf(hostId),
        users: present.map((id) => ({ id: uuidOf(id) })),
      });
      prismaMock.workSession.update.mockResolvedValue({});
    };
    const after = (hostId: number, present: number[]): void => {
      prismaMock.workSession.findUnique.mockResolvedValue({
        id: uuidOf(1),
        hostId: uuidOf(hostId),
        users: present.map((id) => ({ id: uuidOf(id) })),
      });
    };
    it('hands the room to the lowest present member when the host leaves', async () => {
      room(7, [7, 9, 3]);
      after(7, [9, 3]);

      await service.leave(uuidOf(5), me);

      expect(prismaMock.workSession.update).toHaveBeenLastCalledWith({
        where: { id: uuidOf(1) },
        data: { host: { connect: { id: uuidOf(3) } } },
      });
    });

    it('leaves the host alone when somebody else leaves', async () => {
      room(3, [7, 9, 3]);
      after(3, [9, 3]);

      await service.leave(uuidOf(5), me);

      expect(prismaMock.workSession.update).toHaveBeenCalledTimes(1);
      expect(prismaMock.workSession.update.mock.calls[0]![0].data).not.toHaveProperty('host');
    });

    it('elects when the host is kicked', async () => {
      room(7, [7, 9, 3]);
      after(7, [9, 3]);

      await service.kick(uuidOf(5), uuidOf(7));

      expect(prismaMock.workSession.update).toHaveBeenLastCalledWith({
        where: { id: uuidOf(1) },
        data: { host: { connect: { id: uuidOf(3) } } },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        ACTIVITY_CHANGED,
        new ActivityChangedEvent(uuidOf(7)),
      );
    });

    it('keeps the recorded host over an empty room', async () => {
      room(7, [7]);
      after(7, []);

      await service.leave(uuidOf(5), me);

      expect(prismaMock.workSession.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('evict', () => {
    const recorded = (hostId: number): void => {
      prismaMock.workSession.findFirst.mockResolvedValue({
        id: uuidOf(1),
        projectId: uuidOf(5),
        hostId: uuidOf(hostId),
        roomId: 'known-room',
      });
      prismaMock.workSession.findUnique.mockResolvedValue({
        id: uuidOf(1),
        hostId: uuidOf(hostId),
        users: [{ id: uuidOf(3) }],
      });
    };

    it('moves the session to a room the account does not know, then closes the old one', async () => {
      recorded(3);
      prismaMock.workSession.update.mockImplementation(() => {
        expect(collab().closeTopic).not.toHaveBeenCalled();
        return Promise.resolve({});
      });

      await service.evict(uuidOf(5), uuidOf(7));

      expect(prismaMock.workSession.update).toHaveBeenCalledWith({
        where: { id: uuidOf(1) },
        data: {
          users: { disconnect: { id: uuidOf(7) } },
          lastActiveAt: expect.any(Date),
          roomId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        },
      });
      expect(collab().closeTopic.mock.calls).toEqual([['known-room']]);
    });

    it('hands the session to somebody else when the account hosted it', async () => {
      recorded(7);
      prismaMock.workSession.update.mockResolvedValue({});

      await service.evict(uuidOf(5), uuidOf(7));

      expect(prismaMock.workSession.update).toHaveBeenLastCalledWith({
        where: { id: uuidOf(1) },
        data: { host: { connect: { id: uuidOf(3) } } },
      });
    });

    it('closes the old room even when the election fails, and says it failed', async () => {
      recorded(7);
      const failure = new Error('database is gone');
      prismaMock.workSession.update.mockResolvedValueOnce({}).mockRejectedValueOnce(failure);

      await expect(service.evict(uuidOf(5), uuidOf(7))).rejects.toBe(failure);
      expect(collab().closeTopic).toHaveBeenCalledWith('known-room');
    });

    it('leaves the room alone when an account is only no longer present', async () => {
      recorded(3);
      prismaMock.workSession.update.mockResolvedValue({});

      await service.kick(uuidOf(5), uuidOf(7));

      expect(prismaMock.workSession.update.mock.calls[0]![0].data).not.toHaveProperty('roomId');
      expect(collab().closeTopic).not.toHaveBeenCalled();
    });

    it('has nothing to close on a project without a session', async () => {
      prismaMock.workSession.findFirst.mockResolvedValue(null);

      await expect(service.evict(uuidOf(5), uuidOf(7))).rejects.toBeInstanceOf(NotFoundException);
      expect(collab().closeTopic).not.toHaveBeenCalled();
    });
  });

  describe('sweepAbandoned', () => {
    const olderThan = new Date('2026-10-22T12:00:00Z');

    it('deletes only the stale sessions whose room is empty, and refreshes their members', async () => {
      prismaMock.workSession.findMany.mockResolvedValueOnce([
        { id: uuidOf(1), roomId: 'empty', users: [{ id: uuidOf(3) }, { id: uuidOf(4) }] },
        { id: uuidOf(2), roomId: 'open', users: [{ id: uuidOf(5) }] },
      ]);
      collab().subscriberCount.mockImplementation((roomId) => (roomId === 'open' ? 1 : 0));

      await service.sweepAbandoned(olderThan);

      expect(prismaMock.workSession.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { lastSaveAt: { lt: olderThan } } }),
      );
      expect(prismaMock.workSession.deleteMany).toHaveBeenCalledWith({
        where: { lastSaveAt: { lt: olderThan }, id: { in: [uuidOf(1)] } },
      });
      expect(eventEmitter.emit.mock.calls).toEqual([
        [ACTIVITY_CHANGED, new ActivityChangedEvent(uuidOf(3))],
        [ACTIVITY_CHANGED, new ActivityChangedEvent(uuidOf(4))],
      ]);
    });

    it('deletes nothing when every stale session still has someone connected', async () => {
      prismaMock.workSession.findMany.mockResolvedValueOnce([
        { id: uuidOf(2), roomId: 'open', users: [{ id: uuidOf(5) }] },
      ]);
      collab().subscriberCount.mockReturnValue(1);

      await service.sweepAbandoned(olderThan);

      expect(prismaMock.workSession.deleteMany).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });
});
