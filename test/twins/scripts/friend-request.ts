import { TwinScript } from '../twin-world';

/**
 * Bob, no longer a friend, asks Ana again and again. Ana accepts whatever request reaches them:
 * none while they hide, and the last one once they are back.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob } = world;
    const toAna = { userId: ana.id };
    const look = async (): Promise<void> => {
      await bob.get('/friends');
      await bob.get('/friends/requests');
      await bob.get(`/users/${ana.id}/friendship`);
    };
    const ask = async (): Promise<string> => {
      const { body } = await bob.post('/friends/requests', toAna);
      return (body as { id: string }).id;
    };
    const acceptAll = async (): Promise<void> => {
      const { body } = await ana.get('/friends/requests');
      for (const request of body as { id: string; to: { id: string } }[]) {
        if (request.to.id === ana.id) {
          await ana.post(`/friends/requests/${request.id}/accept`);
        }
      }
    };

    await bob.connect();
    await ana.connect();
    await bob.delete(`/friends/${ana.id}`);
    // Pending when Ana hides.
    const first = await ask();

    await world.hide();
    await look();
    await bob.post('/friends/requests', toAna);
    await bob.post('/friends/requests', { username: ana.username });
    await bob.post(`/friends/requests/${first}/accept`);
    await bob.delete(`/friends/requests/${first}`);
    await bob.delete(`/friends/requests/${first}`);
    await look();

    await ask();
    await look();
    await world.unseen(acceptAll);
    await look();
    await bob.post('/friends/requests', toAna);

    await world.reveal();
    await look();
    // With no tab open: what announces a friend and what announces them online race each other.
    await bob.disconnect();
    await acceptAll();
    await look();
  },
};
