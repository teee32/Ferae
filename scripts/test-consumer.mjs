#!/usr/bin/env node
// Distribute only public files to a new, out-of-tree app. The browser never
// receives a seeded session. Its QA account is created using WebAuthn.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { packClient } from './pack-client.mjs';
import { sandboxOptions, withSandbox } from './local-sandbox.mjs';

const run = promisify(execFile);
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const root = await mkdtemp(join(tmpdir(), 'ferae-public-client-'));
try {
  if (process.argv[2] === '--sync') {
    assert.equal(process.argv.length, 3);
    const packed = await packClient('sdk/client', root);
    assert.equal(packed.name, '@ferae/client');
    for (const path of ['dist/index.d.ts', 'dist/hash-worker.js', 'dist/browser.js'])
      assert(packed.files.some(file => file.path === path), 'Build sdk/client before refreshing the lock');
    const file = 'examples/acceptance/package-lock.json';
    const lock = await json(file);
    const entry = lock.packages['node_modules/@ferae/client'];
    assert.equal(entry.resolved, 'file:ferae-client.tgz');
    assert.deepEqual(entry.dependencies, (await json('sdk/client/package.json')).dependencies,
      'Client dependencies changed. Regenerate the independent package lock with npm install before syncing');
    entry.integrity = packed.integrity;
    entry.version = packed.version;
    await writeFile(file, JSON.stringify(lock, null, 2) + '\n');
    console.log('Pinned consumer to', entry.version, entry.integrity);
  } else {
    const opts = sandboxOptions();
    const kit = join(root, 'public-kit');
    await run(process.execPath, ['scripts/build-client-kit.mjs', kit]);
    await run('sha256sum', ['--quiet', '--check', 'SHA256SUMS'], { cwd: kit });
    const cli = join(kit, 'cli');
    await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: cli });
    const check = await run('npm', ['test'], { cwd: cli });
    process.stdout.write(check.stdout);
    const sdk = (await json(join(kit, 'manifest.json'))).packages.find(p => p.name === '@ferae/client');
    const cwd = join(kit, 'examples', 'acceptance');
    await copyFile(join(kit, sdk.file), join(cwd, 'ferae-client.tgz'));
    await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], { cwd });
    const browser = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      (existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium');
    assert(existsSync(browser), 'Install the locked Chromium or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
    // On Linux use two independent installations. No source checkout, dev
    // modules, or sibling SDK should be needed by a packaged backend.
    let releaseDirectory;
    if (opts.release && process.platform === 'linux') {
      const archive = join(root, 'runtime.tar.gz');
      await run(process.execPath, ['scripts/pack-runtime.mjs', archive]);
      await run('tar', ['-xzf', archive, '-C', root]);
      releaseDirectory = join(root, 'ferae');
      await run('sha256sum', ['--quiet', '--check', 'SHA256SUMS'], { cwd: releaseDirectory });
      await run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: releaseDirectory });
      const built = await json(join(releaseDirectory, 'dist-server/release.json'));
      console.log('Installed standalone Ferae runtime', built.git_sha, built.build_id);
    }
    await withSandbox({ ...opts, releaseDirectory, example: false, fixture: true }, async ({ api, site, model, initialize, env, stop }) => {
      // Only the bootstrap and fixture file names cross the process boundary.
      try {
        const result = await run(process.execPath, [
          'qa.mjs', api, new URL(site).port, initialize, model + '/v1', join(dirname(initialize), 'fixture_key'), browser,
        ], { cwd, env, signal: stop.signal, timeout: 480_000 });
        process.stdout.write(result.stdout);
      } catch (error) {
        if (error.stdout) process.stdout.write(error.stdout);
        throw new Error('Independent Chromium acceptance failed: ' + (error.code ?? error.name));
      }
    });
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
