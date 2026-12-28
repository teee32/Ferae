// npm embeds checkout permissions in tgz files. Normalize a private staging
// copy, never the working tree. npm still selects the public files and creates
// the actual tarball, including the integrity value pinned by npm ci.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
async function pack(cwd, ...args) {
  const { stdout } = await execute('npm', ['pack', '--ignore-scripts', '--json', ...args], { cwd });
  const packages = JSON.parse(stdout);
  assert.equal(packages.length, 1);
  return packages[0];
}

export async function packClient(source, target) {
  const root = await realpath(source);
  const pkg = await pack(root, '--dry-run');
  const { bin } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const commands = new Set(typeof bin === 'string' ? [bin] : Object.values(bin ?? {}));
  const staging = await mkdtemp(join(tmpdir(), 'ferae-package-'));
  try {
    for (const { path } of pkg.files) {
      assert(!/(^|\/)(?:\.{1,2}|server|node_modules|tests?|work|\.env[^/]*|\.git)(\/|$)|\.(?:key|pem|log)$|^\/|\\/.test(path), path);
      const from = join(root, path);
      assert((await lstat(from)).isFile() && (await realpath(from)) === from, 'Expected a regular file ' + path);
      const to = join(staging, path);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to, constants.COPYFILE_EXCL);
      await chmod(to, commands.has(path) || path.endsWith('.sh') ? 0o755 : 0o644);
    }
    const packed = await pack(staging, '--pack-destination', resolve(target));
    assert.equal(packed.name, pkg.name);
    assert.equal(packed.version, pkg.version);
    assert.deepEqual(packed.files.map(f => f.path).sort(), pkg.files.map(f => f.path).sort());
    return packed;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
