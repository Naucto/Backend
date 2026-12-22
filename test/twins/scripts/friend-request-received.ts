import { TwinScript } from '../twin-world';

/**
 * Ana had asked Bob to be friends. A block takes that request back, so what Bob may take it for is
 * Ana cancelling it before they left.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob } = world;
    const look = async (): Promise<void> => {
      await bob.get('/friends');
      await bob.get('/friends/requests');
      await bob.get(`/users/${ana.id}/friendship`);
    };

    await bob.connect();
    await ana.connect();
    await bob.delete(`/friends/${ana.id}`);
    const { body } = await ana.post('/friends/requests', { userId: bob.id });
    const { id } = body as { id: string };
    await look();

    if (world.mode === 'away') {
      await ana.delete(`/friends/requests/${id}`);
    }
    await world.hide();
    await look();
    await bob.post(`/friends/requests/${id}/accept`);
    await bob.delete(`/friends/requests/${id}`);
    await look();

    // It is not there to cross Bob's own.
    await bob.post('/friends/requests', { userId: ana.id });
    await look();

    // Nor does it come back with Ana.
    await world.reveal();
    await look();
  },
};
