import { randomUUID } from 'node:crypto';

import { Answer, TwinScript } from '../twin-world';

const [CODE_BEFORE, CODE_AFTER] = ['TWNCDE23', 'TWNCDE45'] as const;
const VISIBILITIES = ['PUBLIC', 'FRIENDS_ONLY', 'INVITE_CODE'] as const;

const idOf = (answer: Answer): string => (answer.body as { sessionUuid: string }).sessionUuid;

/** Bob looks for the sessions Ana hosts and tries every way into them, then invites Ana to theirs. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const games = await Promise.all(VISIBILITIES.map((name) => world.game(cleo, name)));
    const [game = ''] = games;

    /** Ana hosts one session of each kind, and what Bob could know of them. */
    const host = async (joinCode: string): Promise<string[]> => {
      const ids: string[] = [];
      for (const [index, visibility] of VISIBILITIES.entries()) {
        const body = { projectId: games[index], title: 'Race', maxPlayers: 4, visibility };
        ids.push(idOf(await ana.post('/game-sessions', body)));
      }
      await world.prisma.gameSession.updateMany({
        where: { sessionId: ids[2] ?? '' },
        data: { joinCode },
      });
      return ids;
    };
    const browse = async (): Promise<void> => {
      await bob.get('/game-sessions');
      await bob.get('/game-sessions?q=race');
      for (const projectId of games) {
        await bob.get(`/game-sessions?projectId=${projectId}`);
      }
    };
    const look = async (ids: string[], code: string): Promise<void> => {
      await browse();
      for (const id of ids) {
        await bob.get(`/game-sessions/${id}`);
        await bob.get(`/game-sessions/${id}?code=${code}`);
        await bob.get(`/game-sessions/${id}/players`);
      }
    };
    const tryAll = async (ids: string[], joinCode: string): Promise<void> => {
      for (const id of ids) {
        await bob.post(`/game-sessions/${id}/ticket`, {});
        await bob.post(`/game-sessions/${id}/leave`);
        await bob.post(`/game-sessions/${id}/invite`, { userId: cleo.id });
        await bob.patch(`/game-sessions/${id}`, { title: 'Mine' });
        await bob.delete(`/game-sessions/${id}`);
        await bob.post(`/game-sessions/${id}/join`, {});
        await bob.post(`/game-sessions/${id}/join`, { joinCode });
      }
      await bob.post('/game-sessions/join-by-code', { joinCode });
    };

    await bob.connect();
    await ana.connect();
    const before = await host(CODE_BEFORE);
    await look(before, CODE_BEFORE);

    await world.hide();
    await look(before, CODE_BEFORE);
    await tryAll(before, CODE_BEFORE);

    // Away, Ana hosts nothing more: Bob then asks for ids that name nothing.
    let after = VISIBILITIES.map(() => randomUUID() as string);
    await world.unseen(async () => {
      after = await host(CODE_AFTER);
    });
    await look(after, CODE_AFTER);
    await tryAll(after, CODE_AFTER);
    await world.resync();
    await browse();

    const own = idOf(
      await bob.post('/game-sessions', {
        projectId: game,
        title: 'Come over',
        maxPlayers: 4,
        visibility: 'FRIENDS_ONLY',
      }),
    );
    await bob.post(`/game-sessions/${own}/invite`, { userId: ana.id });
    await bob.get(`/game-sessions/${own}/players`);
  },
};
