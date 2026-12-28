// Requires the original commit objects, never the old branch names.
// A shallow checkout can still build and run the service independently.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assertCompatible, operations } from './api-compatibility.mjs';
import baselines from '../docs/api/baselines.json' with { type: 'json' };

const files = { api: 'docs/openapi.json', workbench: 'workbench/openapi.json' };
const current = Object.fromEntries(Object.entries(files).map(([key, path]) =>
  [key, JSON.parse(readFileSync(path, 'utf8'))]));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 ** 2 });
const matches = new Set();
let count = 0;
for (const { commit, name, ...specs } of baselines) {
  assert.match(commit, /^[0-9a-f]{40}$/u);
  assert.ok(!matches.has(name), 'Repeated baseline ' + name);
  matches.add(name);
  git('merge-base', '--is-ancestor', commit, 'HEAD');
  for (const [host, path] of Object.entries(files)) {
    const published = git('ls-tree', '--name-only', commit, '--', path).trim();
    const prior = specs[host];
    assert.equal(Boolean(published), Boolean(prior), name + ' ' + path);
    if (!prior) continue;
    const old = JSON.parse(git('show', commit + ':' + path));
    const fingerprint = createHash('sha256').update(JSON.stringify(old)).digest('hex');
    assert.equal(fingerprint, prior.sha256, name + ' contract checksum');
    assert.equal(Object.keys(old.paths).length, prior.paths);
    assert.equal(operations(old).size, prior.operations);
    assertCompatible(old, current[host]);
    count++;
    console.log(name, commit, host, prior.operations + ' operations preserved');
  }
}
assert.ok(count && baselines.filter(row => row.previousClient).length === 1);
// In CI compare against the PR base or the previous push too. A baseline
// captured at launch does not protect endpoints added to a future release.
const base = process.env.FERAE_API_BASE_SHA;
if (base && !/^0{40}$/.test(base)) {
  assert.match(base, /^[0-9a-f]{40}$/);
  git('cat-file', '-e', base + '^{commit}');
  for (const [host, path] of Object.entries(files)) {
    if (!git('ls-tree', '--name-only', base, '--', path).trim()) continue;
    const prior = JSON.parse(git('show', base + ':' + path));
    assertCompatible(prior, current[host]);
    console.log('Compared with', base, host, operations(prior).size, 'operations');
  }
}
console.log('Verified ' + count + ' historical contracts at ' + matches.size + ' source revisions');
