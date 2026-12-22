import { setTimeout as sleep } from 'node:timers/promises';

import { HttpStatus, Type } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';
import { WebSocket } from 'ws';

import { compareIds } from '../../src/common/ids';
import { PRESENCE_RESYNC_AFTER_MS, PresenceService } from '../../src/presence/presence.service';
import { MultiplayerService } from '../../src/routes/multiplayer/multiplayer.service';
import { TwinApp } from './twin-app';

/**
 * What stands between Ana and Bob once Ana hides:
 *
 * - `blocked`: Ana blocked Bob, and goes on doing things.
 * - `away`: Ana closed every tab, which ends the sessions they host, and does nothing more. What Bob
 *   may take the first for.
 * - `visible`: nothing, and Ana goes on doing things. What Bob would receive if nothing hid Ana.
 */
export type TwinMode = 'blocked' | 'away' | 'visible';

export interface Answer {
  request: string;
  status: number;
  body: unknown;
}

/** All that reached one person, in order. */
export interface Transcript {
  answers: Answer[];
  messages: unknown[];
}

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

const POLL_MS = 10;
const SETTLE_TIMEOUT_MS = 10_000;

interface Activity {
  latest: string | null;
  busy: string[] | null;
}

/** One browser tab: a notifications socket. */
export class Tab {
  constructor(private readonly socket: WebSocket) {}

  play(releaseId: string): void {
    this.socket.send(JSON.stringify({ type: 'presence:set', kind: 'PLAYING', releaseId }));
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) {
      return;
    }
    const closed = new Promise((resolve) => this.socket.once('close', resolve));
    this.socket.close();
    await closed;
  }
}

export class Person {
  readonly transcript: Transcript = { answers: [], messages: [] };
  private readonly tabs: Tab[] = [];
  private readonly token: string;

  constructor(
    private readonly app: TwinApp,
    readonly id: string,
    readonly username: string,
    email: string,
    private readonly settle: () => Promise<void>,
  ) {
    this.token = app.tokenOf({ id, email });
  }

  private async send(method: Method, path: string, body?: object): Promise<Answer> {
    const response = await request(this.app.nest.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${this.token}`)
      // One kept alive would hold the application open for seconds when it closes.
      .set('Connection', 'close')
      .send(body);
    const answer = {
      request: `${method.toUpperCase()} ${path}`,
      status: response.status,
      body: response.body as unknown,
    };
    this.transcript.answers.push(answer);
    await this.settle();
    return answer;
  }

  get(path: string): Promise<Answer> {
    return this.send('get', path);
  }

  post(path: string, body?: object): Promise<Answer> {
    return this.send('post', path, body);
  }

  patch(path: string, body?: object): Promise<Answer> {
    return this.send('patch', path, body);
  }

  put(path: string, body?: object): Promise<Answer> {
    return this.send('put', path, body);
  }

  delete(path: string, body?: object): Promise<Answer> {
    return this.send('delete', path, body);
  }

  /** Opens a tab and waits for what a tab receives on opening. */
  async connect(): Promise<Tab> {
    const socket = new WebSocket(this.app.notificationsUrl);
    const opened = new Promise<void>((resolve, reject) => {
      socket.on('error', reject);
      socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token: this.token })));
      socket.on('message', (raw: Buffer) => {
        const message = JSON.parse(raw.toString()) as { type: string };
        this.transcript.messages.push(message);
        if (message.type === 'notifications:init') {
          resolve();
        }
      });
    });
    await opened;
    const tab = new Tab(socket);
    this.tabs.push(tab);
    await this.settle();
    return tab;
  }

  /** Closes every tab still open. */
  async disconnect(): Promise<void> {
    await Promise.all(this.tabs.splice(0).map((tab) => tab.close()));
    await this.settle();
  }
}

/** One run of a script: three friends of each other in an otherwise empty database. */
export class TwinWorld {
  ana!: Person;
  bob!: Person;
  cleo!: Person;
  private elapsedMs = 0;
  private lastMomentMs = 0;

  private constructor(
    private readonly app: TwinApp,
    private readonly observer: Client,
    readonly mode: TwinMode,
  ) {}

  static async open(app: TwinApp, mode: TwinMode): Promise<TwinWorld> {
    await app.reset();
    const observer = new Client({ connectionString: app.databaseUrl });
    await observer.connect();
    const world = new TwinWorld(app, observer, mode);
    world.ana = await world.person('ana');
    world.bob = await world.person('bob');
    world.cleo = await world.person('cleo');
    for (const [one, other] of [
      [world.ana, world.bob],
      [world.ana, world.cleo],
      [world.bob, world.cleo],
    ] as const) {
      await world.befriend(one, other);
    }
    return world;
  }

  get prisma(): TwinApp['prisma'] {
    return this.app.prisma;
  }

  service<T>(type: Type<T>): T {
    return this.app.nest.get(type, { strict: false });
  }

  async person(username: string): Promise<Person> {
    const email = `${username}@twins.invalid`;
    const { id } = await this.prisma.user.create({ data: { username, email } });
    return new Person(this.app, id, username, email, () => this.settle());
  }

  /**
   * Now, and never the same millisecond twice: lists are ordered by date, so two rows of one moment
   * would come in one order in one run and in the other in the next.
   */
  private nextMoment(): Date {
    this.lastMomentMs = Math.max(Date.now(), this.lastMomentMs + 1);
    return new Date(this.lastMomentMs);
  }

  async befriend(one: Person, other: Person): Promise<void> {
    const [userAId, userBId] = [one.id, other.id].sort(compareIds) as [string, string];
    await this.prisma.friendship.create({
      data: { userAId, userBId, createdAt: this.nextMoment() },
    });
  }

  /** A game on the hub, and its id. */
  async game(owner: Person, name: string): Promise<string> {
    const publishedAt = this.nextMoment();
    const { id } = await this.prisma.project.create({
      data: {
        name,
        publishedName: name,
        shortDesc: name,
        userId: owner.id,
        collaborators: { connect: { id: owner.id } },
        publishedAt,
        firstPublishedAt: publishedAt,
      },
    });
    return id;
  }

  /** What the room server does once a host is gone. No tab here holds a room for it to notice. */
  private async endSessionsOf(host: Person): Promise<void> {
    const hosted = await this.prisma.gameSession.findMany({
      where: { hostId: host.id, endedAt: null },
      select: { sessionId: true },
    });
    for (const { sessionId } of hosted) {
      await this.service(MultiplayerService).endSession(sessionId);
    }
  }

  /** Through the route, which has to grant it: a script proves nothing of a block refused. */
  private async setBlock(
    method: 'put' | 'delete',
    blocker: Person,
    blocked: Person,
  ): Promise<void> {
    const { request, status, body } = await blocker[method](`/blocks/${blocked.id}`);
    if (status !== HttpStatus.NO_CONTENT) {
      throw new Error(`${request} answered ${status}: ${JSON.stringify(body)}`);
    }
  }

  block(blocker: Person, blocked: Person): Promise<void> {
    return this.setBlock('put', blocker, blocked);
  }

  unblock(blocker: Person, blocked: Person): Promise<void> {
    return this.setBlock('delete', blocker, blocked);
  }

  /** Ana leaves Bob's sight, each world in its way. */
  async hide(): Promise<void> {
    if (this.mode === 'blocked') {
      await this.block(this.ana, this.bob);
    } else if (this.mode === 'away') {
      await this.ana.disconnect();
      await this.endSessionsOf(this.ana);
    }
    await this.settle();
  }

  /** Ana comes back into Bob's sight. */
  async reveal(): Promise<void> {
    if (this.mode === 'blocked') {
      await this.unblock(this.ana, this.bob);
    } else if (this.mode === 'away') {
      await this.ana.connect();
    }
    await this.settle();
  }

  /** What Ana does while hidden, and Bob must not notice. Away, Ana does nothing. */
  async unseen(act: () => Promise<unknown>): Promise<void> {
    if (this.mode !== 'away') {
      await act();
      await this.settle();
    }
  }

  /**
   * What would have to happen by itself for Bob to receive what a block gives them, where a block
   * does more than hide Ana. Only away: blocked, the block does it.
   */
  async ordinarily(act: () => Promise<unknown>): Promise<void> {
    if (this.mode === 'away') {
      await act();
      await this.settle();
    }
  }

  /** Two minutes pass: everyone's presence is derived again from the database. */
  async resync(): Promise<void> {
    // Later than the last time too, or whoever that one refreshed would still be fresh.
    this.elapsedMs += PRESENCE_RESYNC_AFTER_MS + 1;
    const later = Date.now() + this.elapsedMs;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await this.service(PresenceService).resyncStale();
    } finally {
      clock.mockRestore();
    }
    await this.settle();
  }

  /**
   * Waits until the application has nothing left to do: no query runs and none has started since
   * the last look, twice. What a step pushes thus always lands before the next step begins.
   */
  async settle(): Promise<void> {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    let last: string | null = null;
    for (let quiet = 0; quiet < 2; ) {
      await sleep(POLL_MS);
      const { rows } = await this.observer.query<Activity>(`
        SELECT max(query_start)::text AS latest,
               array_remove(array_agg(CASE WHEN state <> 'idle' THEN state || ': ' || query END), NULL)
                 AS busy
        FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()`);
      const seen = rows[0] ?? { latest: null, busy: null };
      const isQuiet = !seen.busy?.length && seen.latest === last;
      last = seen.latest;
      quiet = isQuiet ? quiet + 1 : 0;
      if (Date.now() > deadline) {
        throw new Error(`The application never settled. Still running: ${seen.busy?.join('\n')}`);
      }
    }
  }

  async close(): Promise<void> {
    for (const person of [this.ana, this.bob, this.cleo]) {
      await person.disconnect();
    }
    await this.observer.end();
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const DATE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;
const JOIN_CODE = /(?<="joinCode":")[^"]+/g;
const TOKEN = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;

/**
 * The transcript with what two runs cannot share taken out: dates, tokens, join codes, and ids, each
 * replaced by the order it first appears in. Names stay: both runs call people and games the same.
 */
export function comparable(transcript: Transcript): Transcript {
  const ids = new Map<string, string>();
  const text = JSON.stringify(transcript)
    .replace(TOKEN, 'token')
    .replace(JOIN_CODE, 'code')
    .replace(DATE, 'date')
    .replace(UUID, (id) => {
      const label = ids.get(id) ?? `id-${ids.size + 1}`;
      ids.set(id, label);
      return label;
    });

  return JSON.parse(text) as Transcript;
}

/** Something Bob does while Ana hides from them. See `AGENTS.md`, _Who sees whom_. */
export interface TwinScript {
  play: (world: TwinWorld) => Promise<void>;
}

/** All that Bob receives when the script is played in this mode. */
export async function playTwin(
  app: TwinApp,
  script: TwinScript,
  mode: TwinMode,
): Promise<Transcript> {
  const world = await TwinWorld.open(app, mode);
  try {
    await script.play(world);
    return comparable(world.bob.transcript);
  } finally {
    await world.close();
  }
}
