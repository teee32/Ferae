import { execFileSync } from 'node:child_process';
import { cp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { sourceIdentity, writeRelease } from './release.mjs';

const root = process.cwd();
const mode = process.argv[2];
if (mode && !['--native', '--prebuilt-native'].includes(mode)) throw new Error('Unknown server build mode');
const before = await sourceIdentity(root);
await rm('dist-server', { recursive: true, force: true });
const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
execFileSync(process.execPath, [compiler, '-p', 'tsconfig.server.json'], { stdio: 'inherit' });
await import('./copy-server-assets.mjs');
// Validate the actual packaged files with the same code used at startup.
const { readMigrationPlan } = await import('../dist-server/migration-plan.js');
await readMigrationPlan();
if (mode === '--native') {
  execFileSync(process.execPath, ['scripts/build-rust.mjs'], {
    stdio: 'inherit', env: { ...process.env, FERAE_RUST_OUTPUT: 'dist-server/native' },
  });
} else if (mode === '--prebuilt-native') {
  // A separate, locked Rust stage supplies the binaries and notices in Docker.
  await cp('native', 'dist-server/native', { recursive: true });
}
const release = await writeRelease(root, before);
if (mode && (release.processing.binaries.length !== 2 || !release.processing.license_inventory_sha256))
  throw new Error('Incomplete native distribution');
console.log(release.product, release.version, release.git_sha ?? 'archive', release.build_id);
