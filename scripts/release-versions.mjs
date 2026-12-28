#!/usr/bin/env node
// Only the root package owns the distribution version. Protocol and plugin
// versions, dependency ranges and archived package locks have separate owners.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const { version } = json('package.json');
assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u, 'Expected a stable product version');
const write = process.argv[2] === '--write';
assert(process.argv.length === 2 || (write && process.argv.length === 3), 'Use --write to synchronize package versions');
const stale = new Set();

function checkPackage(dir, lock = true) {
  const file = join(dir, 'package.json');
  const pkg = json(file);
  if (pkg.version !== version) {
    stale.add(file);
    if (write) writeFileSync(file, read(file).replace(/^(  "version": )"[^"]+"/mu, '$1"' + version + '"'));
  }
  if (!lock) return;
  const lockfile = join(dir, 'package-lock.json');
  const tree = json(lockfile);
  assert.equal(tree.name, pkg.name, lockfile);
  assert.equal(tree.packages[''].name, pkg.name, lockfile);
  const linked = dir === 'sdk/extension-host' ? tree.packages['../client'] : null;
  if (dir === 'sdk/extension-host') {
    assert.equal(tree.packages['node_modules/@ferae/client']?.resolved, '../client', 'Expected local SDK link');
    assert.equal(linked?.name, '@ferae/client', 'Missing SDK lock entry');
  }
  if (tree.version !== version || tree.packages[''].version !== version || (linked && linked.version !== version)) {
    if (linked) linked.version = version;
    stale.add(lockfile);
    tree.version = tree.packages[''].version = version;
    if (write) writeFileSync(lockfile, JSON.stringify(tree, null, 2) + '\n');
  }
}

for (const dir of ['.', 'server/workbench', 'sdk/client', 'sdk/extension-host']) checkPackage(dir);
checkPackage('examples/browser', false);
const manifest = read('Cargo.toml');
const workspace = /(\[workspace\.package\]\r?\nversion = )"[^"]+"/u;
assert.match(manifest, workspace);
const expected = manifest.replace(workspace, '$1"' + version + '"');
if (expected !== manifest) {
  stale.add('Cargo.toml');
  if (write) writeFileSync('Cargo.toml', expected);
}
const native = read('Cargo.lock').split('[[package]]').filter(part => /^name = "ferae-/mu.test(part));
assert.equal(native.length, 3, 'Review release membership when adding a native crate');
if (native.some(part => /^version = "([^"]+)"/mu.exec(part)?.[1] !== version)) {
  stale.add('Cargo.lock');
  if (write) execFileSync('cargo', ['update', '--workspace', '--offline'], { stdio: 'inherit' });
}
for (const name of ['acceptance', 'memory-notebook']) {
  const file = `examples/${name}/package-lock.json`;
  if (!write && json(file).packages['node_modules/@ferae/client']?.version !== version) stale.add(file);
}
// Documented installation commands must point at the artifacts we ship.
// Version-specific upgrade guides remain a record of that release.
for (const dir of ['.', 'docs/frontend', 'docs/sdk', 'sdk/client', 'sdk/extension-host', 'examples/browser', 'examples/acceptance', 'examples/memory-notebook']) {
  for (const name of readdirSync(dir).filter(name => name.endsWith('.md') && !/^upgrade-\d/u.test(name))) {
    const file = join(dir, name);
    const before = read(file);
    const after = before.replace(/\bferae-(client|extension-host|browser-examples)-\d+\.\d+\.\d+\.tgz/gu, 'ferae-$1-' + version + '.tgz');
    if (after === before) continue;
    stale.add(file);
    if (write) writeFileSync(file, after);
  }
}
if (write) {
  console.log('Rebuild the SDK and refresh the consumer integrity pins with npm run client:build && npm run consumer:lock');
} else if (stale.size) {
  throw new Error('Inconsistent with root ' + version + ': ' + [...stale].join(', ') + '. Run npm run versions:sync.');
}
console.log('Ferae', version, write ? 'synchronized manifests' : 'release versions checked');
