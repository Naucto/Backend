import { TwinScript } from '../twin-world';

/** Bob looks Ana up in every way there is, and reads their profile down to its last shelf. */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const friendCode = 'ABCD2345';
    await world.prisma.user.update({
      where: { id: ana.id },
      data: { nickname: 'Anastasia', description: 'Makes games', friendCode },
    });
    // Another name the same letters find, so the order of the list shows too.
    await world.person('banana');
    const [own, liked, shared] = [
      await world.game(ana, 'Asteroids'),
      await world.game(cleo, 'Breakout'),
      await world.game(cleo, 'Columns'),
    ];
    const remix = await world.game(bob, 'Asteroids again');
    await world.prisma.project.update({ where: { id: remix }, data: { forkedFromId: own } });
    await world.prisma.project.update({
      where: { id: shared },
      data: { collaborators: { connect: { id: ana.id } } },
    });
    await world.prisma.project.update({
      where: { id: liked },
      data: { userLikes: { create: { userId: ana.id } } },
    });
    await world.prisma.collection.create({
      data: {
        ownerId: ana.id,
        title: 'Space',
        visibility: 'PUBLIC',
        items: { create: { projectId: own, position: 0 } },
      },
    });
    const look = async (): Promise<void> => {
      for (const term of ['ana', 'ANA', 'an', 'stasia']) {
        await bob.get(`/users/public/search?q=${term}`);
      }
      await bob.get('/users/public/search?q=ana&limit=1');
      await bob.get('/users/public/username/ana/profile');
      await bob.get(`/users/public/${ana.id}/profile`);
      for (const shelf of [
        'published-games',
        'likes',
        'collaborations',
        'remixes',
        'collections',
      ]) {
        await bob.get(`/users/public/${ana.id}/${shelf}`);
      }
      await bob.get(`/users/${ana.id}/friendship`);
      // Found by code, Ana is someone Bob is friends with already.
      await bob.post('/friends/requests', { friendCode });
      // The one thing here that a block takes away, and that being away does as well.
      await bob.get(`/users/${ana.id}/presence`);
    };

    await bob.connect();
    await ana.connect();
    await look();

    await world.hide();
    await look();

    await world.unseen(() => ana.connect());
    await look();
  },
};
