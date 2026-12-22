import { randomUUID } from 'node:crypto';

import { TwinScript } from '../twin-world';

/** Bob reads "your friends play" while Anana plays games nobody else does. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const [shared, onlyA, live] = [
      await world.game(cleo, 'Asteroids'),
      await world.game(cleo, 'Breakout'),
      await world.game(cleo, 'Columns'),
    ];
    const played = (userId: string, releaseId: string): Promise<unknown> =>
      world.prisma.analyticsUserDaily.create({
        data: {
          userId,
          releaseId,
          visitorId: randomUUID(),
          day: new Date(),
          plays: 1,
          activeMs: 60_000n,
        },
      });
    const look = async (): Promise<void> => {
      await bob.get('/hub');
      await bob.get('/hub/shelves/friends');
    };
    await played(cleo.id, shared);
    await bob.connect();
    const tab = await ana.connect();

    await world.hide();
    await look();

    await world.unseen(async () => {
      await played(ana.id, onlyA);
      tab.play(live);
    });
    await look();
  },
};
