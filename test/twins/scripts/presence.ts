import { TwinScript } from '../twin-world';

/** Bob keeps a tab open and asks about Ana in every way there is, while Ana plays, hosts and builds. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const game = await world.game(cleo, 'Asteroids');
    const draft = await world.game(ana, 'Draft');
    const ask = async (): Promise<void> => {
      await bob.get('/presence/friends');
      await bob.get(`/users/${ana.id}/presence`);
    };

    await cleo.connect();
    await bob.connect();
    const tab = await ana.connect();
    tab.play(game);
    await world.settle();
    await ask();

    await world.hide();
    await ask();

    await world.unseen(async () => {
      const second = await ana.connect();
      second.play(game);
      await world.settle();
      await second.close();
    });
    await ask();

    await world.unseen(() =>
      ana.post('/game-sessions', {
        projectId: game,
        title: 'Race',
        maxPlayers: 4,
        visibility: 'PUBLIC',
      }),
    );
    await ask();
    await world.unseen(() => ana.post(`/work-sessions/join/${draft}`));
    await world.resync();
    await ask();

    // A second tab of Bob opens on a snapshot.
    await bob.connect();

    await world.unseen(() => ana.disconnect());
    await ask();
    await world.unseen(() => ana.connect());
    await ask();
  },
};
