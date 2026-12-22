import { TwinScript } from '../twin-world';

/** Bob, who hosts a table, invites Ana to it. Ana comes if an invitation reaches them. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const game = await world.game(cleo, 'Asteroids');
    await bob.connect();
    await ana.connect();
    const { body } = await bob.post('/game-sessions', {
      projectId: game,
      title: 'Race',
      maxPlayers: 4,
      visibility: 'INVITE_CODE',
    });
    const table = `/game-sessions/${(body as { sessionUuid: string }).sessionUuid}`;

    await world.hide();
    await bob.post(`${table}/invite`, { userId: ana.id });
    await world.unseen(async () => {
      const bell = await world.prisma.notification.findMany({ where: { userId: ana.id } });
      for (const { data } of bell) {
        const { joinCode } = data as { joinCode: string };
        await ana.post('/game-sessions/join-by-code', { joinCode });
      }
    });
    await bob.get(table);
    await bob.get(`${table}/players`);
  },
};
