import { TwinScript } from '../twin-world';

/**
 * Bob sits at a table of Cleo's, where Ana sits down too once out of Bob's sight, until it closes.
 * The day before, the three of them had played something else.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const dan = await world.person('dan');
    const game = await world.game(cleo, 'Asteroids');
    await world.prisma.gameSession.create({
      data: {
        hostId: cleo.id,
        projectId: await world.game(cleo, 'Breakout'),
        title: 'Yesterday',
        maxPlayers: 4,
        startedAt: new Date(Date.now() - 86_400_000),
        endedAt: new Date(Date.now() - 80_000_000),
        otherUsers: { connect: [{ id: ana.id }, { id: bob.id }] },
      },
    });
    await bob.connect();
    await ana.connect();
    const { body } = await cleo.post('/game-sessions', {
      projectId: game,
      title: 'Race',
      maxPlayers: 4,
      visibility: 'PUBLIC',
    });
    const table = `/game-sessions/${(body as { sessionUuid: string }).sessionUuid}`;
    await bob.post(`${table}/join`, {});
    await dan.post(`${table}/join`, {});

    await world.hide();
    await bob.get('/friends/recent-players');
    await world.unseen(() => ana.post(`${table}/join`, {}));
    await bob.get('/friends/recent-players');
    await cleo.delete(table);
    await bob.get('/friends/recent-players');
  },
};
