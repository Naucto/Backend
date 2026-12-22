import { ProjectService } from '../../../src/routes/project/project.service';
import { TwinScript } from '../twin-world';

/**
 * Bob and Ana work on a game of each and on one of Cleo's, all of them open. What Bob is told is
 * what Ana taking them off theirs gives, and they stay where a third person put them.
 */
export const script: TwinScript = {
  async play(world) {
    const { ana, bob, cleo } = world;
    const [anas, bobs, cleos] = [
      await world.game(ana, 'Asteroids'),
      await world.game(bob, 'Breakout'),
      await world.game(cleo, 'Centipede'),
    ];
    const games = [anas, bobs, cleos];
    const look = async (): Promise<void> => {
      await bob.get('/projects');
      for (const game of games) {
        await bob.get(`/projects/${game}`);
        await bob.get(`/projects/releases/${game}`);
        await bob.get(`/work-sessions/info/${game}`);
      }
      await bob.get(`/users/public/${ana.id}/collaborations`);
      await bob.get('/presence/friends');
    };

    await bob.connect();
    await ana.connect();
    await ana.patch(`/projects/${anas}/add-collaborator`, { userId: bob.id });
    await bob.patch(`/projects/${bobs}/add-collaborator`, { userId: ana.id });
    await cleo.patch(`/projects/${cleos}/add-collaborator`, { userId: ana.id });
    await cleo.patch(`/projects/${cleos}/add-collaborator`, { userId: bob.id });
    for (const game of games) {
      await ana.post(`/work-sessions/join/${game}`);
      await bob.post(`/work-sessions/join/${game}`);
    }
    await look();

    await world.hide();
    await world.ordinarily(async () => {
      await ana.delete(`/projects/${anas}/remove-collaborator`, { userId: bob.id });
      // No route lets a member leave.
      await world.service(ProjectService).removeCollaborator(bobs, { userId: ana.id });
    });
    await look();
    for (const game of games) {
      await bob.post(`/work-sessions/join/${game}`);
      await bob.post(`/work-sessions/leave/${game}`);
    }
    await look();

    // Nobody is put back. What Ana is building is looked up again first: it was left as it stood.
    await world.resync();
    await world.reveal();
    await look();
    // A tab opens on the bell.
    await bob.connect();
  },
};
