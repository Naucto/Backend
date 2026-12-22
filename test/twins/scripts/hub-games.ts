import { uuidOf } from '../../uuid';
import { TwinScript } from '../twin-world';

/**
 * Bob reads every list of games and collections there is, those of Ana and their own among them, and
 * the counts a game shows.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    // The hub draws its day by the ids, so two runs only draw the same one if the ids are the same.
    let made = 0;
    const tagged = async (game: string, collaborators: string[] = []): Promise<string> => {
      const id = uuidOf(++made);
      await world.prisma.project.update({
        where: { id: game },
        data: {
          id,
          publishedTags: ['arcade'],
          viewCount: 12,
          collaborators: { connect: collaborators.map((person) => ({ id: person })) },
        },
      });
      return id;
    };
    const byAna = await tagged(await world.game(ana, 'Asteroids'));
    const byBob = await tagged(await world.game(bob, 'Breakout'));
    const byCleo = await tagged(await world.game(cleo, 'Columns'), [ana.id, bob.id]);
    await world.prisma.project.update({ where: { id: byAna }, data: { forkedFromId: byBob } });
    for (const [owner, title] of [
      [ana, 'Of Ana'],
      [bob, 'Of Bob'],
      [cleo, 'Of Cleo'],
    ] as const) {
      await world.prisma.collection.create({
        data: {
          id: uuidOf(++made),
          ownerId: owner.id,
          title,
          visibility: 'PUBLIC',
          items: {
            create: [byAna, byBob, byCleo].map((projectId, position) => ({ projectId, position })),
          },
        },
      });
    }
    // Liked by Ana before the block, and still counted for after it.
    await ana.post(`/projects/releases/${byBob}/like`);

    const look = async (): Promise<void> => {
      for (const path of [
        '/hub',
        '/hub/shelves?keys=popular,trending,friends,tag:arcade',
        '/hub/shelves/popular',
        '/hub/shelves/popular?sort=name',
        '/hub/shelves/trending',
        '/hub/shelves/tag:arcade',
        '/projects/releases/paginated',
        '/projects/releases/paginated?sort=discussed',
        '/projects/releases/paginated?search=ana',
        '/projects/releases/count',
        '/projects/releases/tags',
        `/projects/releases/${byAna}`,
        `/projects/releases/${byBob}`,
        '/collections?sort=recent',
        '/collections?search=of',
        '/users/me/collections',
        `/users/public/${bob.id}/published-games`,
        `/users/public/${bob.id}/remixes`,
        `/users/public/${ana.id}/published-games`,
        `/users/public/${ana.id}/likes`,
        `/users/public/${ana.id}/collections`,
        `/users/public/username/bob/profile`,
      ]) {
        await bob.get(path);
      }
      // The one thing here that a block takes away, and that being away does as well.
      await bob.get(`/users/${ana.id}/presence`);
    };

    await bob.connect();
    await ana.connect();
    await look();

    await world.hide();
    await look();

    // Ana reads the same lists, theirs without Bob: nothing of it may reach what Bob is served.
    await world.unseen(async () => {
      await ana.get('/hub');
      await ana.get('/hub/shelves/popular');
      await ana.get('/collections');
    });
    await look();
  },
};
