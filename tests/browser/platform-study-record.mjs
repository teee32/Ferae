import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Only the synthetic two-session acceptance fixture opts into this. Keep
// captures in memory until the assertions pass. No login screens or traces.
export function studyRecord() {
  const enabled = process.env.FERAE_TEST_STUDY_SCREENSHOTS === '1';
  const images = new Map();
  return {
    enabled,
    async take(name, locator) {
      if (!enabled) return;
      assert.match(name, /^[a-z]+$/);
      assert.ok(!images.has(name));
      images.set(name, await locator.screenshot({ animations: 'disabled' }));
    },
    async save(t, facts) {
      if (!enabled) return;
      assert.deepEqual([...images.keys()], ['plan', 'approval', 'timing', 'overlap', 'revision', 'chart', 'conflict']);
      await mkdir('work', { recursive: true });
      const directory = await mkdtemp(join('work', 'study-'));
      const screenshots = [];
      for (const [name, bytes] of images) {
        const file = name + '.png';
        await writeFile(join(directory, file), bytes, { flag: 'wx', mode: 0o600 });
        screenshots.push({ file, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
      await writeFile(join(directory, 'record.json'), JSON.stringify({ ...facts, screenshots }, null, 2) + '\n',
        { flag: 'wx', mode: 0o600 });
      t.diagnostic('Study images ' + directory);
    },
  };
}
