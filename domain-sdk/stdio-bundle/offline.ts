import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, realpath, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { zipSync } from 'fflate';
import { prepare } from '../../server/platform/execution/prepare.js';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { digest } from '../../server/research/text.js';
import { BundleError, manifest, requireCheck } from './review.js';

export { requireCheck };
export const MiB = 1024 * 1024;
export async function readLocal(path: string, max: number) {
  requireCheck(await realpath(path) === resolve(path), 'Expected a local path without links');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (process.platform === 'linux') {
      requireCheck(await realpath('/proc/self/fd/' + file.fd) === resolve(path), 'Local file changed while opening');
    }
    const stat = await file.stat();
    requireCheck(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= max, 'Invalid local archive or lock size');
    const data = Buffer.alloc(stat.size);
    requireCheck((await file.read(data)).bytesRead === data.length && (await file.stat()).size === data.length, 'File changed');
    return data;
  } finally { await file.close(); }
}

export async function readLock(path: string) {
  return manifest(new Map([['lock.json', await readLocal(path, MiB)]]), 'lock.json');
}

export async function verifiedArchive(files: Map<string, Buffer>, runtime: 'python' | 'node', stdio: boolean) {
  requireCheck(files.size <= 2000 && [...files.values()].reduce((n, file) => n + file.length, 0) <= 64 * MiB,
    'Plugin package exceeds limits');
  // Same ordering, ZIP metadata and declaration bytes as the audited Memory sample.
  const zip = Buffer.from(zipSync(Object.fromEntries(files), { level: 0, mtime: new Date(2026, 0, 1, 8) }));
  requireCheck(zip.length <= 64 * MiB, 'ZIP exceeds upload limit');
  const verified = await unpackPlugin(zip, 'bundle.zip');
  const { model } = normalizeImport(verified);
  const program = model.execution?.tools[0];
  requireCheck(program?.runtime === runtime && program.stdio === stdio && model.execution?.tools.length === 1 && !model.skills.length && !model.tool_servers.length,
    'Unexpected plugin components');
  // Prepare only the in-memory read-only dependency tree. No executor, registry or installation.
  await prepare(verified, new Map(), program, async () => {});
  const index = [...verified.keys()].sort().map(path => ({
    path, size: verified.get(path)!.length, sha256: digest(verified.get(path)!),
  }));
  return {
    zip, entry_sha256: digest(verified.get(program.entry)!),
    archive_sha256: digest(zip), package_sha256: digest(JSON.stringify(index)), bytes: zip.length, files: verified.size,
  };
}

type Build = (lock: string, cache: string) => Promise<{ zip: Buffer; review: object }>;

export function runBundleCli(script: string, build: Build) {
  const usage = 'npm run --silent ' + script + ' -- LOCK.json CACHE_DIR --out PLUGIN-VERSION.zip';
  // Do not surface file paths, exception details, environment or package contents.
  process.stdout.on('error', () => { process.exitCode = 1; });
  process.stderr.on('error', () => { process.exitCode = 1; });

  async function main() {
    const [path, cache, flag, out, ...extra] = process.argv.slice(2);
    if (path === '--help') return console.log(usage);
    requireCheck(path && cache && flag === '--out' && out?.endsWith('.zip') && !extra.length, usage);
    const folder = dirname(resolve(out));
    requireCheck(await realpath(folder) === folder, 'Output directory must not contain links');
    const { zip, review } = await build(path, cache);
    const temp = join(folder, '.stdio-' + randomUUID());
    const file = await open(temp, 'wx', 0o600);
    try {
      try { await file.writeFile(zip); await file.sync(); } finally { await file.close(); }
      await link(temp, resolve(out));
    } finally { await unlink(temp); }
    await new Promise<void>((done, fail) => {
      process.stdout.write(JSON.stringify(review) + '\n', error => error ? fail(error) : done());
    });
  }

  main().catch(error => {
    console.error(error instanceof BundleError ? error.message : 'Bundle failed. Check local files, archive format and output availability.');
    process.exitCode = 1;
  });
}
