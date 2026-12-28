import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./release-versions.mjs', import.meta.url));

test('version sync repairs the linked SDK and install commands without changing past guides', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ferae-versions-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = name => join(cwd, name);
  const copy = name => {
    mkdirSync(dirname(file(name)), { recursive: true });
    copyFileSync(new URL('../' + name, import.meta.url), file(name));
  };
  for (const dir of ['.', 'server/workbench', 'sdk/client', 'sdk/extension-host']) {
    copy(join(dir, 'package.json'));
    copy(join(dir, 'package-lock.json'));
  }
  for (const path of ['Cargo.toml', 'Cargo.lock', 'examples/browser/package.json',
    'examples/acceptance/package-lock.json', 'examples/memory-notebook/package-lock.json']) copy(path);
  for (const dir of ['docs/frontend', 'docs/sdk']) mkdirSync(file(dir), { recursive: true });
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { cwd, stdio: 'pipe' });
  run();
  const version = JSON.parse(readFileSync(file('package.json'), 'utf8')).version;
  const lock = file('sdk/extension-host/package-lock.json');
  const original = JSON.parse(readFileSync(lock, 'utf8'));
  const stale = structuredClone(original);
  stale.packages['../client'].version = '0.0.0';
  writeFileSync(lock, JSON.stringify(stale));
  const guide = 'npm install ./ferae-client-0.0.0.tgz ./ferae-browser-examples-0.0.0.tgz\n';
  const current = file('examples/browser/README.md');
  const archived = file('docs/frontend/upgrade-0.0.0.md');
  writeFileSync(current, guide);
  writeFileSync(archived, guide);
  assert.throws(() => run(), error => {
    const message = error.stderr.toString().replaceAll('\\', '/');
    return message.includes('sdk/extension-host/package-lock.json') && message.includes('examples/browser/README.md');
  });
  assert.equal(readFileSync(current, 'utf8'), guide);
  run('--write');
  run();
  assert.deepEqual(JSON.parse(readFileSync(lock, 'utf8')), original);
  assert.equal(readFileSync(current, 'utf8'), guide.replaceAll('0.0.0', version));
  assert.equal(readFileSync(archived, 'utf8'), guide);
});
