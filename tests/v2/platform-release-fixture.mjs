// Launch the compiled service from a verified checkout, with a private
// PostgreSQL schema, temporary files and explicit process environment.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

const load = (root, name) => import(pathToFileURL(join(root, name)).href);

export async function inspect(root, expected) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  assert.equal(git('status', '--porcelain'), '');
  const release = JSON.parse(await readFile(join(root, 'dist-server/release.json'), 'utf8'));
  const { git_sha, dirty, build_id, schema_version } = release;
  assert.equal(git('rev-parse', 'HEAD'), git_sha);
  if (expected) assert.equal(git_sha, expected);
  assert.equal(dirty, false);
  assert.match(build_id, /^[a-f0-9]{64}$/);
  if (expected) {
    // Only the archived V1 distribution shipped a product UI.
    const { verifyWebRelease } = await load(root, 'scripts/web-build.mjs');
    await verifyWebRelease(root);
  } else {
    const { verifyRelease } = await load(root, 'scripts/release.mjs');
    assert.deepEqual(await verifyRelease(root), release);
    assert.equal(release.product, 'Ferae');
    assert.equal(release.web, undefined);
    assert.ok(release.api_versions.includes('v1'));
    assert.equal(release.api_contract.path, 'openapi.json');
  }
  return { git_sha, dirty, build_id, schema_version };
}

export function disposableUrl() {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.VIBE_INTEGRATION_TESTS, '1');
  requireDisposableDatabase();
  const database = new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1', '[::1]', 'localhost'].includes(database.hostname) && !database.search && !database.hash);
  assert(['postgres:', 'postgresql:'].includes(database.protocol));
  return database;
}

export async function isolate(cleanup) {
  const database = disposableUrl();
  const data = await mkdtemp(join(tmpdir(), 'platform-upgrade-'));
  cleanup.defer(() => rm(data, { recursive: true, force: true }));
  const db = new pg.Client({ connectionString: database.href });
  await db.connect();
  cleanup.defer(() => db.end());
  const schema = 'release_' + randomUUID().replaceAll('-', '');
  await db.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await db.query('CREATE SCHEMA ' + schema);
  cleanup.defer(() => db.query('DROP SCHEMA ' + schema + ' CASCADE'));
  await db.query('SET search_path=' + schema + ',public');
  await db.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  database.searchParams.set('options', '-csearch_path=' + schema + ',public');
  return { database, data, db };
}

export async function start(root, env, cleanup) {
  const proc = spawn(process.execPath, ['dist-server/index.js'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stopped = once(proc, 'close');
  let clean = false;
  const stop = async () => {
    if (clean) return;
    proc.kill('SIGTERM');
    const watchdog = setTimeout(() => proc.kill('SIGKILL'), 15_000);
    try {
      assert.deepEqual(await stopped, [0, null]);
      clean = true;
    } finally { clearTimeout(watchdog); }
  };
  cleanup.defer(stop);
  proc.stderr.resume();
  const lines = createInterface({ input: proc.stdout });
  const ready = new Promise((accept, reject) => {
    const timer = setTimeout(() => reject(new Error('Server did not listen')), 30_000);
    lines.on('line', line => {
      const match = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/u.exec(line);
      if (match) {
        clearTimeout(timer);
        accept(match[1]);
      }
    });
    lines.once('close', () => {
      clearTimeout(timer);
      reject(new Error('Server exited before listen()'));
    });
  });
  const origin = await ready;
  assert.equal((await fetch(origin + '/health')).status, 200);
  const release = JSON.parse(await readFile(join(root, 'dist-server/release.json'), 'utf8'));
  const home = await fetch(origin + '/');
  assert.equal(home.status, release.web ? 200 : 404);
  if (!release.web) assert.equal((await home.json()).error.code, 'NOT_FOUND');
  const { connectReading } = await load(root, 'domain-sdk/reading.ts');
  const api = origin + '/api/v1';
  return {
    origin, stop,
    sdk: (project_id, headers) => connectReading({ api, project_id, headers }),
    as: headers => async (path, method = 'GET', value, status = 200) => {
      const form = value instanceof FormData;
      const res = await fetch(api + '/' + path, {
        method, redirect: 'error',
        headers: form || value === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: form ? value : JSON.stringify(value),
      });
      const data = await res.json();
      assert.equal(res.status, status, method + ' ' + path + ' ' + (data?.error?.code ?? res.status));
      return data;
    },
  };
}
