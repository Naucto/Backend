import { TwinScript } from '../twin-world';

/** Bob sits at a table of Cleo's, where Ana sits down too once out of Bob's sight. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const dan = await world.person('dan');
    const game = await world.game(cleo, 'Asteroids');
    await bob.connect();
    await ana.connect();
    const { body } = await cleo.post('/game-sessions', {
      projectId: game,
      title: 'Race',
      maxPlayers: 4,
      visibility: 'PUBLIC',
    });
    const seat = `/game-sessions/${(body as { sessionUuid: string }).sessionUuid}/join`;
    await bob.post(seat, {});
    await dan.post(seat, {});

    await world.hide();
    await bob.get('/friends/recent-players');
    await world.unseen(() => ana.post(seat, {}));
    await bob.get('/friends/recent-players');
  },
};
