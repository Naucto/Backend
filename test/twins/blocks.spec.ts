import { AccountDeletionService } from '../../src/routes/user/account-deletion.service';
import { BlocksService } from '../../src/visibility/blocks.service';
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

  it('leaves no trace of a request between the two in the status', async () => {
    const dan = await world.person('dan');
    await world.prisma.friendRequest.create({ data: { fromId: dan.id, toId: ana.id } });
    await blocks().block(ana.id, dan.id);

    expect((await ana.get(`/users/${dan.id}/friendship`)).body).toEqual({ status: 'NONE' });
    expect((await dan.get(`/users/${ana.id}/friendship`)).body).toEqual({ status: 'PENDING' });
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
});
