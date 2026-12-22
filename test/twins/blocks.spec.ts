import { Prisma } from '@prisma/client';
import request from 'supertest';

import { FriendsService } from '../../src/routes/friends/friends.service';
import { HubService } from '../../src/routes/project/hub.service';
import { AccountDeletionService } from '../../src/routes/user/account-deletion.service';
import { BlocksService } from '../../src/visibility/blocks.service';
import { visibleTo, visibleToSql } from '../../src/visibility/visible-to';
import { describeWithDatabase, useTwinApp } from './twin-app';
import { Person, TwinWorld } from './twin-world';

/** What the twin runs do not look at: the side that blocks, a third person, and how a block ends. */
jest.setTimeout(30_000);

describeWithDatabase('a block', () => {
  const app = useTwinApp();

  let world: TwinWorld;
  let ana: Person;
  let bob: Person;
  let cleo: Person;

  beforeEach(async () => {
    world = await TwinWorld.open(app(), 'blocked');
    ({ ana, bob, cleo } = world);
  });
  afterEach(() => world.close());

  const blocks = (): BlocksService => world.service(BlocksService);
  /** What `person` receives on their sockets while `act` runs. */
  const receivedBy = async (person: Person, act: () => Promise<unknown>): Promise<unknown[]> => {
    const before = person.transcript.messages.length;
    await act();
    await world.settle();
    return person.transcript.messages.slice(before);
  };
  const idsIn = (body: unknown): string[] => (body as { id: string }[]).map(({ id }) => id);
  const online = async (viewer: Person): Promise<string[]> =>
    ((await viewer.get('/presence/friends')).body as { userId: string }[]).map(
      ({ userId }) => userId,
    );
  const bellOf = async (person: Person): Promise<string[]> =>
    (await world.prisma.notification.findMany({ where: { userId: person.id } })).map(
      ({ kind }) => kind,
    );
  const pairOf = (one: Person, other: Person): object => ({
    userAId: { in: [one.id, other.id] },
    userBId: { in: [one.id, other.id] },
  });
  const offline = (person: Person): object => ({
    type: 'presence:offline',
    payload: { userId: person.id },
  });

  it('tells each side once that the other is offline, and nothing after that', async () => {
    const game = await world.game(cleo, 'Asteroids');
    const tab = await ana.connect();
    const otherTab = await bob.connect();
    const [toA, toB] = [ana.transcript.messages.length, bob.transcript.messages.length];

    await world.hide();
    await blocks().block(ana.id, bob.id);
    tab.play(game);
    otherTab.play(game);
    await world.resync();
    await ana.disconnect();
    await bob.disconnect();

    expect(bob.transcript.messages.slice(toB)).toEqual([offline(ana)]);
    expect(ana.transcript.messages.slice(toA)).toEqual([offline(bob)]);
  });

  it('says nothing to someone who was not a friend', async () => {
    const dan = await world.person('dan');
    await ana.connect();
    await dan.connect();

    expect(await receivedBy(dan, () => blocks().block(ana.id, dan.id))).toEqual([]);
    expect(await receivedBy(dan, () => blocks().unblock(ana.id, dan.id))).toEqual([]);
    await dan.disconnect();
  });

  it('says nothing to whoever blocked when the other ends the friendship', async () => {
    await ana.connect();
    await bob.connect();
    await world.hide();

    expect(await receivedBy(ana, () => bob.delete(`/friends/${ana.id}`))).toEqual([]);
  });

  it('takes the person out of all that whoever blocked them reads', async () => {
    const game = await world.game(cleo, 'Asteroids');
    await world.prisma.gameSession.create({
      data: {
        hostId: bob.id,
        projectId: game,
        title: 'Yesterday',
        maxPlayers: 4,
        endedAt: new Date(),
        otherUsers: { connect: [{ id: ana.id }, { id: cleo.id }] },
      },
    });
    const dan = await world.person('dan');
    await world.befriend(bob, dan);
    await world.befriend(cleo, dan);
    await world.prisma.friendRequest.create({ data: { fromId: dan.id, toId: ana.id } });
    await bob.connect();
    await cleo.connect();

    await world.hide();

    expect(idsIn((await ana.get('/friends')).body)).toEqual([cleo.id]);
    expect((await ana.get(`/users/${bob.id}/friendship`)).body).toEqual({ status: 'NONE' });
    expect(idsIn((await ana.get('/friends/recent-players')).body)).toEqual([cleo.id]);
    expect((await ana.get('/friends/requests')).body).toMatchObject([{ mutuals: 1 }]);
    expect(await online(ana)).toEqual([cleo.id]);
    expect((await ana.get(`/users/${bob.id}/presence`)).status).toBe(404);
  });

  describe('and the comments of a game', () => {
    interface Entry {
      id: string;
      content: string;
      deleted: boolean;
      removedBy?: string;
      replies: Entry[];
    }
    interface Thread {
      total: number;
      comments: Entry[];
    }

    let game: string;
    /** Every thread of the game, oldest first. Nobody signed in reads it when `reader` is null. */
    const read = async (reader: Person | null, query = ''): Promise<Thread> => {
      const path = `/projects/${game}/comments?sort=oldest${query}`;
      const answer = reader
        ? await reader.get(path)
        : await request(app().nest.getHttpServer()).get(path).set('Connection', 'close');
      expect(answer.status).toBe(200);
      return answer.body as Thread;
    };
    const say = async (person: Person, content: string, under?: string): Promise<string> => {
      const path = `/projects/${game}/comments${under ? `/${under}/reply` : ''}`;
      const { status, body } = await person.post(path, { content });
      expect(status).toBe(201);
      return (body as Entry).id;
    };
    const words = ({ comments }: Thread): unknown[] =>
      comments.map(({ content, replies }) => [content, replies.map((reply) => reply.content)]);

    beforeEach(async () => {
      game = await world.game(ana, 'Asteroids');
    });

    it('leaves out what the person wrote, for whoever blocked them alone', async () => {
      await say(bob, 'bob alone');
      const cleos = await say(cleo, 'cleo');
      await say(bob, 'bob to cleo', cleos);
      await say(ana, 'ana to cleo', cleos);
      const everything = await read(null);
      expect(everything.total).toBe(2);

      await world.hide();

      const seen = await read(ana);
      expect(words(seen)).toEqual([['cleo', ['ana to cleo']]]);
      expect(seen.total).toBe(1);
      for (const reader of [bob, cleo, null]) {
        expect(await read(reader)).toEqual(everything);
      }

      await world.reveal();
      expect(await read(ana)).toEqual(everything);
    });

    it('takes their threads away whole, deleted or not, with what the others answered', async () => {
      const [standing, deleted] = [await say(bob, 'bob'), await say(bob, 'bob again')];
      for (const thread of [standing, deleted]) {
        await say(cleo, 'cleo to bob', thread);
        await say(ana, 'ana to bob', thread);
      }
      await bob.delete(`/projects/${game}/comments/${deleted}`);
      await say(cleo, 'cleo');
      const everything = await read(null);
      expect(everything.total).toBe(3);

      await world.hide();

      const seen = await read(ana);
      expect(words(seen)).toEqual([['cleo', []]]);
      expect(seen.total).toBe(1);
      expect(JSON.stringify(seen)).not.toContain(bob.id);
      for (const reader of [bob, cleo, null]) {
        expect(await read(reader)).toEqual(everything);
      }
    });

    it('keeps a deleted thread of someone else for the answers of those still seen', async () => {
      const cleos = await say(cleo, 'cleo');
      await say(bob, 'bob to cleo', cleos);
      await say(ana, 'ana to cleo', cleos);
      await cleo.delete(`/projects/${game}/comments/${cleos}`);

      await world.hide();

      expect(await read(ana)).toMatchObject({ total: 1, comments: [{ id: cleos, deleted: true }] });
      expect(words(await read(ana))).toEqual([['', ['ana to cleo']]]);
    });

    it('drops a deleted thread that only the person had answered', async () => {
      const cleos = await say(cleo, 'cleo');
      await say(bob, 'bob to cleo', cleos);
      await cleo.delete(`/projects/${game}/comments/${cleos}`);
      expect((await read(ana)).total).toBe(1);

      await world.hide();

      expect(await read(ana)).toMatchObject({ total: 0, comments: [] });
      expect((await read(cleo)).total).toBe(1);
    });

    it('keeps the pages full', async () => {
      for (const content of ['one', 'two', 'three']) {
        await say(bob, `bob ${content}`);
        await say(cleo, `cleo ${content}`);
      }

      await world.hide();

      const pages = [await read(ana, '&limit=2'), await read(ana, '&limit=2&page=2')];
      expect(pages.map(words)).toEqual([
        [
          ['cleo one', []],
          ['cleo two', []],
        ],
        [['cleo three', []]],
      ]);
      expect(pages.map(({ total }) => total)).toEqual([3, 3]);
    });

    it('refuses a reply to them as a reply to a comment that does not exist', async () => {
      const bobs = await say(bob, 'bob');
      const gone = await say(bob, 'bob again');
      await bob.delete(`/projects/${game}/comments/${gone}`);

      await world.hide();

      const reply = async (id: string): Promise<unknown> => {
        const { status, body } = await ana.post(`/projects/${game}/comments/${id}/reply`, {
          content: 'ana',
        });
        return JSON.parse(JSON.stringify({ status, body }).split(id).join('id'));
      };
      expect(await reply(bobs)).toMatchObject({ status: 404 });
      expect(await reply(bobs)).toEqual(await reply(gone));
      expect(words(await read(bob))).toEqual([['bob', []]]);
    });

    it('leaves whoever blocked the right to delete them on their own game', async () => {
      const bobs = await say(bob, 'bob');
      await world.hide();

      expect((await ana.delete(`/projects/${game}/comments/${bobs}`)).status).toBe(204);
      expect((await read(bob)).total).toBe(0);
    });

    it('leaves whoever blocked the right to report what they saw before', async () => {
      const bobs = await say(bob, 'bob');
      await world.hide();

      const flag = await ana.post('/moderation/flags', {
        targetType: 'COMMENT',
        targetId: bobs,
        reason: 'HARASSMENT',
      });
      expect(flag.status).toBe(201);
    });
  });

  it('leaves no trace of a request between the two in the status', async () => {
    const dan = await world.person('dan');
    await world.prisma.friendRequest.create({ data: { fromId: dan.id, toId: ana.id } });
    await blocks().block(ana.id, dan.id);

    expect((await ana.get(`/users/${dan.id}/friendship`)).body).toEqual({ status: 'NONE' });
    expect((await dan.get(`/users/${ana.id}/friendship`)).body).toEqual({ status: 'PENDING' });
  });

  it('lets no request through, and hands over the one still pending once it ends', async () => {
    await bob.delete(`/friends/${ana.id}`);
    await ana.connect();
    await world.hide();

    const toA = await receivedBy(ana, () =>
      bob.post('/friends/requests', { userId: ana.id }).then(({ status }) => {
        expect(status).toBe(201);
      }),
    );
    const { id } = await world.prisma.friendRequest.findFirstOrThrow();

    expect(toA).toEqual([]);
    expect((await ana.get('/friends/requests')).body).toEqual([]);
    // From what their tab or their bell still shows.
    expect((await ana.post(`/friends/requests/${id}/accept`)).status).toBe(404);
    expect((await ana.delete(`/friends/requests/${id}`)).status).toBe(404);

    expect(await receivedBy(ana, () => world.reveal())).toEqual([]);
    expect(await bellOf(ana)).toEqual([]);
    expect(idsIn((await ana.get('/friends/requests')).body)).toEqual([id]);
    expect((await ana.post(`/friends/requests/${id}/accept`)).status).toBe(204);
    expect(await bellOf(bob)).toEqual(['FRIEND_ACCEPTED']);
  });

  it('refuses whoever blocked who asks the other, and connects them through no crossed request', async () => {
    await bob.delete(`/friends/${ana.id}`);
    await world.hide();
    await bob.post('/friends/requests', { userId: ana.id });

    const refused = await ana.post('/friends/requests', { userId: bob.id });

    expect(refused).toMatchObject({
      status: 409,
      body: { message: 'You blocked this person. Unblock them to send a request' },
    });
    expect(await world.prisma.friendship.count({ where: pairOf(ana, bob) })).toBe(0);
    expect(await world.prisma.friendRequest.count()).toBe(1);
  });

  it('refuses whoever blocked a friend in the same words', async () => {
    await world.hide();

    const refused = await ana.post('/friends/requests', { userId: bob.id });

    expect(refused.body).toMatchObject({ message: expect.stringContaining('You blocked') });
  });

  it('takes back what whoever blocks had asked, and nothing they were asked', async () => {
    const dan = await world.person('dan');
    await bob.delete(`/friends/${ana.id}`);
    await ana.post('/friends/requests', { userId: bob.id });
    await dan.post('/friends/requests', { userId: ana.id });

    await world.hide();
    await blocks().block(ana.id, dan.id);
    await world.settle();

    expect(await world.prisma.friendRequest.findMany()).toMatchObject([
      { fromId: dan.id, toId: ana.id },
    ]);
  });

  it('says as little to whoever blocks back and unblocks', async () => {
    const dan = await world.person('dan');
    await bob.delete(`/friends/${ana.id}`);
    // Ana blocks Bob and not Dan, both of whom had asked them.
    const seenBy = async (person: Person): Promise<unknown[]> => {
      await person.post('/friends/requests', { userId: ana.id });
      await blocks().block(person.id, ana.id);
      await blocks().unblock(person.id, ana.id);
      await world.settle();
      return [
        (await person.get('/friends/requests')).body,
        (await person.get(`/users/${ana.id}/friendship`)).body,
        (await person.post('/friends/requests', { userId: ana.id })).status,
      ];
    };
    await world.hide();

    expect(await seenBy(bob)).toEqual([[], { status: 'NONE' }, 201]);
    expect(await seenBy(dan)).toEqual([[], { status: 'NONE' }, 201]);
  });

  it('keeps out of reach a request written while the block was', async () => {
    await bob.delete(`/friends/${ana.id}`);
    await world.hide();
    const { id } = await world.prisma.friendRequest.create({
      data: { fromId: ana.id, toId: bob.id },
    });

    expect((await bob.get('/friends/requests')).body).toEqual([]);
    expect((await bob.post(`/friends/requests/${id}/accept`)).status).toBe(404);
    expect((await bob.post('/friends/requests', { userId: ana.id })).status).toBe(201);
    expect(await world.prisma.friendship.count({ where: pairOf(ana, bob) })).toBe(0);
  });

  it("says nothing of the requests of others on one's own address", async () => {
    const dan = await world.person('dan');
    await dan.post('/friends/requests', { userId: ana.id });

    expect((await ana.get(`/users/${ana.id}/friendship`)).body).toEqual({ status: 'NONE' });
    expect((await dan.get(`/users/${dan.id}/friendship`)).body).toEqual({ status: 'NONE' });
  });

  it('keeps the bell of whoever blocks as it was, whatever the other raises', async () => {
    const game = await world.game(bob, 'Asteroids');
    const { body } = await bob.post('/game-sessions', {
      projectId: game,
      title: 'Race',
      maxPlayers: 4,
      visibility: 'INVITE_CODE',
    });
    const table = `/game-sessions/${(body as { sessionUuid: string }).sessionUuid}`;
    await world.prisma.project.update({
      where: { id: game },
      data: { collaborators: { connect: [{ id: bob.id }, { id: ana.id }] } },
    });
    // Full, so that a new one would push the oldest out.
    await world.prisma.notification.createMany({
      data: Array.from({ length: 50 }, (_, index) => ({
        userId: ana.id,
        title: `Older ${index}`,
        message: 'From before',
        type: 'INFO' as const,
      })),
    });
    const bell = (): Promise<unknown> =>
      world.prisma.notification.findMany({ where: { userId: ana.id }, orderBy: { id: 'asc' } });
    const before = await bell();
    await ana.connect();
    await world.hide();

    const toA = await receivedBy(ana, async () => {
      expect((await bob.post(`${table}/invite`, { userId: ana.id })).status).toBe(200);
      const out = await bob.delete(`/projects/${game}/remove-collaborator`, { userId: ana.id });
      expect(out.status).toBe(200);
    });

    expect(toA).toEqual([]);
    expect(await bell()).toEqual(before);
  });

  describe('and a project the other adds them to', () => {
    let game: string;
    let dan: Person;

    beforeEach(async () => {
      game = await world.game(bob, 'Asteroids');
      dan = await world.person('dan');
      await bob.patch(`/projects/${game}/add-collaborator`, { userId: dan.id });
      await world.hide();
      await bob.patch(`/projects/${game}/add-collaborator`, { userId: ana.id });
    });

    const hub = (): HubService => world.service(HubService);
    const namesOn = (project: unknown): string[] =>
      (project as { collaborators: { username: string }[] }).collaborators
        .map(({ username }) => username)
        .sort();
    const profileOfAna = async (viewer: Person): Promise<string[][]> => [
      idsIn((await viewer.get(`/users/public/${ana.id}/collaborations`)).body),
      idsIn((await viewer.get(`/users/public/${ana.id}/published-games`)).body),
    ];
    const listedTo = async (person: Person): Promise<string[]> =>
      idsIn(((await person.get('/projects')).body as { projects: unknown }).projects);

    it('is nowhere for whoever blocked', async () => {
      expect(await bellOf(ana)).toEqual([]);
      expect(await listedTo(ana)).toEqual([]);
      expect(await hub().fetchLastEdited(ana.id)).toBeNull();
      expect(await profileOfAna(ana)).toEqual([[], []]);
      expect(namesOn((await ana.get(`/projects/releases/${game}`)).body)).toEqual(['bob', 'dan']);
      // Whatever address or id they are handed.
      expect((await ana.get(`/projects/${game}`)).status).toBe(403);
      expect((await ana.put(`/projects/${game}`, { name: 'Mine' })).status).toBe(403);
      expect((await ana.post(`/work-sessions/join/${game}`)).status).toBe(403);
    });

    it('does not let them host it before it is released', async () => {
      await world.prisma.project.update({ where: { id: game }, data: { publishedAt: null } });

      const hosted = await ana.post('/game-sessions', {
        projectId: game,
        title: 'Race',
        maxPlayers: 4,
        visibility: 'PUBLIC',
      });

      expect(hosted.status).toBe(403);
    });

    it('names them to those who work on it, and to nobody else', async () => {
      for (const member of [bob, dan]) {
        expect(namesOn((await member.get(`/projects/${game}`)).body)).toEqual([
          'ana',
          'bob',
          'dan',
        ]);
        expect(namesOn((await member.get(`/projects/releases/${game}`)).body)).toContain('ana');
        expect(await profileOfAna(member)).toEqual([[game], [game]]);
      }

      expect(namesOn((await cleo.get(`/projects/releases/${game}`)).body)).toEqual(['bob', 'dan']);
      expect(await profileOfAna(cleo)).toEqual([[], []]);
      expect(namesOn(await hub().fetchRelease(null, game))).toEqual(['bob', 'dan']);
      expect(await hub().fetchCollaborationsByUser(null, ana.id)).toEqual([]);
    });

    it('is theirs like any other once they unblock, with no late notification', async () => {
      await ana.connect();

      expect(await receivedBy(ana, () => blocks().unblock(ana.id, bob.id))).not.toContainEqual(
        expect.objectContaining({ type: 'notification' }),
      );

      expect(await bellOf(ana)).toEqual([]);
      expect(await listedTo(ana)).toEqual([game]);
      expect((await ana.get(`/projects/${game}`)).status).toBe(200);
      expect(await profileOfAna(cleo)).toEqual([[game], [game]]);
    });

    it('leaves alone the project of a third person', async () => {
      const shared = await world.game(cleo, 'Breakout');
      await cleo.patch(`/projects/${shared}/add-collaborator`, { userId: ana.id });
      await cleo.patch(`/projects/${shared}/add-collaborator`, { userId: bob.id });

      expect(await listedTo(ana)).toEqual([shared]);
      expect(namesOn((await ana.get(`/projects/${shared}`)).body)).toEqual(['ana', 'bob', 'cleo']);
      expect(await bellOf(ana)).toEqual(['COLLABORATOR_ADDED']);
    });
  });

  it('leaves both bells open to everyone else', async () => {
    const game = await world.game(cleo, 'Asteroids');
    const { body } = await cleo.post('/game-sessions', {
      projectId: game,
      title: 'Race',
      maxPlayers: 4,
      visibility: 'INVITE_CODE',
    });
    const table = `/game-sessions/${(body as { sessionUuid: string }).sessionUuid}`;
    await world.hide();

    await cleo.post(`${table}/invite`, { userId: ana.id });
    await cleo.post(`${table}/invite`, { userId: bob.id });

    expect([await bellOf(ana), await bellOf(bob)]).toEqual([['GENERIC'], ['GENERIC']]);
  });

  it('leaves who sat at a table before the block among the recent players of its host', async () => {
    const game = await world.game(cleo, 'Asteroids');
    await world.prisma.gameSession.create({
      data: {
        hostId: bob.id,
        projectId: game,
        title: 'Race',
        maxPlayers: 4,
        otherUsers: { connect: [{ id: ana.id }] },
      },
    });

    await world.hide();

    expect(idsIn((await bob.get('/friends/recent-players')).body)).toEqual([ana.id]);
    expect(idsIn((await ana.get('/friends/recent-players')).body)).toEqual([]);
  });

  it('leaves unsaid a table both sat at when the block came, and does not bring it back when it closes', async () => {
    const { sessionId } = await world.prisma.gameSession.create({
      data: {
        hostId: cleo.id,
        projectId: await world.game(cleo, 'Asteroids'),
        title: 'Race',
        maxPlayers: 4,
        otherUsers: { connect: [{ id: ana.id }, { id: bob.id }] },
      },
    });
    const seen = async (): Promise<string[]> =>
      idsIn((await bob.get('/friends/recent-players')).body);
    expect((await seen()).sort()).toEqual([ana.id, cleo.id].sort());

    await world.hide();

    expect(await seen()).toEqual([cleo.id]);
    await world.prisma.gameSession.update({
      where: { sessionId },
      data: { endedAt: new Date(Date.now() + 1) },
    });
    expect(await seen()).toEqual([cleo.id]);
  });

  it('keeps the list of recent players as long as it can be', async () => {
    const game = await world.game(cleo, 'Asteroids');
    const crowd = await world.prisma.user.createManyAndReturn({
      data: Array.from({ length: 50 }, (_, index) => ({
        username: `player-${index}`,
        email: `player-${index}@twins.invalid`,
      })),
      select: { id: true },
    });
    await world.prisma.gameSession.create({
      data: {
        hostId: bob.id,
        projectId: game,
        title: 'Yesterday',
        maxPlayers: 60,
        endedAt: new Date(),
        otherUsers: { connect: [{ id: ana.id }, ...crowd] },
      },
    });

    await world.hide();

    const met = idsIn((await ana.get('/friends/recent-players')).body);
    expect(met).toHaveLength(50);
    expect(met).not.toContain(bob.id);
  });

  it('finds the person no more for whoever blocked them, and for nobody else less', async () => {
    const friendCode = 'ABCD2345';
    await world.prisma.user.update({
      where: { id: bob.id },
      data: { nickname: 'Robert', friendCode },
    });
    const dan = await world.person('dan');
    await blocks().block(ana.id, dan.id);
    const found = async (viewer: Person, term: string): Promise<string[]> =>
      idsIn(((await viewer.get(`/users/public/search?q=${term}`)).body as { data: unknown }).data);
    const terms = ['bob', 'BOB', 'bo', 'rober'];

    await world.hide();

    for (const term of terms) {
      expect(await found(ana, term)).toEqual([]);
      expect(await found(cleo, term)).toEqual([bob.id]);
      expect(await found(bob, term)).toEqual([bob.id]);
    }
    expect(await found(bob, 'ana')).toEqual([ana.id]);

    // The friend code of someone hidden answers as one that names nobody. Dan is no friend, so
    // nothing else could refuse them.
    await world.prisma.user.update({ where: { id: dan.id }, data: { friendCode: 'WXYZ6789' } });
    const [hidden, unknown] = [
      await ana.post('/friends/requests', { friendCode: 'WXYZ6789' }),
      await ana.post('/friends/requests', { friendCode: 'ZZZZ9999' }),
    ];
    expect([hidden.status, hidden.body]).toEqual([unknown.status, unknown.body]);
    expect(hidden.status).toBe(404);
    expect(await world.prisma.friendRequest.count()).toBe(0);

    await world.reveal();
    expect(await found(ana, 'bob')).toEqual([bob.id]);
  });

  it('hides nobody from a reader without an account', async () => {
    const read = async (): Promise<unknown> =>
      (await request(app().nest.getHttpServer()).get('/users/public/search?q=bob')).body;
    const before = await read();

    await world.hide();

    expect(await read()).toEqual(before);
    expect(idsIn((before as { data: unknown }).data)).toEqual([bob.id]);
  });

  it('keeps a page of the search full', async () => {
    await world.prisma.user.createMany({
      data: Array.from({ length: 12 }, (_, index) => ({
        username: `bob-${String(index).padStart(2, '0')}`,
        email: `bob-${index}@twins.invalid`,
      })),
    });
    const names = async (limit: number): Promise<string[]> =>
      (
        (await ana.get(`/users/public/search?q=bob&limit=${limit}`)).body as {
          data: { username: string }[];
        }
      ).data.map(({ username }) => username);
    expect((await names(10))[0]).toBe('bob');

    await world.hide();

    expect(await names(10)).toEqual(Array.from({ length: 10 }, (_, index) => `bob-0${index}`));
    expect(await names(1)).toEqual(['bob-00']);
  });

  it('leaves the profile of the person open by its address, to unblock them there', async () => {
    const read = async (): Promise<unknown[]> => [
      await ana.get('/users/public/username/bob/profile'),
      await ana.get(`/users/public/${bob.id}/profile`),
    ];
    await bob.connect();
    const before = await read();

    await world.hide();

    expect(await read()).toEqual(before);
    expect(before).toMatchObject([{ status: 200 }, { status: 200 }]);
    expect((await ana.get(`/users/${bob.id}/presence`)).status).toBe(404);
  });

  it('stops what each played from reaching the other, what they played before included', async () => {
    const [byA, byB] = [await world.game(cleo, 'Asteroids'), await world.game(cleo, 'Breakout')];
    const played = (userId: string, releaseId: string): object => ({
      userId,
      releaseId,
      visitorId: userId,
      day: new Date(),
      plays: 1,
      activeMs: 60_000n,
    });
    await world.prisma.analyticsUserDaily.createMany({
      data: [played(ana.id, byA), played(bob.id, byB)] as never,
    });
    const shelf = async (viewer: Person): Promise<string[]> =>
      ((await viewer.get('/hub/shelves/friends')).body as { games: { id: string }[] }).games.map(
        ({ id }) => id,
      );
    expect([await shelf(ana), await shelf(bob)]).toEqual([[byB], [byA]]);

    await world.hide();

    expect([await shelf(ana), await shelf(bob)]).toEqual([[], []]);
    expect((await shelf(cleo)).sort()).toEqual([byA, byB].sort());
  });

  it('changes nothing for a third person, friend of both', async () => {
    await ana.connect();
    await bob.connect();
    await cleo.connect();
    const look = async (): Promise<unknown[]> => [
      (await cleo.get('/friends')).body,
      (await cleo.get('/friends/requests')).body,
      (await cleo.get('/presence/friends')).body,
    ];
    const before = await look();

    expect(await receivedBy(cleo, () => world.hide())).toEqual([]);

    expect(await look()).toEqual(before);
  });

  it('stands alone on each side: one unblocking does not lift the other', async () => {
    await ana.connect();
    await bob.connect();
    await world.hide();

    // Neither saw the other already, so neither is told.
    expect(await receivedBy(ana, () => blocks().block(bob.id, ana.id))).toEqual([]);
    expect(await receivedBy(bob, () => blocks().unblock(ana.id, bob.id))).toEqual([]);
    expect(await online(ana)).toEqual([]);
    expect(idsIn((await ana.get('/friends')).body)).toContain(bob.id);
    expect(idsIn((await bob.get('/friends')).body)).not.toContain(ana.id);

    const backToA = await receivedBy(ana, () => blocks().unblock(bob.id, ana.id));
    expect(backToA).toEqual([
      { type: 'presence:changed', payload: expect.objectContaining({ userId: bob.id }) },
    ]);
    expect(await online(bob)).toEqual([ana.id]);
  });

  it('tells both when they unblock each other at the same moment', async () => {
    await ana.connect();
    await bob.connect();
    await Promise.all([blocks().block(ana.id, bob.id), blocks().block(bob.id, ana.id)]);
    await world.settle();
    const back = (person: Person): object => ({
      type: 'presence:changed',
      payload: expect.objectContaining({ userId: person.id }),
    });
    const [toAna, toBob] = [ana.transcript.messages.length, bob.transcript.messages.length];

    await Promise.all([blocks().unblock(ana.id, bob.id), blocks().unblock(bob.id, ana.id)]);
    await world.settle();

    expect(ana.transcript.messages.slice(toAna)).toEqual([back(bob)]);
    expect(bob.transcript.messages.slice(toBob)).toEqual([back(ana)]);
  });

  it('leaves the friendship as it was, for the unblock to find it', async () => {
    const rows = (): Promise<unknown> =>
      world.prisma.friendship.findMany({ orderBy: { id: 'asc' } });
    const before = await rows();

    await world.hide();
    expect(await rows()).toEqual(before);

    await world.reveal();
    expect(await rows()).toEqual(before);
    expect(idsIn((await ana.get('/friends')).body)).toContain(bob.id);
  });

  it('is refused on oneself and on nobody', async () => {
    await expect(blocks().block(ana.id, ana.id)).rejects.toMatchObject({ status: 400 });
    await expect(
      blocks().block(ana.id, '00000000-0000-4000-8000-000000000000'),
    ).rejects.toMatchObject({ status: 404 });
  });

  it.each(['ana', 'bob'] as const)('survives the suspension of %s', async (who) => {
    await world.hide();
    await world.prisma.user.update({
      where: { id: world[who].id },
      data: { suspendedAt: new Date() },
    });

    expect(idsIn((await ana.get('/friends')).body)).toEqual([cleo.id]);

    await world.prisma.user.update({
      where: { id: world[who].id },
      data: { suspendedAt: null },
    });
    expect(idsIn((await ana.get('/friends')).body)).toEqual([cleo.id]);
    await blocks().unblock(ana.id, bob.id);
    expect(idsIn((await ana.get('/friends')).body).sort()).toEqual([bob.id, cleo.id].sort());
  });

  it.each(['ana', 'bob'] as const)(
    'goes with the account of %s when it is deleted',
    async (who) => {
      await world.hide();

      await world
        .service(AccountDeletionService)
        .deleteAccount(world[who].id, true, { by: 'admin' });

      expect(await world.prisma.userBlock.count()).toBe(0);
      await expect(blocks().unblock(ana.id, bob.id)).resolves.toBeUndefined();
    },
  );

  describe('and multiplayer', () => {
    interface Listed {
      sessionUuid: string;
      playerCount: number;
      roster: { username: string }[];
    }

    let game: string;
    beforeEach(async () => {
      game = await world.game(cleo, 'Asteroids');
    });

    const host = async (person: Person, visibility = 'PUBLIC'): Promise<string> =>
      (
        (
          await person.post('/game-sessions', {
            projectId: game,
            title: `By ${person.username}`,
            maxPlayers: 4,
            visibility,
          })
        ).body as Listed
      ).sessionUuid;
    const join = (person: Person, id: string): Promise<{ status: number; body: unknown }> =>
      person.post(`/game-sessions/${id}/join`, {});
    const listedTo = async (person: Person, query = ''): Promise<Listed[]> =>
      ((await person.get(`/game-sessions${query}`)).body as { sessions: Listed[] }).sessions;
    const namesIn = ({ roster }: Listed): string[] => roster.map(({ username }) => username).sort();
    const seats = async (id: string): Promise<string[]> =>
      (
        await world.prisma.gameSession.findUniqueOrThrow({
          where: { sessionId: id },
          select: { otherUsers: { select: { username: true } } },
        })
      ).otherUsers.map(({ username }) => username);

    it.each([
      ['ana', 'bob'],
      ['bob', 'ana'],
    ] as const)(
      'hides what %s hosts from %s, and from nobody else',
      async (hostName, otherName) => {
        const [hosting, other] = [world[hostName], world[otherName]];
        const open = await host(hosting);
        const { joinCode } = await world.prisma.gameSession.update({
          where: { sessionId: await host(hosting, 'INVITE_CODE') },
          data: { projectId: await world.game(cleo, 'Breakout') },
        });
        const reopened = await host(hosting);
        await world.hide();

        for (const query of ['', `?projectId=${game}`, '?q=by']) {
          expect(await listedTo(other, query)).toEqual([]);
          expect((await listedTo(cleo, query)).map(({ sessionUuid }) => sessionUuid)).toEqual([
            reopened,
          ]);
        }
        const ended = await join(other, open);
        const hidden = await join(other, reopened);
        expect(hidden.status).toBe(404);
        expect(JSON.stringify(hidden.body)).toBe(
          JSON.stringify(ended.body).replace(open, reopened),
        );
        expect((await other.get(`/game-sessions/${reopened}`)).status).toBe(404);
        expect(await other.post('/game-sessions/join-by-code', { joinCode })).toMatchObject({
          status: 400,
          body: { message: 'Invalid join code' },
        });
        expect((await join(cleo, reopened)).status).toBe(200);
      },
    );

    it('leaves the list as long as it can be', async () => {
      const row = (hostId: string, startedAt: Date): object => ({
        hostId,
        projectId: game,
        title: 'Race',
        maxPlayers: 4,
        startedAt,
      });
      await world.prisma.gameSession.createMany({
        data: [
          ...Array.from({ length: 50 }, () => row(cleo.id, new Date(Date.now() - 60_000))),
          ...Array.from({ length: 50 }, () => row(ana.id, new Date())),
        ] as never,
      });

      await world.hide();

      expect(await listedTo(bob)).toHaveLength(50);
    });

    it("leaves each unnamed to the other in somebody else's session, and counts them", async () => {
      const id = await host(cleo);
      await join(ana, id);
      await join(bob, id);
      const seen = async (person: Person): Promise<unknown[]> => {
        const [listed] = await listedTo(person);
        const fetched = (await person.get(`/game-sessions/${id}`)).body as Listed;
        const { players } = (await person.get(`/game-sessions/${id}/players`)).body as {
          players: { username: string }[];
        };
        return [
          namesIn(listed!),
          namesIn(fetched),
          players.map(({ username }) => username).sort(),
          listed?.playerCount,
          fetched.playerCount,
        ];
      };

      await world.hide();

      const [toAna, toBob, toAll] = [
        ['ana', 'cleo'],
        ['bob', 'cleo'],
        ['ana', 'bob', 'cleo'],
      ];
      expect(await seen(ana)).toEqual([toAna, toAna, toAna, 3, 3]);
      expect(await seen(bob)).toEqual([toBob, toBob, toBob, 3, 3]);
      expect(await seen(cleo)).toEqual([toAll, toAll, toAll, 3, 3]);
    });

    it.each([
      ['ana', 'bob'],
      ['bob', 'ana'],
    ] as const)(
      'lets a session of %s with %s in it run to its end',
      async (hostName, guestName) => {
        const [hosting, guest] = [world[hostName], world[guestName]];
        const id = await host(hosting, 'FRIENDS_ONLY');
        await join(guest, id);
        await ana.connect();
        await bob.connect();
        // The tickets differ by the second they were signed at.
        const table = async (): Promise<unknown[]> => [
          (await hosting.get(`/game-sessions/${id}/players`)).body,
          (await guest.get(`/game-sessions/${id}/players`)).body,
          (await guest.get(`/game-sessions/${id}`)).body,
          (await guest.post(`/game-sessions/${id}/ticket`, {})).status,
          (await join(guest, id)).status,
        ];
        const before = await table();
        expect(before.slice(3)).toEqual([200, 200]);

        expect(await receivedBy(bob, () => world.hide())).toEqual([offline(ana)]);

        expect(await table()).toEqual(before);
        // No longer listed: it would say that whoever hosts it is still there.
        expect(await listedTo(guest)).toEqual([]);
        expect(await seats(id)).toEqual([guest.username]);

        // Whoever gives the seat up is outside, like anybody else.
        expect((await guest.post(`/game-sessions/${id}/leave`)).status).toBe(200);
        expect((await join(guest, id)).status).toBe(404);
      },
    );

    it('lets no invitation of whoever blocked reach the other, who is not refused theirs', async () => {
      await world.prisma.project.update({
        where: { id: game },
        data: { collaborators: { connect: [{ id: ana.id }, { id: bob.id }] } },
      });
      const [byAna, byBob] = [await host(ana), await host(bob)];
      await world.hide();

      const refused = await ana.post(`/game-sessions/${byAna}/invite`, { userId: bob.id });
      const sent = await bob.post(`/game-sessions/${byBob}/invite`, { userId: ana.id });

      expect([refused.status, sent.status]).toEqual([404, 200]);
      expect(await world.prisma.notification.count({ where: { userId: bob.id } })).toBe(0);
    });

    it.each(['PUBLIC', 'FRIENDS_ONLY'])(
      'keeps out someone who was joining a %s session at that moment',
      async (visibility) => {
        const id = await host(ana, visibility);
        const friends = world.service(FriendsService);
        const areFriends = friends.areFriends.bind(friends);
        // The session has been found by then, and the seat is not taken yet.
        const asked = jest.spyOn(friends, 'areFriends').mockImplementationOnce(async (look) => {
          await world.hide();
          return areFriends(look);
        });

        const { status, body } = await join(bob, id);
        asked.mockRestore();

        expect(status).toBe(404);
        expect(body).toMatchObject({ message: `No game session found for UUID ${id}` });
        expect(await seats(id)).toEqual([]);
      },
    );
  });

  describe('and the games on the hub', () => {
    interface Card {
      id: string;
    }
    interface Page {
      total: number;
      games: Card[];
    }
    interface Collection {
      id: string;
      gameCount: number;
      games: Card[];
      unavailableGameIds: string[];
    }

    /** Bob's own game, one of Cleo's that Bob works on, one of Cleo's alone and one of Ana's. */
    let byBob: string;
    let withBob: string;
    let others: string[];
    let ofBob: string;
    let ofCleo: string;

    /** What `reader` is answered, nobody signed in when it is null. */
    const read = async <T>(reader: Person | null, path: string): Promise<T> => {
      const answer = reader
        ? await reader.get(path)
        : await request(app().nest.getHttpServer()).get(path).set('Connection', 'close');
      expect([path, answer.status]).toEqual([path, 200]);
      return answer.body as T;
    };
    const ids = (cards: Card[]): string[] => cards.map(({ id }) => id).sort();
    const collection = async (owner: Person, projectIds: string[]): Promise<string> =>
      (
        await world.prisma.collection.create({
          data: {
            ownerId: owner.id,
            title: `Of ${owner.username}`,
            visibility: 'PUBLIC',
            items: { create: projectIds.map((projectId, position) => ({ projectId, position })) },
          },
        })
      ).id;

    beforeEach(async () => {
      byBob = await world.game(bob, 'Breakout');
      withBob = await world.game(cleo, 'Columns');
      others = [await world.game(cleo, 'Digger'), await world.game(ana, 'Asteroids')];
      await world.prisma.project.update({
        where: { id: withBob },
        data: { collaborators: { connect: { id: bob.id } } },
      });
      await world.prisma.project.updateMany({ data: { publishedTags: ['arcade'] } });
      ofBob = await collection(bob, others);
      ofCleo = await collection(cleo, [byBob, withBob, ...others]);
    });

    /** Every list of games there is, as the ids it answers and the total it gives of them. */
    const lists = async (reader: Person | null): Promise<Record<string, unknown>> => {
      const hub = await read<{
        hero: { game: Card }[];
        shelves: (Page & { key: string; collections?: Collection[] })[];
      }>(reader, '/hub');
      const shelf = (key: string): Page | undefined => hub.shelves.find((one) => one.key === key);
      const shelfPage = async (query: string): Promise<unknown> => {
        const { total, games } = await read<Page>(reader, `/hub/shelves/${query}`);
        return [total, ids(games)];
      };
      const catalogue = async (query: string): Promise<unknown> => {
        const page = await read<{ total: number; projects: Card[] }>(
          reader,
          `/projects/releases/paginated?${query}`,
        );
        return [page.total, ids(page.projects)];
      };
      return {
        hero: hub.hero.map(({ game }) => game.id).sort(),
        popular: [shelf('popular')?.total, ids(shelf('popular')?.games ?? [])],
        scrolled: (
          await read<{ shelves: Page[] }>(reader, '/hub/shelves?keys=popular,tag:arcade')
        ).shelves.map(({ total, games }) => [total, ids(games)]),
        popularPage: await shelfPage('popular'),
        popularSorted: await shelfPage('popular?sort=name'),
        tagPage: await shelfPage('tag:arcade'),
        fresh: await catalogue(''),
        discussed: await catalogue('sort=discussed'),
        byTag: await catalogue('tags=arcade'),
        count: (await read<{ total: number }>(reader, '/projects/releases/count')).total,
        tags: (await read<{ tags: unknown }>(reader, '/projects/releases/tags')).tags,
      };
    };
    /** What `lists` answers when these are the games there are. */
    const listing = (games: string[]): Record<string, unknown> => {
      const page = [games.length, [...games].sort()];
      return {
        hero: [...games].sort(),
        popular: page,
        scrolled: [page, page],
        popularPage: page,
        popularSorted: page,
        tagPage: page,
        fresh: page,
        discussed: page,
        byTag: page,
        count: games.length,
        tags: [{ tag: 'arcade', count: games.length }],
      };
    };

    it('leaves those of the person out of every list of whoever blocked them, and of no other', async () => {
      const everything = listing([byBob, withBob, ...others]);
      expect(await lists(ana)).toEqual(everything);

      await world.hide();

      expect(await lists(ana)).toEqual(listing([withBob, ...others]));
      // Served after Ana, from the same day of the hub.
      expect(await lists(null)).toEqual(everything);
      expect(await lists(cleo)).toEqual(everything);
      expect(await lists(bob)).toEqual(everything);

      await world.reveal();
      expect(await lists(ana)).toEqual(everything);
    });

    it('does not find them by their name nor by that of their creator', async () => {
      const found = async (reader: Person | null, term: string): Promise<string[]> =>
        ids(
          (await read<{ projects: Card[] }>(reader, `/projects/releases/paginated?search=${term}`))
            .projects,
        );
      await world.hide();

      for (const term of ['breakout', 'bob']) {
        expect(await found(ana, term)).toEqual([]);
        expect(await found(null, term)).toEqual([byBob]);
      }
      expect(await found(bob, 'ana')).toEqual([others[1]]);
    });

    it('keeps the pages of a shelf full', async () => {
      await world.hide();

      const first = await read<Page>(ana, '/hub/shelves/popular?limit=2&page=1');
      const second = await read<Page>(ana, '/hub/shelves/popular?limit=2&page=2');

      expect([first.games.length, second.games.length]).toEqual([2, 1]);
      expect(ids([...first.games, ...second.games])).toEqual([withBob, ...others].sort());
    });

    it('takes them out of "your friends play" too, whoever plays them', async () => {
      await world.prisma.analyticsUserDaily.createMany({
        data: [byBob, withBob].map((releaseId) => ({
          userId: cleo.id,
          releaseId,
          visitorId: cleo.id,
          day: new Date(),
          plays: 1,
          activeMs: 60_000n,
        })) as never,
      });
      expect((await read<Page>(ana, '/hub/shelves/friends')).total).toBe(2);

      await world.hide();

      expect(await read<Page>(ana, '/hub/shelves/friends')).toMatchObject({
        total: 1,
        games: [{ id: withBob }],
      });
    });

    it('leaves them out of the collections of others, and leaves out their own', async () => {
      const own = await collection(ana, [byBob, withBob]);
      const listed = async (reader: Person | null, sort: string): Promise<unknown> => {
        const page = await read<{ total: number; collections: Collection[] }>(
          reader,
          `/collections?sort=${sort}`,
        );
        return [page.total, page.collections.map(({ id, gameCount }) => [id, gameCount])];
      };
      const everything = await listed(null, 'games');
      expect(everything).toEqual([3, [[ofCleo, 4], ...[ofBob, own].sort().map((id) => [id, 2])]]);

      await world.hide();

      expect(await listed(ana, 'games')).toEqual([
        2,
        [
          [ofCleo, 3],
          [own, 1],
        ],
      ]);
      expect(await listed(ana, 'popular')).toEqual([2, expect.anything()]);
      // Cut one at a time, no page is left short by one that was taken out after the cut.
      expect(await listed(ana, 'games&limit=1&page=1')).toEqual([2, [[ofCleo, 3]]]);
      expect(await listed(ana, 'games&limit=1&page=2')).toEqual([2, [[own, 1]]]);
      expect(await listed(null, 'games')).toEqual(everything);
      expect(await listed(bob, 'games')).toEqual(everything);

      expect(await read<Collection>(ana, `/collections/${ofCleo}`)).toMatchObject({
        gameCount: 3,
        unavailableGameIds: [],
      });
      expect((await read<Collection>(cleo, `/collections/${ofCleo}`)).gameCount).toBe(4);
      expect((await read<Collection[]>(ana, `/users/public/${bob.id}/collections`)).length).toBe(0);
      expect((await read<Collection[]>(cleo, `/users/public/${bob.id}/collections`)).length).toBe(
        1,
      );

      // In Ana's own the place is kept, as that of a game that left the hub is, and comes back.
      expect(await read<Collection>(ana, `/collections/${own}`)).toMatchObject({
        gameCount: 1,
        unavailableGameIds: [byBob],
      });
      await world.reveal();
      expect(await read<Collection>(ana, `/collections/${own}`)).toMatchObject({
        gameCount: 2,
        unavailableGameIds: [],
      });
    });

    it('leaves them out of the shelves of a profile that hold what others made', async () => {
      await world.prisma.project.update({
        where: { id: byBob },
        data: { forkedFromId: others[0]!, collaborators: { connect: { id: cleo.id } } },
      });
      const shelves = async (reader: Person | null): Promise<string[][]> =>
        Promise.all(
          ['collaborations', 'remixes', 'published-games'].map(async (shelf) =>
            ids(await read<Card[]>(reader, `/users/public/${cleo.id}/${shelf}`)),
          ),
        );
      const everything = [[byBob], [byBob], [byBob, withBob, others[0]!].sort()];
      expect(await shelves(ana)).toEqual(everything);

      await world.hide();

      expect(await shelves(ana)).toEqual([[], [], [withBob, others[0]!].sort()]);
      expect(await shelves(null)).toEqual(everything);
      expect(await shelves(bob)).toEqual(everything);
    });

    it('puts forward on the hub the collections of others alone', async () => {
      await world.prisma.collection.update({
        where: { id: ofBob },
        data: { items: { create: { projectId: withBob, position: 9 } } },
      });
      const shelf = async (reader: Person | null): Promise<unknown> => {
        const { shelves } = await read<{
          shelves: { key: string; total: number; collections?: Collection[] }[];
        }>(reader, '/hub');
        const { total, collections } = shelves.find(({ key }) => key === 'collections')!;
        return [total, collections?.map(({ id }) => id).sort()];
      };
      const both = [2, [ofBob, ofCleo].sort()];
      expect(await shelf(ana)).toEqual(both);

      await world.hide();

      expect(await shelf(ana)).toEqual([1, [ofCleo]]);
      expect(await shelf(null)).toEqual(both);
    });

    it('leaves them open by their address, and what Ana did with them in place', async () => {
      await ana.post(`/projects/releases/${byBob}/like`);
      const likes = async (): Promise<string[]> =>
        ids(await read<Card[]>(ana, `/users/public/${ana.id}/likes`));
      const byAddress = async (): Promise<unknown[]> => [
        await read(ana, `/projects/releases/${byBob}`),
        await read(ana, `/projects/releases/${byBob}/like-status`),
        await read(ana, `/users/public/username/bob/profile`),
      ];
      const before = await byAddress();
      expect(await likes()).toEqual([byBob]);

      await world.hide();

      expect(await byAddress()).toEqual(before);
      expect(before[1]).toMatchObject({ likes: 1 });
      for (const act of ['like', 'view']) {
        expect((await ana.post(`/projects/releases/${byBob}/${act}`, {})).status).toBe(200);
      }
      expect(await likes()).toEqual([]);
      expect(await read<Card[]>(ana, `/users/public/${bob.id}/published-games`)).toMatchObject([
        { id: withBob },
      ]);
      expect(ids(await read<Card[]>(cleo, `/users/public/${ana.id}/likes`))).toEqual([byBob]);

      await world.reveal();
      expect(await likes()).toEqual([byBob]);
    });
  });

  it.each(['person', 'activity'] as const)(
    'says the same of %s in a raw query as in any other',
    async (sight) => {
      const dan = await world.person('dan');
      await blocks().block(ana.id, bob.id);
      await blocks().block(cleo.id, ana.id);

      for (const viewer of [null, ana.id, bob.id, cleo.id, dan.id]) {
        const [built, raw] = [
          await world.prisma.user.findMany({
            where: visibleTo(viewer, sight),
            select: { id: true },
          }),
          await world.prisma.$queryRaw<{ id: string }[]>`
            SELECT id FROM "User" WHERE ${visibleToSql(viewer, sight, Prisma.sql`"User"."id"`)}`,
        ];
        expect(raw.map(({ id }) => id).sort()).toEqual(built.map(({ id }) => id).sort());
      }
      expect(await world.prisma.user.count({ where: visibleTo(ana.id, sight) })).toBe(
        sight === 'person' ? 3 : 2,
      );
    },
  );
});
