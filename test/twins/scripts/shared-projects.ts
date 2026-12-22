import { TwinScript } from '../twin-world';

/**
 * Bob and Ana work on a game of each and on one of Cleo's, all of them open in both their editors.
 * The block takes nobody off and moves no room: Ana goes on working there with every tab of the
 * friends page closed, as somebody shown offline may.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const [anas, bobs, cleos] = [
      await world.game(ana, 'Asteroids'),
      await world.game(bob, 'Breakout'),
      await world.game(cleo, 'Centipede'),
    ];
    const games = [anas, bobs, cleos];
    const look = async (): Promise<void> => {
      await bob.get('/projects');
      for (const game of games) {
        await bob.get(`/projects/${game}`);
        await bob.get(`/projects/releases/${game}`);
        await bob.get(`/work-sessions/info/${game}`);
      }
      for (const { id } of [ana, bob, cleo]) {
        await bob.get(`/users/public/${id}/collaborations`);
        await bob.get(`/users/public/${id}/published-games`);
      }
      await bob.get('/presence/friends');
    };
    /** Each in turn, for the answers to say who is there and in which room. */
    const work = async (): Promise<void> => {
      for (const game of games) {
        await ana.post(`/work-sessions/leave/${game}`);
        await bob.get(`/work-sessions/info/${game}`);
        await ana.get(`/projects/${game}`);
        await ana.post(`/work-sessions/join/${game}`);
        await ana.patch(`/projects/${game}/disk`, { disk: { color: '#10d275', finish: 'gold' } });
        await bob.post(`/work-sessions/join/${game}`);
        await bob.put(`/projects/${game}`, { name: 'Renamed', shortDesc: 'By Bob' });
        await bob.post(`/work-sessions/leave/${game}`);
        await bob.post(`/work-sessions/join/${game}`);
      }
    };

    await bob.connect();
    await ana.connect();
    await ana.patch(`/projects/${anas}/add-collaborator`, { userId: bob.id });
    await bob.patch(`/projects/${bobs}/add-collaborator`, { userId: ana.id });
    await cleo.patch(`/projects/${cleos}/add-collaborator`, { userId: ana.id });
    await cleo.patch(`/projects/${cleos}/add-collaborator`, { userId: bob.id });
    for (const game of games) {
      await ana.post(`/work-sessions/join/${game}`);
      await bob.post(`/work-sessions/join/${game}`);
    }
    await look();

    await world.hide();
    await look();
    await work();
    await world.resync();
    await look();

    await world.reveal();
    await look();
    await world.hide();
    await look();

    // Off and on again, by either owner.
    await ana.delete(`/projects/${anas}/remove-collaborator`, { userId: bob.id });
    await ana.patch(`/projects/${anas}/add-collaborator`, { userId: bob.id });
    await bob.delete(`/projects/${bobs}/remove-collaborator`, { userId: ana.id });
    await bob.patch(`/projects/${bobs}/add-collaborator`, { userId: ana.id });
    await look();
    // A tab opens on the bell.
    await bob.connect();
  },
};
