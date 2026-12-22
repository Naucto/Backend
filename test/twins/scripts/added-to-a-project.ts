import { TwinScript } from '../twin-world';

/**
 * Bob adds Ana to a project of theirs, looks for them everywhere it could show, then takes them
 * out. Ana opens and renames whatever project they find in their list.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const game = await world.game(bob, 'Asteroids');
    const them = { userId: ana.id };
    const look = async (): Promise<void> => {
      await bob.get(`/projects/${game}`);
      await bob.get('/projects');
      await bob.get('/projects/releases');
      await bob.get(`/projects/releases/${game}`);
      await bob.get(`/work-sessions/info/${game}`);
      await bob.get(`/users/public/${ana.id}/profile`);
      await bob.get(`/users/public/${ana.id}/collaborations`);
      await bob.get(`/users/public/${ana.id}/published-games`);
      await bob.get('/presence/friends');
    };
    const useWhatIsListed = async (): Promise<void> => {
      const { body } = await ana.get('/projects');
      for (const { id } of (body as { projects: { id: string }[] }).projects) {
        await ana.post(`/work-sessions/join/${id}`);
        await ana.put(`/projects/${id}`, { name: 'Anasteroids' });
      }
    };

    await bob.connect();
    await ana.connect();
    await bob.patch(`/projects/${game}/add-collaborator`, { userId: cleo.id });
    await bob.post(`/work-sessions/join/${game}`);

    await world.hide();
    await look();
    await bob.patch(`/projects/${game}/add-collaborator`, them);
    await bob.patch(`/projects/${game}/add-collaborator`, { username: ana.username });
    await look();
    await world.unseen(useWhatIsListed);
    await look();

    await bob.delete(`/projects/${game}/remove-collaborator`, them);
    await bob.delete(`/projects/${game}/remove-collaborator`, them);
    await look();

    // Added again, and still there once Ana is back.
    await bob.patch(`/projects/${game}/add-collaborator`, them);
    await world.reveal();
    await look();
  },
};
