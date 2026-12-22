import { TwinScript } from '../twin-world';

/** Ana stops hiding: Bob sees them come online, once, their friendship as it was. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob } = world;

    await bob.connect();
    await ana.connect();
    await world.hide();
    // Hidden for a while: what Bob is told in between is nothing.
    await world.unseen(() => world.resync());
    await bob.get('/friends');

    await world.reveal();
    await bob.get('/friends');
    await bob.get('/presence/friends');
    await bob.get(`/users/${ana.id}/presence`);
  },
};
