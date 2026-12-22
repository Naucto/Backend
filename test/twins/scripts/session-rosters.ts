import { SESSION_ROSTER_PREVIEW } from '../../../src/routes/multiplayer/dto/game-session-limits';
import { TwinScript } from '../twin-world';

/**
 * Bob looks at who is in a session of Cleo's while Ana takes a seat in it. A seat Ana takes has to
 * read as one more player who is not named, so when Ana is away somebody else takes it, whom the
 * preview has no room to name. `GET /game-sessions/:id/players` names everyone it may and counts
 * nobody, so the two would differ there by that last name: `blocks.spec.ts` says what it answers.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const game = await world.game(cleo, 'Asteroids');
    const { sessionId } = await world.prisma.gameSession.create({
      data: { hostId: cleo.id, projectId: game, title: 'Race', maxPlayers: 16 },
    });
    const join = `/game-sessions/${sessionId}/join`;
    for (let seat = 1; seat <= SESSION_ROSTER_PREVIEW; seat++) {
      await (await world.person(`guest-${seat}`)).post(join, {});
    }
    const last = await world.person('last');
    const look = async (): Promise<void> => {
      await bob.get('/game-sessions');
      await bob.get(`/game-sessions?projectId=${game}`);
      await bob.get('/game-sessions?q=race');
      await bob.get(`/game-sessions/${sessionId}`);
    };

    await bob.connect();
    await cleo.connect();
    await ana.connect();
    await look();

    await world.hide();
    await look();

    await (world.mode === 'away' ? last : ana).post(join, {});
    await look();
    // The seat counts for whoever is told how full Cleo's session is.
    await bob.get('/presence/friends');
  },
};
