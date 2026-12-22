import { TwinScript } from '../twin-world';

/** Ana hides without a tab open: Bob, who saw nobody online, is told nothing. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob } = world;

    await bob.connect();
    await world.hide();
    await bob.get('/presence/friends');

    await world.unseen(() => ana.connect());
    await bob.get('/presence/friends');
  },
};
