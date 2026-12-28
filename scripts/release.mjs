// A checkout owns its revision only at its root. Archives can be nested
// inside another repository, and their cleanliness is always unknown.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (root, args) => execFileSync('git', args, {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
});
export function sourceRevision(root, archive = process.env.FERAE_REVISION || process.env.VIBE_REVISION || process.env.GITHUB_SHA || null) {
  try {
    const [prefix, head] = git(root, ['rev-parse', '--show-prefix', 'HEAD']).split(/\r?\n/);
    if (!prefix && head) return head;
  } catch { /* No checkout. */ }
  if (archive !== null && !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(archive)) {
    throw new Error('FERAE_REVISION must be a full commit ID');
  }
  return archive;
}

export function sourceDirty(root) {
  if (!sourceRevision(root, null)) return null;
  try { return Boolean(git(root, ['status', '--porcelain=v1', '--untracked-files=normal'])); }
  catch { return null; }
}

async function walk(root, base, visit) {
  for (const name of (await readdir(join(root, base))).sort()) {
    if (base.startsWith('server') && name === 'node_modules') continue;
    const path = base + '/' + name;
    if (path === 'dist-server/release.json') continue;
    const entry = await lstat(join(root, path));
    if (entry.isDirectory()) await walk(root, path, visit);
    else if (entry.isFile()) await visit(path, await readFile(join(root, path)));
    else throw new Error('Unexpected entry in server release: ' + path);
  }
}

function collector() {
  const hash = createHash('sha256');
  return {
    record(path, bytes) {
      const sha = digest(bytes);
      hash.update(path + '\0' + sha + '\n');
      return sha;
    },
    finish: () => hash.digest('hex'),
  };
}

export async function sourceIdentity(root) {
  const hash = collector();
  const git_sha = sourceRevision(root);
  const dirty = sourceDirty(root);
  for (const path of ['package.json', 'package-lock.json', 'tsconfig.server.json', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml',
    'docs/openapi.json', 'scripts/collect-rust-licenses.mjs', 'scripts/build-rust.mjs', 'scripts/build-server.mjs', 'scripts/copy-server-assets.mjs', 'scripts/release.mjs']) {
    hash.record(path, await readFile(join(root, path)));
  }
  await walk(root, 'server', hash.record);
  await walk(root, 'crates', hash.record);
  return { git_sha, dirty, source_sha256: hash.finish() };
}

export async function buildIdentity(root) {
  const build = collector();
  const sql = collector();
  const load = path => readFile(join(root, path));
  await walk(root, 'dist-server', (path, bytes) => {
    build.record(path, bytes);
    if (path.startsWith('dist-server/migrations/')) sql.record(path, bytes);
  });
  const pkg = await load('package.json');
  build.record('package.json', pkg);
  const dependencies = build.record('package-lock.json', await load('package-lock.json'));
  const processing = { protocol_version: 1, binaries: [] };
  for (const name of ['ferae-processing-worker','ferae-pdf-service']) {
    const path = 'dist-server/native/' + name + (process.platform === 'win32' ? '.exe' : '');
    const bytes = await load(path).catch(optional);
    if (bytes) processing.binaries.push({ name, size: bytes.length, sha256: digest(bytes) });
  }
  const inventoryPath = 'dist-server/native/licenses/inventory.json';
  const inventory = await load(inventoryPath).catch(optional);
  if (inventory) processing.license_inventory_sha256 = digest(inventory);
  processing.cargo_lock_sha256 = build.record('Cargo.lock', await load('Cargo.lock'));
  if (inventory || processing.binaries.length) {
    if (!inventory || processing.binaries.length !== 2 ||
        JSON.parse(inventory).cargo_lock_sha256 !== processing.cargo_lock_sha256)
      throw new Error('Missing native binary or incompatible Rust notices');
  }
  const toolchain = await load('rust-toolchain.toml');
  build.record('rust-toolchain.toml', toolchain);
  processing.toolchain = toolchain.toString('utf8').trim();
  const contract = await load('dist-server/openapi.json');
  if (!contract.equals(await load('docs/openapi.json'))) throw new Error('Stale API contract in release');
  const version = JSON.parse(contract).info?.version;
  if (typeof version !== 'string' || !version) throw new Error('OpenAPI info.version is required');
  const migrations = (await readdir(join(root, 'dist-server/migrations'))).filter(name => name.endsWith('.sql')).sort();
  if (!migrations.length) throw new Error('No migrations in release');
  return {
    product: 'Ferae', version: JSON.parse(pkg).version, api_versions: ['v1'],
    build_id: build.finish(), package_lock_sha256: dependencies,
    schema_version: migrations.at(-1), migrations: { count: migrations.length, sha256: sql.finish() },
    api_contract: { path: 'openapi.json', version, sha256: digest(contract) },
    processing,
  };
}

function optional(error) {
  if (error.code === 'ENOENT') return null;
  throw error;
}

export async function writeRelease(root, before) {
  const assets = await buildIdentity(root);
  const current = await sourceIdentity(root);
  if (before.git_sha !== current.git_sha || before.source_sha256 !== current.source_sha256) {
    throw new Error('Server inputs changed during compilation. Rebuild the current checkout.');
  }
  const observations = [before.dirty, current.dirty];
  const dirty = observations.includes(true) ? true : observations.every(value => value === false) ? false : null;
  const release = { ...assets, ...current, dirty };
  await writeFile(join(root, 'dist-server/release.json'), JSON.stringify(release, null, 2) + '\n');
  return release;
}

export async function verifyRelease(root) {
  const recorded = JSON.parse(await readFile(join(root, 'dist-server/release.json'), 'utf8'));
  const expected = { ...await buildIdentity(root), ...await sourceIdentity(root) };
  if (!isDeepStrictEqual(recorded, expected)) throw new Error('Server build differs from the checkout or its manifest. Run npm run build.');
  return recorded;
}
