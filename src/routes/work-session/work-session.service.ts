import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, WorkSession } from '@prisma/client';
import { randomUUID } from 'crypto';

import { UserDto } from '../../auth/dto/user.dto';
import { ACTIVITY_CHANGED, ActivityChangedEvent } from '../../common/domain-events';
import { compareIds } from '../../common/ids';
import { isUniqueViolation, PrismaService } from '../../prisma/prisma.service';
import { YjsWebRTCServer } from '../../webrtc/server/webrtc.server.yjs';
import { WebRTCService } from '../../webrtc/webrtc.service';
import { FetchWorkSessionDto } from './dto/fetch-work-session.dto';
import { JoinWorkSessionDto } from './dto/join-work-session.dto';

@Injectable()
export class WorkSessionService {
  private readonly _logger: Logger = new Logger(WorkSessionService.name);
  private readonly _collabServer: YjsWebRTCServer;

  constructor(
    private prismaService: PrismaService,
    private webrtcService: WebRTCService,
    private eventEmitter: EventEmitter2,
  ) {
    this._collabServer = new YjsWebRTCServer(webrtcService, 'Collaboration');
  }

  /**
   * The host is always somebody present. When the recorded one has gone, the present member whose
   * id sorts first takes over: arbitrary but deterministic, so two peers reporting the same drop
   * agree on who.
   */
  private async electHost(sessionId: string): Promise<string> {
    const session = await this.prismaService.workSession.findUnique({
      where: { id: sessionId },
      include: { users: { select: { id: true } } },
    });
    if (!session) {
      throw new NotFoundException(`Work session ${sessionId} not found`);
    }
    if (session.users.some((user) => user.id === session.hostId)) {
      return session.hostId;
    }

    const next = session.users.map((user) => user.id).sort(compareIds)[0];
    if (next === undefined) {
      return session.hostId;
    }

    this._logger.log(`Host #${session.hostId} left work session ${sessionId}, #${next} takes over`);
    await this.prismaService.workSession.update({
      where: { id: sessionId },
      data: { host: { connect: { id: next } } },
    });

    return next;
  }

  async join(projectId: string, user: UserDto): Promise<JoinWorkSessionDto> {
    const joinExisting = (): Promise<WorkSession> =>
      this.prismaService.workSession.update({
        where: { projectId },
        data: {
          users: { connect: { id: user.id } },
          lastActiveAt: new Date(),
        },
      });

    let workSession = await this.prismaService.workSession.findUnique({
      where: { projectId },
    });

    if (workSession) {
      this._logger.log(`Joining existing worksession for project ${projectId}`);

      workSession = await joinExisting();
    } else {
      this._logger.log(`Creating a new worksession for project ${projectId}`);

      try {
        workSession = await this.prismaService.workSession.create({
          data: {
            project: { connect: { id: projectId } },
            startedAt: new Date(),
            users: { connect: { id: user.id } },
            host: { connect: { id: user.id } },
          },
        });
      } catch (error) {
        // A project has one work session: of two collaborators who open it together, the one whose creation is refused joins the other's.
        if (!isUniqueViolation(error)) {
          throw error;
        }

        workSession = await joinExisting();
      }
    }

    this._logger.log(`Yielding worksession with roomId=${workSession.roomId} to user #${user.id}`);

    const response = new JoinWorkSessionDto();

    response.roomId = workSession.roomId;
    response.hostId = await this.electHost(workSession.id);
    response.webrtcOffer = this.webrtcService.buildOffer(this._collabServer);

    this.eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(user.id));

    return response;
  }

  private async requireSession(projectId: string): Promise<WorkSession> {
    const workSession = await this.prismaService.workSession.findFirst({
      where: { projectId },
    });

    if (!workSession) {
      throw new NotFoundException(`Work session for project ID ${projectId} not found`);
    }

    return workSession;
  }

  private async takeOut(
    sessionId: string,
    userId: string,
    changes: Pick<Prisma.WorkSessionUpdateInput, 'roomId'> = {},
  ): Promise<void> {
    await this.prismaService.workSession.update({
      where: { id: sessionId },
      data: {
        users: {
          disconnect: { id: userId },
        },
        lastActiveAt: new Date(),
        ...changes,
      },
    });
    await this.electHost(sessionId);

    this.eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(userId));
  }

  /** Records that an account is no longer present. It keeps its access, and may join again. */
  async kick(projectId: string, userId: string): Promise<void> {
    const workSession = await this.requireSession(projectId);

    await this.takeOut(workSession.id, userId);
  }

  /**
   * Takes out an account that lost its access to the project, once the loss is written.
   *
   * Edits travel from peer to peer over channels this server cannot cut, and the account knows the
   * id of the room. So the session moves to a room it does not know: every socket of the old one is
   * closed, each client asks to join again as it reconnects, and the account is refused where the
   * others are given the new room.
   */
  async evict(projectId: string, userId: string): Promise<void> {
    const workSession = await this.requireSession(projectId);

    try {
      await this.takeOut(workSession.id, userId, { roomId: randomUUID() });
    } finally {
      this._collabServer.closeTopic(workSession.roomId);
    }
  }

  /**
   * Evicts an account that may no longer join any work session. Read from the projects it can open
   * and not from who is present: a tab that closes marks the account absent while another stays.
   */
  async evictEverywhere(userId: string): Promise<void> {
    const sessions = await this.prismaService.workSession.findMany({
      where: { project: { collaborators: { some: { id: userId } } } },
      select: { projectId: true },
    });
    for (const { projectId } of sessions) {
      await this.evict(projectId, userId);
    }
  }

  async sweepAbandoned(olderThan: Date): Promise<void> {
    const where = { lastSaveAt: { lt: olderThan } };
    const abandoned = (
      await this.prismaService.workSession.findMany({
        where,
        select: { id: true, roomId: true, users: { select: { id: true } } },
      })
    ).filter((session) => this._collabServer.subscriberCount(session.roomId) === 0);

    if (abandoned.length === 0) {
      return;
    }

    await this.prismaService.workSession.deleteMany({
      where: { ...where, id: { in: abandoned.map((session) => session.id) } },
    });

    for (const session of abandoned) {
      for (const user of session.users) {
        this.eventEmitter.emit(ACTIVITY_CHANGED, new ActivityChangedEvent(user.id));
      }
    }
  }

  async leave(projectId: string, user: UserDto): Promise<void> {
    await this.kick(projectId, user.id);
  }

  /**
   * Who is in the session, never the id of its room: `join` alone gives it, since it is what keeps
   * out an account that may still read the project, a suspended one.
   */
  async getInfo(projectId: string): Promise<FetchWorkSessionDto> {
    const workSession = await this.prismaService.workSession.findFirst({
      where: { projectId },
      include: { users: { select: { id: true } } },
    });

    if (!workSession) {
      throw new NotFoundException(`Work session for project ID ${projectId} not found`);
    }

    return {
      users: workSession.users.map((user) => user.id),
      hostId: workSession.hostId,
      project: workSession.projectId,
      startedAt: workSession.startedAt,
    };
  }
}
