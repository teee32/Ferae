import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('release-tree.mjs', import.meta.url));
function execute(cwd, binary, args, failure = null) {
  const { status, stdout, stderr } = spawnSync(binary, args, {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  if (failure) {
    assert.notEqual(status, 0);
    assert.match(stderr, failure);
  } else assert.equal(status, 0, stderr);
  return stdout.trim();
}
const git = (cwd, ...args) => execute(cwd, 'git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=fixture', ...args]);
const release = (cwd, args, error) => execute(cwd, process.execPath, [script, ...args], error);
const read = (cwd, path) => readFileSync(join(cwd, path), 'utf8');
const save = (cwd, path, text) => writeFileSync(join(cwd, path), text);

function checkout(root, published) {
  const cwd = join(root, published ? 'target' : 'source');
  const repo = 'https://github.com/1GggG1/' + (published ? 'Ferae' : 'development-fixture');
  mkdirSync(join(cwd, 'docs/api'), { recursive: true });
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'remote', 'add', 'origin', repo + '.git');
  save(cwd, 'Cargo.toml', 'repository = "' + repo + '"\nlicense = "' + (published ? 'Apache-2.0' : 'UNLICENSED') + '"\n');
  save(cwd, 'docs/api/baselines.json', published ? 'public contract' : 'different history');
  save(cwd, 'app.ts', published ? 'prior' : 'current');
  if (published) {
    for (const file of ['LICENSE', 'NOTICE', 'removed.ts']) save(cwd, file, file);
  } else {
    mkdirSync(join(cwd, 'archive'));
    save(cwd, 'archive/observations.md', 'not in the distribution');
    mkdirSync(join(cwd, 'new-module'));
    save(cwd, 'new-module/client.ts', 'add');
  }
  git(cwd, 'add', '.');
  release(cwd, ['--write']);
  git(cwd, 'add', 'release');
  git(cwd, 'commit', '-qm', 'independent root');
  return cwd;
}

test('review a release delta, preserve repository-local metadata and require the reviewed base and content', t => {
  const root = mkdtempSync(join(tmpdir(), 'ferae-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const from = checkout(root, false), to = checkout(root, true);
  const plan = release(from, ['--plan', to]);
  assert.match(plan, /D removed\.ts/);
  assert.match(plan, /A new-module\/client\.ts/);
  assert.doesNotMatch(plan, /archive|baselines|NOTICE|LICENSE/);
  const [, revision, digest] = /Public base ([0-9a-f]+) release SHA-256 ([0-9a-f]+)/u.exec(plan);
  const apply = ['--apply', to, revision, digest];
  release(from, ['--apply', to, revision, 'bad'], /Stale release plan/);
  release(from, ['--apply', to, 'bad', digest], /Stale release plan/);
  assert.equal(read(to, 'app.ts'), 'prior');
  save(to, 'pending', 'untracked');
  release(from, apply, /clean checkout/);
  rmSync(join(to, 'pending'));
  release(from, apply);
  git(to, 'add', '-A');
  release(from, ['--compare', to]);
  assert.equal(read(to, 'app.ts'), 'current');
  assert.equal(read(to, 'docs/api/baselines.json'), 'public contract');
  for (const file of ['LICENSE', 'NOTICE']) assert.equal(read(to, file), file);
  assert.doesNotMatch(git(to, 'ls-files'), /archive|removed\.ts/);
  git(to, 'commit', '-qm', 'release');
  assert.match(release(from, ['--plan', to]), /changes 0$/u);
  save(to, 'app.ts', 'independent change');
  release(from, ['--compare', to], /Release trees differ/);
});

test('unlisted files, local state, links and private archives cannot silently enter a release', t => {
  const root = mkdtempSync(join(tmpdir(), 'ferae-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const to = checkout(root, true);
  save(to, 'unlisted.ts', 'new');
  git(to, 'add', 'unlisted.ts');
  release(to, ['--check'], /Release list differs/);
  for (const file of ['.env', 'test.pem', 'deployment.env', 'archive/private.md']) {
    if (file.startsWith('archive/')) mkdirSync(join(to, 'archive'));
    save(to, file, 'fixture');
    git(to, 'add', file);
    release(to, ['--write'], /Local state|Non-release path/);
    git(to, 'rm', '-qf', file);
  }
  symlinkSync('app.ts', join(to, 'linked.ts'));
  git(to, 'add', 'linked.ts');
  release(to, ['--write'], /non-regular/);
});

test('sync refuses ignored files and symlink parents even when Git reports a clean destination', t => {
  const root = mkdtempSync(join(tmpdir(), 'ferae-destination-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const from = checkout(root, false), to = checkout(root, true);
  save(to, '.git/info/exclude', 'new-module\n');
  const module = join(to, 'new-module');
  symlinkSync(from, module, 'dir');
  release(from, ['--plan', to], /Unsafe parent/);
  rmSync(module);
  mkdirSync(module);
  save(to, 'new-module/client.ts', 'local data');
  release(from, ['--plan', to], /Destination already exists/);
  assert.equal(read(to, 'new-module/client.ts'), 'local data');
});

test('maintained documents and code reject development-only references while allowing wire formats', t => {
  const root = mkdtempSync(join(tmpdir(), 'ferae-identity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const to = checkout(root, true);
  save(to, 'README.md', 'Use /api/v1 and the schema version from your client.');
  git(to, 'add', 'README.md');
  release(to, ['--write']);
  git(to, 'add', 'release');
  release(to, ['--check']);
  for (const reference of ['/' + 'Users/person/project', 'git show ' + '01234567', 'tests/' + 'v2/']) {
    save(to, 'README.md', reference);
    release(to, ['--check'], /Checkout-specific/);
  }
  save(to, 'README.md', 'https://github.com/1GggG1/' + 'Vibe' + '-Reading');
  release(to, ['--check'], /Retired project/);
  save(to, 'README.md', 'Ferae');
  save(to, 'app.ts', 'process.env.' + 'VIBE_' + 'INTEGRATION_TESTS');
  release(to, ['--check'], /Retired project/);
});
