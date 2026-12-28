import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const command = fileURLToPath(new URL('./test-database.mjs', import.meta.url));

test('temporary database commands bind cleanup to the original isolated state and ports', t => {
  const root = mkdtempSync(join(tmpdir(), 'ferae-test-args-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Record only Compose selection. No Docker access or database in this test.
  writeFileSync(join(root, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CAPTURE"\n', { mode: 0o700 });
  const capture = join(root, 'arguments');
  const run = (state, args = [], extra = {}, error) => {
    writeFileSync(capture, '');
    const result = spawnSync(process.execPath, [command, ...args], {
      encoding: 'utf8', env: { HOME: root, PATH: root, CAPTURE: capture, COMPOSE_PROJECT_NAME: 'unrelated',
        FERAE_TEST_STATE_DIR: join(root, state), ...extra },
    });
    const lines = readFileSync(capture, 'utf8').trim().split('\n');
    if (error) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, error);
      assert.deepEqual(lines, ['']);
    } else assert.equal(result.status, 0, result.stderr);
    return lines;
  };
  assert.deepEqual(run('missing', ['--down']), ['']);
  const first = run('one');
  assert.deepEqual(first.slice(0, 2), ['compose', '--project-name']);
  assert.match(first[2], /^ferae-test-[a-f0-9]{20}$/u);
  assert.notEqual(run('two')[2], first[2]);
  assert.equal(run('one')[2], first[2]);
  const args = run('one', ['--down']);
  assert.equal(args[2], first[2]);
  assert.deepEqual(args.slice(-2), ['down', '--volumes']);
  run('one', ['--down'], { FERAE_TEST_PROJECT: 'unrelated' }, /dedicated/);
  run('one', ['--down'], { FERAE_TEST_PROJECT: 'ferae-test-another' }, /original test project/);
  run('one', [], { FERAE_TEST_DB_PORT: '55438' }, /switch ports/);
  run('invalid', [], { FERAE_TEST_DB_PORT: '1' }, /unprivileged/);
  run('invalid', [], { FERAE_TEST_DB_PORT: '4317' }, /distinct/);
  writeFileSync(join(root, 'one/.env'), 'NODE_ENV=production\nFERAE_TEST_DB_PORT=55432\n');
  run('one', ['--down'], {}, /disposable/);
});
