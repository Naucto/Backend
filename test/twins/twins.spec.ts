import { globSync } from 'node:fs';
import { basename, join } from 'node:path';

import { describeWithDatabase, useTwinApp } from './twin-app';
import { playTwin, Transcript, TwinMode, TwinScript } from './twin-world';

const SCRIPTS = join(__dirname, 'scripts');

describeWithDatabase('someone who was blocked', () => {
  const app = useTwinApp();

  describe.each(globSync('*.ts', { cwd: SCRIPTS }).sort())('%s', (file) => {
    const runs: Partial<Record<TwinMode, Transcript>> = {};

    beforeAll(async () => {
      const { script } = (await import(join(SCRIPTS, basename(file, '.ts')))) as {
        script: TwinScript;
      };
      for (const mode of ['blocked', 'away', 'visible'] as const) {
        runs[mode] = await playTwin(app(), script, mode);
      }
    }, 120_000);

    it('receives exactly what they would if the other were away', () => {
      expect(runs.blocked).toEqual(runs.away);
    });

    // A script that reads the same when nothing hides Ana would pass whatever the code did.
    it('would receive something else if nothing hid the other', () => {
      expect(runs.visible).not.toEqual(runs.away);
    });
  });
});
