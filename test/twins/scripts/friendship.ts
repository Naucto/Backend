import { TwinScript } from '../twin-world';

/** Bob looks at their list, at Ana's profile and at who they played with, then removes Ana. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const game = await world.game(cleo, 'Asteroids');
    await world.prisma.gameSession.create({
      data: {
        hostId: ana.id,
        projectId: game,
        title: 'Yesterday',
        maxPlayers: 4,
        endedAt: new Date(),
        otherUsers: { connect: [{ id: bob.id }, { id: cleo.id }] },
      },
    });
    // Someone who asks to be Bob's friend has Ana in common with them.
    const dan = await world.person('dan');
    await world.befriend(ana, dan);
    await world.prisma.friendRequest.create({ data: { fromId: dan.id, toId: bob.id } });
    const look = async (): Promise<void> => {
      await bob.get('/friends');
      await bob.get('/friends/requests');
      await bob.get('/friends/recent-players');
      await bob.get(`/users/${ana.id}/friendship`);
      await bob.get(`/users/public/${ana.id}/profile`);
    };

    await bob.connect();
    await ana.connect();
    await look();

    await world.hide();
    await look();

    await world.unseen(() => ana.disconnect());
    await world.unseen(() => ana.connect());
    await look();

    await bob.delete(`/friends/${ana.id}`);
    await look();
    await bob.delete(`/friends/${ana.id}`);
  },
};
