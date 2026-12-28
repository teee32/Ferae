#!/usr/bin/env node
// A disposable development instance, also exercised by the release acceptance.
// Only loopback ports and a fresh Compose project are permitted. Never inherit
// a production URL, credentials, server paths or Compose overrides.
import assert from 'node:assert/strict';
import { packClient } from './pack-client.mjs';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv, promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const defaults = { api: 4333, example: 4334, model: 4335, pg: 55449 };

export async function withSandbox({ example = false, fixture: withFixture = false, release = false, releaseDirectory, ports = defaults }, task) {
  assert(!releaseDirectory || release, 'Packaged services use compiled entry points');
  const numbers = Object.keys(defaults).map(key => ports[key]);
  if (new Set(numbers).size !== 4 || numbers.some(n => !Number.isInteger(n) || n < 1024 || n > 65535))
    throw new Error('Choose four distinct loopback ports in 1024..65535');
  const api = 'http://localhost:' + ports.api;
  const site = 'http://localhost:' + ports.example;
  const model = 'http://127.0.0.1:' + ports.model;
  const testKey = randomBytes(24).toString('base64url');
  const label = 'ferae-sandbox-' + randomUUID().slice(0, 8);
  const sandbox = await mkdtemp(join(tmpdir(), label + '-'));
  const stateDir = join(sandbox, 'state');
  const envFile = join(stateDir, '.env');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test' };
  const dbEnv = {
    ...env, FERAE_TEST_PROJECT: label, FERAE_TEST_STATE_DIR: stateDir,
    FERAE_TEST_DB_PORT: String(ports.pg), FERAE_TEST_APP_PORT: String(ports.api),
  };
  const stop = new AbortController();
  const children = [];
  let fixture, createdDatabase;

  function launch(args, cwd, configuration) {
    const child = spawn(process.execPath, args, {
      cwd, env: { ...env, ...configuration }, stdio: 'ignore',
    });
    children.push(child);
    return child;
  }
  async function shutdown(child) {
    if (child.exitCode !== null || child.signalCode) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  async function waitReady(child, address) {
    for (let i = 0; i < 240; i++) {
      stop.signal.throwIfAborted();
      if (child.exitCode !== null || child.signalCode) throw new Error(
        'Test service exited before ' + address + '. Check Node.js 24, npm ci, the selected build and ports.',
      );
      const response = await fetch(address, { redirect: 'error', signal: AbortSignal.timeout(2500) }).catch(() => undefined);
      if (response?.ok) return response.json();
      await delay(250);
    }
    throw new Error('Readiness timeout ' + address);
  }
  async function install() {
    await writeFile(join(sandbox, 'package.json'), '{"private":true,"type":"module"}');
    const packed = [];
    for (const [folder, name, file] of [
      ['sdk/client', '@ferae/client', 'dist/browser.js'],
      ['examples/browser', '@ferae/browser-examples', 'public/app.js'],
    ]) {
      const pkg = await packClient(join(root, folder), sandbox);
      assert.equal(pkg.name, name);
      console.log('Packed', pkg.name, pkg.version, pkg.size, 'bytes');
      assert(pkg.files.some(f => f.path === file), 'Missing file ' + file + '. Build the client SDK first.');
      assert(!pkg.files.some(f => f.path.startsWith('server/') || f.path.startsWith('tests/')));
      packed.push('./' + pkg.filename);
    }
    await run('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', ...packed], {
      cwd: sandbox,
    });
    const folder = join(sandbox, 'node_modules', '@ferae', 'browser-examples');
    for (const file of ['public/app.js', 'public/flows.js', 'public/http.js', 'public/index.html', 'serve.mjs', 'probe.mjs']) {
      const contents = await readFile(join(folder, file), 'utf8');
      assert(!contents.includes(testKey) && !contents.includes('model-fixture.mjs'));
    }
    return folder;
  }
  async function database(down = false) {
    await run(process.execPath, ['scripts/test-database.mjs', ...(down ? ['--down'] : [])], { cwd: root, env: dbEnv });
  }
  async function startServices(folder) {
    const reserved = [ports.pg, ports.api, ...(example ? [ports.example] : []), ...(withFixture ? [ports.model] : [])];
    for (const port of reserved) {
      const server = createServer();
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    createdDatabase = true;
    await database();
    if (withFixture) {
      const { createModelFixture } = await import('../tests/support/model-fixture.mjs');
      fixture = createModelFixture({ key: testKey });
      fixture.listen(ports.model, '127.0.0.1');
      await once(fixture, 'listening');
    }
    const entry = release ? ['dist-server/index.js'] : ['--import', 'tsx', 'server/index.ts'];
    const backend = launch(['--env-file=' + envFile, ...entry], releaseDirectory ?? root, {
      ...(releaseDirectory && { NODE_ENV: 'production' }),
      FERAE_CLIENT_ORIGINS: site, FERAE_DEFAULT_CLIENT_ORIGIN: site,
      ...(withFixture && { MODEL_ALLOWED_ORIGINS: model }),
    });
    assert.equal((await waitReady(backend, api + '/api/v1/system/status')).registration, 'bootstrap');
    if (example) {
      const client = launch(['serve.mjs'], folder, { FERAE_ORIGIN: api, FERAE_EXAMPLE_ORIGIN: site });
      assert.equal((await waitReady(client, site + '/config.json')).api, api);
    }
  }

  function interrupt() { stop.abort(); }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, interrupt);
  try {
    const folder = example ? await install() : undefined;
    stop.signal.throwIfAborted();
    await startServices(folder);
    stop.signal.throwIfAborted();
    const { BOOTSTRAP_TOKEN: bootstrap } = parseEnv(await readFile(envFile, 'utf8'));
    assert.ok(bootstrap);
    const initialize = join(sandbox, 'bootstrap_token');
    await writeFile(initialize, bootstrap, { mode: 0o600, flag: 'wx' });
    if (withFixture) await writeFile(join(sandbox, 'fixture_key'), testKey, { mode: 0o600, flag: 'wx' });
    const untilStopped = async () => {
      if (stop.signal.aborted) return;
      await Promise.race([once(stop.signal, 'abort'), ...children.map(async child => {
        if (child.exitCode === null && !child.signalCode) await once(child, 'exit');
        if (!stop.signal.aborted) {
          // The terminal can signal the whole process group before our handler runs.
          await delay(50);
          if (!stop.signal.aborted) throw new Error('Local service exited unexpectedly');
        }
      })]);
    };
    await task({ folder, api, site, stop, model: withFixture ? model : null,
      testKey: withFixture ? testKey : null, initialize, env, untilStopped });
  } catch (error) {
    if (error !== stop.signal.reason || !stop.signal.aborted) throw error;
  } finally {
    try {
      await Promise.all(children.map(shutdown));
      if (fixture?.listening) {
        const closing = once(fixture, 'close');
        fixture.close();
        fixture.closeAllConnections();
        await closing;
      }
    } finally {
      try {
        try {
          if (createdDatabase) await database(true);
        } finally {
          await rm(sandbox, { recursive: true, force: true });
        }
        console.log('Cleaned disposable resources for', label);
      } finally {
        for (const signal of signals) process.off(signal, interrupt);
      }
    }
  }
}

export function sandboxOptions(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    example: { type: 'boolean' }, fixture: { type: 'boolean' }, release: { type: 'boolean' },
    'api-port': { type: 'string' }, 'client-port': { type: 'string' },
    'db-port': { type: 'string' }, 'model-port': { type: 'string' },
  } });
  const ports = {
    api: Number(values['api-port'] ?? defaults.api), example: Number(values['client-port'] ?? defaults.example),
    pg: Number(values['db-port'] ?? defaults.pg), model: Number(values['model-port'] ?? defaults.model),
  };
  return { ...values, ports };
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  const values = sandboxOptions();
  await withSandbox(values, async ({ api, site, model, initialize, untilStopped }) => {
    console.log('Ferae disposable API', api);
    console.log(values.example ? 'Example page' : 'Allowed client origin', site);
    console.log('First owner registration file', initialize);
    if (model) {
      console.log('Protocol fixture only, no inference', model + '/v1', 'fixture-chat', 'fixture-embedding');
      console.log('Local fixture key file', join(initialize, '..', 'fixture_key'));
    }
    console.log('Press Ctrl+C to stop and discard this test instance.');
    await untilStopped();
  });
}
