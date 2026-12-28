// Public releases have an independent history. A full checkout is needed
// to compare both contracts with the first release and the push or PR base.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { assertCompatible, operations } from './api-compatibility.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 ** 2 }).trim();
assert.equal(git('rev-parse', '--is-shallow-repository'), 'false', 'Fetch full public history before checking API compatibility');
const first = git('rev-list', '--first-parent', '--max-parents=0', 'HEAD');
const revisions = new Set([first]);
const base = process.env.FERAE_API_BASE_SHA;
if (base && !/^0{40}$/.test(base)) revisions.add(base);
for (const revision of revisions) {
  assert.match(revision, /^[0-9a-f]{40}$/);
  for (const path of ['docs/openapi.json', 'workbench/openapi.json']) {
    const prior = JSON.parse(git('show', revision + ':' + path));
    assertCompatible(prior, JSON.parse(readFileSync(path, 'utf8')));
    console.log('Compared with', revision, path, operations(prior).size, 'operations');
  }
}
