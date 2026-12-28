import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export async function run(bin, args, cwd) {
  try {
    return (await promisify(execFile)(bin, args, { cwd, timeout: 120_000 })).stdout;
  } catch (error) {
    throw new Error(error.stdout || error.stderr || error.message, { cause: error });
  }
}

/** Exercise the exact bytes sent to users. A sibling dist/ or SDK source must not satisfy imports. */
export async function install(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'ferae-sdk-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const [pkg] = JSON.parse(await run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', cwd]));
  assert.equal(pkg.name, '@ferae/client');
  for (const name of ['LICENSE', 'NOTICE']) assert(pkg.files.some(f => f.path === name));
  for (const file of pkg.files) {
    assert.match(file.path, /^(dist\/.+\.(js|d\.ts|txt)|README\.md|LICENSE|NOTICE|examples\/check\.mjs|package\.json)$/);
    assert.doesNotMatch(file.path, /(^|\/)(server|src|node_modules|tests?|\.env)\//);
  }
  await writeFile(join(cwd, 'package.json'), '{"private":true,"type":"module"}\n');
  await run('npm', ['install', '--ignore-scripts', '--no-fund', '--no-audit', '--prefer-offline', './' + pkg.filename], cwd);
  const root = join(cwd, 'node_modules', '@ferae', 'client');
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  for (const [name, entry] of Object.entries(manifest.exports)) {
    if (name.includes('*')) continue;
    assert.ok(pkg.files.some(f => f.path === entry.types.slice(2)), 'Missing declaration ' + name);
    assert.ok(pkg.files.some(f => f.path === entry.import.slice(2)), 'Missing module ' + name);
  }
  return { cwd, root };
}
