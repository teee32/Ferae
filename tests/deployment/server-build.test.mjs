import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceDirty, sourceRevision, sourceIdentity, writeRelease, verifyRelease } from '../../scripts/release.mjs';

test('rebuilding server assets drops obsolete SQL and preserves the exact compatibility scripts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-server-rebuild-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(fileURLToPath(new URL('../../server/', import.meta.url)), join(root, 'server'), 'junction');
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs/openapi.json'), '{}');
  const copy = () => execFileSync(process.execPath,
    [fileURLToPath(new URL('../../scripts/copy-server-assets.mjs', import.meta.url))], { cwd: root });
  copy();
  const compiled = join(root, 'dist-server/migrations');
  await writeFile(join(compiled, '053-stale.sql'), 'SELECT 1;');
  await writeFile(join(compiled, 'compat/stale.sql'), 'SELECT 2;');
  copy();
  const source = join(root, 'server/migrations');
  const sql = async dir => (await readdir(dir, { recursive: true })).filter(file => file.endsWith('.sql')).sort();
  const files = await sql(source);
  assert.ok(files.some(file => file.startsWith('compat')));
  assert.deepEqual(await sql(compiled), files);
  for (const file of files) assert.deepEqual(await readFile(join(compiled, file)), await readFile(join(source, file)));
});

test('a Git checkout supplies its actual revision even when CI built another ref', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-revision-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archived = '1'.repeat(40);
  assert.equal(sourceRevision(root, archived), archived);
  assert.equal(sourceDirty(root), null);
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git(['init', '--quiet']);
  git(['-c', 'user.name=Build test', '-c', 'user.email=build@example.test', 'commit', '--quiet', '--allow-empty', '-m', 'Fixture']);
  assert.equal(sourceRevision(root, archived), git(['rev-parse', 'HEAD']));
  const nested = join(root, 'extracted');
  await mkdir(nested);
  assert.equal(sourceRevision(nested, archived), archived);
  assert.equal(sourceRevision(nested, null), null);
  assert.equal(sourceDirty(root), false);
  assert.equal(sourceDirty(nested), null);
  git(['config', 'status.showUntrackedFiles', 'no']);
  await writeFile(join(root, 'new-file'), 'untracked');
  assert.equal(sourceDirty(root), true);
  assert.equal(sourceDirty(nested), null);
  git(['add', 'new-file']);
  assert.equal(sourceDirty(root), true);
  assert.equal(sourceDirty(nested), null);
});

test('server-only releases pin the source and compiled bytes, including nested migration scripts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['server','docs','scripts','crates','dist-server/migrations/compat']) await mkdir(join(root, name), { recursive: true });
  const write = (name, content) => writeFile(join(root, name), content);
  const spec = '{"info":{"version":"2.0.0"}}';
  for (const name of ['package-lock.json','tsconfig.server.json','Cargo.toml','Cargo.lock','rust-toolchain.toml',
    'scripts/collect-rust-licenses.mjs','scripts/build-rust.mjs','scripts/build-server.mjs','scripts/copy-server-assets.mjs','scripts/release.mjs']) await write(name, '');
  await write('package.json', '{"version":"1.0.0"}');
  await write('docs/openapi.json', spec);
  await write('dist-server/openapi.json', spec);
  await write('dist-server/migrations/001-first.sql', 'SELECT 1;');
  await write('dist-server/migrations/compat/legacy.sql', 'SELECT 1;');
  await write('dist-server/index.js', 'export {};');
  const first = await sourceIdentity(root);
  assert.equal(first.dirty, null);
  const built = await writeRelease(root, first);
  assert.equal(built.product, 'Ferae');
  assert.equal(built.dirty, null);
  assert.equal(built.web, undefined);
  assert.equal(built.api_contract.path, 'openapi.json');
  assert.equal(built.schema_version, '001-first.sql');
  assert.deepEqual(await verifyRelease(root), built);
  assert.deepEqual(await writeRelease(root, first), built);
  await write('dist-server/migrations/compat/legacy.sql', 'SELECT 2;');
  await assert.rejects(verifyRelease(root), /differs/);
  await write('dist-server/migrations/compat/legacy.sql', 'SELECT 1;');
  await write('dist-server/index.js', 'throw 1');
  await assert.rejects(verifyRelease(root), /differs/);
  await write('server/app.ts', 'export {};');
  await assert.rejects(writeRelease(root, first), /changed during compilation/);
  const source = await sourceIdentity(root);
  assert.equal((await writeRelease(root, { ...source, dirty: true })).dirty, true);
  await mkdir(join(root, 'dist-server/native/licenses'), { recursive: true });
  await write('dist-server/native/ferae-processing-worker' + (process.platform === 'win32' ? '.exe' : ''), 'worker');
  await assert.rejects(writeRelease(root, source), /Missing native binary/);
  await write('dist-server/native/ferae-pdf-service' + (process.platform === 'win32' ? '.exe' : ''), 'pdf');
  await write('dist-server/native/licenses/inventory.json', JSON.stringify({
    cargo_lock_sha256: built.processing.cargo_lock_sha256,
  }));
  const native = await writeRelease(root, source);
  assert.equal(native.processing.binaries.length, 2);
  assert.notEqual(native.build_id, built.build_id);
  await write('crates/native.rs', 'fn main() {}');
  await assert.rejects(verifyRelease(root), /differs/);
  await write('docs/openapi.json', '{}');
  await assert.rejects(verifyRelease(root), /Stale API contract/);
});
