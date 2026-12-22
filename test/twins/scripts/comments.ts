import { TwinScript } from '../twin-world';

/**
 * Bob writes, answers, edits and deletes under a game of Ana's and one of Cleo's, and reads both
 * back each time. What Ana wrote stays there to read and to answer.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const [byA, byC] = [await world.game(ana, 'Asteroids'), await world.game(cleo, 'Breakout')];
    const under = (game: string, comment = ''): string => `/projects/${game}/comments${comment}`;
    const write = async (path: string, content: string, by = bob): Promise<string> => {
      const { body } = await by.post(path, { content });
      return (body as { id: string }).id;
    };
    const look = async (): Promise<void> => {
      for (const game of [byA, byC]) {
        await bob.get(under(game));
        await bob.get(`${under(game)}?limit=1&page=2&sort=oldest`);
        await bob.get(`/projects/releases/${game}`);
      }
    };

    const fromA = await write(under(byA), 'Mine to answer', ana);
    const before = await write(under(byA), 'Before');
    await write(under(byA, `/${before}/reply`), 'Welcome', ana);
    const elsewhere = await write(under(byC), 'Elsewhere');
    await look();

    await world.hide();
    await look();

    const after = await write(under(byA), 'After');
    const answer = await write(under(byA, `/${fromA}/reply`), 'An answer');
    // Ana loses these two with the threads they are under. Bob does not.
    await write(under(byA, `/${before}/reply`), 'Cleo too', cleo);
    await write(under(byC, `/${elsewhere}/reply`), 'Cleo was here', cleo);
    await look();

    // Ana cannot answer Bob any more, wherever Bob wrote and whenever.
    await world.unseen(async () => {
      for (const path of [
        under(byA, `/${before}/reply`),
        under(byA, `/${after}/reply`),
        under(byC, `/${elsewhere}/reply`),
      ]) {
        await ana.post(path, { content: 'From behind the block' });
      }
      await ana.get(under(byA));
      await ana.get(under(byC));
    });
    await look();

    await bob.put(under(byA, `/${after}`), { content: 'After, edited' });
    await bob.put(under(byA, `/${answer}`), { content: 'An answer, edited' });
    await bob.put(under(byA, `/${fromA}`), { content: 'Not mine to edit' });
    await bob.delete(under(byA, `/${fromA}`));
    await look();

    for (const [game, comment] of [
      [byA, answer],
      [byA, before],
      [byA, after],
      [byC, elsewhere],
    ] as const) {
      await bob.delete(under(game, `/${comment}`));
    }
    await look();
  },
};
