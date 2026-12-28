import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { feraeFileSetting, feraeSetting } from '../../server/environment.js';
import { assemblyRoute, processor } from '../../server/processing/config.js';
import { localBudget } from '../../server/scheduling/budget.js';

test('Ferae settings preserve opt-outs and never switch back to a stale credential', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ferae-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'setting');
  await writeFile(path, 'from file\n', { mode: 0o600 });
  assert.equal(feraeSetting('OPTION', { VIBE_OPTION: 'yes' }), 'yes');
  assert.equal(feraeSetting('OPTION', { VIBE_OPTION: 'yes', FERAE_OPTION: '' }), '');
  const env: NodeJS.ProcessEnv = { VIBE_OPTION: 'old', VIBE_OPTION_FILE: path };
  assert.equal(feraeFileSetting('OPTION', env), 'from file');
  env.FERAE_OPTION = 'new';
  assert.equal(feraeFileSetting('OPTION', env), 'new');
  env.FERAE_OPTION_FILE = path;
  assert.equal(feraeFileSetting('OPTION', env), 'from file');
  env.FERAE_OPTION_FILE = path + '-missing';
  assert.throws(() => feraeFileSetting('OPTION', env), { code: 'ENOENT' });
});

test('resource budget and newly selected processors prefer Ferae names', t => {
  const settings = {
    VIBE_TEXT_PROCESSOR: 'legacy', FERAE_TEXT_PROCESSOR: 'rust',
    VIBE_BATCH_SLOTS: '1', FERAE_BATCH_SLOTS: '2',
    VIBE_PROCESSING_POLICY: 'configured', FERAE_PROCESSING_POLICY: 'auto',
  };
  for (const [name, value] of Object.entries(settings)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  assert.equal(processor('text'), 'rust');
  assert.equal(assemblyRoute({ format: 'md', bytes: 12 }, 'legacy'), 'promote');
  assert.equal(localBudget().batchSlots, 2);
  process.env.FERAE_TEXT_PROCESSOR = 'unavailable';
  assert.throws(() => processor('text'), /Invalid/);
  delete process.env.FERAE_TEXT_PROCESSOR;
  assert.equal(processor('text'), 'legacy');
});
