#!/usr/bin/env node
// Package only a verified Linux build. Users install the deployment's own
// native npm dependencies from the same lock on the target host.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildIdentity, verifyRelease } from './release.mjs';

if (process.platform !== 'linux' || process.argv.length !== 3 || !process.argv[2].endsWith('.tar.gz'))
  throw Error('Usage on Linux: node scripts/pack-runtime.mjs NEW_FILE.tar.gz');
const target = resolve(process.argv[2]);
const release = await verifyRelease(process.cwd());
if (release.processing.binaries.length !== 2 || !release.processing.license_inventory_sha256)
  throw Error('Run npm run build to include the native workers and licenses');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const temp = await mkdtemp(join(dirname(target), '.ferae-package-'));
try {
  const root = join(temp, 'ferae');
  await mkdir(join(root, 'docs'), { recursive: true });
  for (const file of ['package.json', 'package-lock.json', 'Cargo.lock', 'rust-toolchain.toml', 'docs/openapi.json'])
    await copyFile(file, join(root, file));
  if (/^license = "Apache-2.0"$/mu.test(await readFile('Cargo.toml', 'utf8'))) {
    for (const name of ['LICENSE', 'NOTICE']) await copyFile(name, join(root, name));
  }
  await copyFile('deploy/runtime.md', join(root, 'README.md'));
  await cp('dist-server', join(root, 'dist-server'), { recursive: true });
  const sums = [];
  for (const path of (await readdir(root, { recursive: true })).sort()) {
    const file = join(root, path);
    const entry = await lstat(file);
    if (entry.isDirectory()) continue;
    if (!entry.isFile() || /[\\\r\n]/.test(path)) throw Error('Unexpected runtime entry: ' + path);
    sums.push(hash(await readFile(file)) + '  ' + path);
  }
  for (const { name } of release.processing.binaries)
    await access(join(root, 'dist-server/native', name), constants.X_OK);
  const manifest = JSON.parse(await readFile(join(root, 'dist-server/release.json'), 'utf8'));
  if (!isDeepStrictEqual(manifest, release) ||
      !isDeepStrictEqual({ ...manifest, ...await buildIdentity(root) }, release))
    throw Error('Staged files differ from the verified release');
  await writeFile(join(root, 'SHA256SUMS'), sums.join('\n') + '\n', { flag: 'wx' });

  // Normalize metadata and publish exclusively, without replacing a prior
  // release or exposing a partial archive after a failed build.
  const archive = join(temp, 'runtime.tar.gz');
  execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
    '--mode=u=rwX,go=rX', '-czf', archive, '-C', temp, 'ferae'], {
    env: { PATH: process.env.PATH, LC_ALL: 'C' },
  });
  await link(archive, target);
  console.log('Ferae', release.version, release.git_sha, release.build_id);
  console.log(hash(await readFile(archive)) + '  ' + target);
} finally {
  await rm(temp, { recursive: true, force: true });
}
