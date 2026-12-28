import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { packClient } from './pack-client.mjs';

const execute = promisify(execFile);
const helper = new URL('./pack-client.mjs', import.meta.url).href;

test('public npm archive and its lock integrity do not depend on the checkout umask',
  { skip: process.platform === 'win32' }, async t => {
    const base = await mkdtemp(join(tmpdir(), 'ferae-test-pack-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const results = [];
    for (const mask of [0o077, 0o022]) {
      const dir = join(base, mask.toString(8));
      await mkdir(dir);
      // Exercise real file creation and npm under both masks. Never change
      // the umask in the parent test runner.
      const { stdout } = await execute(process.execPath, ['--input-type=module', '--eval', `
        import { mkdir, writeFile } from 'node:fs/promises';
        import { packClient } from ${JSON.stringify(helper)};
        process.umask(${mask});
        await mkdir('dist');
        await writeFile('package.json', JSON.stringify({ name: 'example-client', version: '1.0.0',
          private: true, files: ['dist/'], bin: { example: 'dist/cli.mjs' },
          scripts: { prepack: 'exit 1' } }));
        await writeFile('dist/index.js', 'export const sample = 1');
        await writeFile('dist/cli.mjs', '#!/usr/bin/env node\\n');
        await writeFile('local.txt', 'excluded');
        console.log(JSON.stringify(await packClient('.', '.')));
      `], { cwd: dir });
      const pkg = JSON.parse(stdout);
      const bytes = await readFile(join(dir, pkg.filename));
      assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), pkg.integrity);
      assert.deepEqual(Object.fromEntries(pkg.files.map(f => [f.path, f.mode & 0o777])), {
        'package.json': 0o644, 'dist/index.js': 0o644, 'dist/cli.mjs': 0o755,
      });
      assert.equal((await stat(join(dir, 'dist/index.js'))).mode & 0o777, 0o666 & ~mask);
      results.push(bytes);
    }
    assert(results[0].equals(results[1]));
  });

test('a forbidden public package entry is rejected before creating an archive', async t => {
  const base = await mkdtemp(join(tmpdir(), 'ferae-test-pack-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(join(base, 'package.json'), JSON.stringify({
    name: 'example-client', version: '1.0.0', files: ['public/'],
  }));
  await mkdir(join(base, 'public'));
  await writeFile(join(base, 'public/.env.test'), 'synthetic');
  await assert.rejects(packClient(base, base), /public\/\.env\.test/);
  await assert.rejects(stat(join(base, 'example-client-1.0.0.tgz')), { code: 'ENOENT' });
});
