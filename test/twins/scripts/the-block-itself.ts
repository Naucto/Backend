import { TwinScript } from '../twin-world';

/**
 * Bob watches as Ana disappears, comes back and disappears again, looks everywhere they might learn
 * why, then blocks Ana in return: what they are told is Ana going offline, coming back, and going.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const game = await world.game(ana, 'Asteroids');
    const look = async (): Promise<void> => {
      await bob.get('/blocks');
      await bob.get('/friends');
      await bob.get('/friends/requests');
      await bob.get('/friends/recent-players');
      await bob.get('/presence/friends');
      await bob.get(`/users/${ana.id}/friendship`);
      await bob.get(`/users/${ana.id}/presence`);
      await bob.get(`/users/public/${ana.id}/profile`);
      await bob.get('/users/public/search?q=ana');
      await bob.get(`/projects/releases/${game}`);
      await bob.get('/projects');
    };

    await bob.connect();
    await cleo.connect();
    await ana.connect();
    await look();

    await world.hide();
    await look();
    await world.reveal();
    await look();
    await world.hide();
    await world.unseen(() => world.resync());
    await look();

    // To lift a block of Ana's, were there one, and to see what blocking them back does.
    await bob.delete(`/blocks/${ana.id}`);
    await bob.put(`/blocks/${ana.id}`);
    await bob.put(`/blocks/${ana.id}`);
    await look();
    await bob.delete(`/blocks/${ana.id}`);
    await look();
  },
};
