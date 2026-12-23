import { JwtService } from '@nestjs/jwt';
import { isUUID } from 'class-validator';

import { JwtPayload } from '../auth/auth.types';
import { PresenceSocketHandler } from '../presence/presence.types';
import {
  WEBRTC_SERVER_NAMES,
  WebRTCClientEvent,
  WebRTCClientReadyState,
  WebRTCClientSocket,
  WebRTCServerEvent,
  WebRTCServerName,
  WebRTCServerSocket,
} from '../webrtc/server/webrtc.server';
import {
  EventBasedFailurePolicy,
  EventBasedMessage,
  EventBasedWebRTCServer,
  EventBasedWebRTCServerOptions,
} from '../webrtc/server/webrtc.server.event-based';
import { WebRTCService } from '../webrtc/webrtc.service';
import {
  NotificationAuthMessage,
  NotificationPingMessage,
  NotificationServerMessage,
  PresenceSetMessage,
} from './dto/notification-message.dto';
import type { NotificationsService } from './notifications.service';
import { NotificationPayload } from './notifications.types';

type NotificationClientSocket = WebRTCClientSocket<{
  userId: string | null;
  /** The session its token names, if it names one: the socket closes with it. */
  sessionId?: string | undefined;
  connectionId: number;
}>;

type NotificationServerSocket = WebRTCServerSocket<{
  privateClients: Map<string, Set<NotificationClientSocket>>;
}>;

export class NotificationWebRTCServerOptions extends EventBasedWebRTCServerOptions {
  override name: WebRTCServerName = WEBRTC_SERVER_NAMES.user;
  // Frames are parsed before authentication, and the largest a client sends carries one token.
  override maxPayload: number = 16 * 1024;
  // The client speaks only the messages this socket declares; anything else is a client to drop.
  override onUnknownType: EventBasedFailurePolicy = 'close';
}

export class NotificationWebRTCServer extends EventBasedWebRTCServer<
  NotificationWebRTCServerOptions,
  NotificationServerMessage
> {
  private presenceHandler: PresenceSocketHandler | null = null;
  private lastConnectionId = 0;

  constructor(
    webrtcService: WebRTCService,
    whatFor: string,
    private readonly jwtService: JwtService,
    private readonly notificationsService: NotificationsService,
    extraOpts: NotificationWebRTCServerOptions = new NotificationWebRTCServerOptions(),
  ) {
    super(webrtcService, whatFor, extraOpts);

    const serverSocket = this.wss<NotificationServerSocket>();

    serverSocket.privateClients = new Map<string, Set<NotificationClientSocket>>();
  }

  @WebRTCServerEvent('connection')
  protected _internal_notifications_onConnection(
    _serverSocket: NotificationServerSocket,
    clientSocket: NotificationClientSocket,
  ): void {
    clientSocket.userId = null;
    clientSocket.connectionId = ++this.lastConnectionId;
  }

  @WebRTCClientEvent('close')
  protected _internal_notifications_onClosed(socket: NotificationClientSocket): void {
    this.removeClient(socket);
  }

  /** A socket that has not authenticated by the first heartbeat is dropped. */
  protected override mayStayConnected(socket: NotificationClientSocket): boolean {
    return socket.userId !== null;
  }

  @EventBasedMessage('auth', NotificationAuthMessage)
  protected _internal_notifications_onAuth(
    socket: NotificationClientSocket,
    message: NotificationAuthMessage,
  ): void {
    void this.authenticate(socket, message.token);
  }

  @EventBasedMessage('ping', NotificationPingMessage)
  protected _internal_notifications_onPing(socket: NotificationClientSocket): void {
    this.send(socket, { type: 'pong' });
  }

  @EventBasedMessage('presence:set', PresenceSetMessage)
  protected _internal_notifications_onPresenceSet(
    socket: NotificationClientSocket,
    message: PresenceSetMessage,
  ): void {
    if (socket.userId === null || !this.presenceHandler) {
      return;
    }

    this.presenceHandler
      .onSet(socket.userId, socket.connectionId, {
        kind: message.kind,
        releaseId: message.releaseId ?? null,
        projectId: message.projectId ?? null,
      })
      .catch((error) => this.logger.warn(`presence:set failed: ${error}`));
  }

  public setPresenceHandler(handler: PresenceSocketHandler): void {
    this.presenceHandler = handler;
  }

  public sendToUser(userId: string, payload: NotificationPayload): void {
    this.sendMessageToUser(userId, { type: 'notification', payload });
  }

  public sendMessageToUser(userId: string, message: NotificationServerMessage): void {
    const clients = this.wss<NotificationServerSocket>().privateClients.get(userId);
    if (!clients) {
      return;
    }

    for (const client of clients) {
      this.send(client, message);
    }
  }

  /** Whether whoever holds the socket is still signed in; closes it otherwise. */
  private async keepIfActive(
    socket: NotificationClientSocket,
    userId: string,
    sessionId: string | undefined,
  ): Promise<boolean> {
    try {
      if (await this.notificationsService.isActiveUser(userId, sessionId)) {
        return true;
      }
    } catch (error) {
      this.logger.warn(`account lookup failed for user ${userId}: ${error}`);
    }
    socket.close();
    return false;
  }

  public async closeEndedSessions(userId: string): Promise<void> {
    const clients = this.wss<NotificationServerSocket>().privateClients.get(userId) ?? [];
    await Promise.all(
      [...clients].map((client) => this.keepIfActive(client, userId, client.sessionId)),
    );
  }

  private async authenticate(socket: NotificationClientSocket, token: string): Promise<void> {
    let userId: unknown;
    let sid: unknown;

    try {
      ({ sub: userId, sid } = this.jwtService.verify<JwtPayload>(token));
    } catch {
      socket.close();
      return;
    }

    // The signature vouches for who signed the token, not for what it carries.
    if (typeof userId !== 'string' || !isUUID(userId)) {
      socket.close();
      return;
    }
    const sessionId = typeof sid === 'string' && isUUID(sid) ? sid : undefined;

    if (!(await this.keepIfActive(socket, userId, sessionId))) {
      return;
    }

    // A socket registered after it closed is never removed, and its user would stay online.
    if (socket.readyState !== WebRTCClientReadyState.OPEN) {
      return;
    }

    this.registerClient(socket, userId, sessionId);
    // Again now that the end of its session would find it: one that ended since the first look did
    // not.
    if (sessionId !== undefined && !(await this.keepIfActive(socket, userId, sessionId))) {
      return;
    }

    // A client restates its presence on receiving its notifications, and presence drops that
    // for a user it has not opened.
    await this.sendPresenceSnapshot(socket, userId);
    await this.sendInitialNotifications(socket, userId);
  }

  private async sendPresenceSnapshot(
    socket: NotificationClientSocket,
    userId: string,
  ): Promise<void> {
    if (!this.presenceHandler) {
      return;
    }

    try {
      const snapshot = await this.presenceHandler.onSocketOpen(userId, socket.connectionId);
      this.send(socket, {
        type: 'presence:snapshot',
        payload: snapshot,
      });
    } catch (error) {
      this.logger.warn(`presence snapshot failed for user ${userId}: ${error}`);
    }
  }

  private registerClient(
    socket: NotificationClientSocket,
    userId: string,
    sessionId: string | undefined,
  ): void {
    const serverSocket = this.wss<NotificationServerSocket>();

    this.removeClient(socket);

    socket.userId = userId;
    socket.sessionId = sessionId;

    const privateClients =
      serverSocket.privateClients.get(userId) ?? new Set<NotificationClientSocket>();

    privateClients.add(socket);
    serverSocket.privateClients.set(userId, privateClients);
  }

  private removeClient(socket: NotificationClientSocket): void {
    const serverSocket = this.wss<NotificationServerSocket>();

    if (socket.userId === null) {
      return;
    }

    const privateClients = serverSocket.privateClients.get(socket.userId);
    privateClients?.delete(socket);

    if (privateClients?.size === 0) {
      serverSocket.privateClients.delete(socket.userId);
    }

    const userId = socket.userId;
    socket.userId = null;

    this.presenceHandler
      ?.onSocketClose(userId, socket.connectionId)
      .catch((error) => this.logger.warn(`presence close failed: ${error}`));
  }

  private async sendInitialNotifications(
    socket: NotificationClientSocket,
    userId: string,
  ): Promise<void> {
    try {
      const notifications = await this.notificationsService.getUserNotifications(userId);
      this.send(socket, {
        type: 'notifications:init',
        payload: notifications,
      });
    } catch (error) {
      this.logger.warn(`initial notifications failed for user ${userId}: ${error}`);
      this.send(socket, {
        type: 'notifications:init',
        payload: [],
      });
    }
  }
}
