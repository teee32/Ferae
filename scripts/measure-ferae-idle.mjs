#!/usr/bin/env node
// Run each mode in a fresh process. This diagnostic counts pool calls, not latency.
// It has no endpoint or production switch and records neither SQL text nor bindings.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { verifyRelease } from './release.mjs';

const { values } = parseArgs({ options: { candidate: { type: 'string', default: '.' }, mode: { type: 'string' } } });
const { mode } = values;
assert.ok(['off', 'research', 'agent', 'executor', 'all'].includes(mode), 'Use --mode off, research, agent, executor or all');
requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const url = new URL(process.env.DATABASE_URL);
assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) && !url.search && !url.hash &&
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && /^\/[a-zA-Z0-9_]+_test$/.test(url.pathname),
'Require a dedicated local *_test PostgreSQL URL without overrides');
const candidate = resolve(values.candidate);
const release = await verifyRelease(candidate);
assert.match(release.git_sha, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i);
assert.ok(release.dirty === false || release.dirty === null);
const load = name => import(pathToFileURL(join(candidate, 'dist-server', name + '.js')).href);
const schema = 'ferae_idle_' + randomUUID().replaceAll('-', '');
const admin = new pg.Client({ connectionString: url.href, statement_timeout: 30_000 });
const cleanup = new AsyncDisposableStack();
let result;
try {
  const data = await mkdtemp(join(tmpdir(), 'ferae-idle-'));
  cleanup.defer(() => rm(data, { recursive: true, force: true }));
  await admin.connect();
  cleanup.defer(() => admin.end());
  assert.equal((await admin.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'")).rows[0].n, 0);
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  cleanup.defer(() => admin.query('DROP SCHEMA ' + schema + ' CASCADE'));
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');

  // This CLI owns the process. Load application modules after isolating all settings.
  const original = process.env;
  process.env = { PATH: original.PATH, LANG: 'C.UTF-8', TZ: 'UTC', TMPDIR: data, NODE_ENV: 'production',
    PUBLIC_ORIGIN: 'http://127.0.0.1:3000', HOST: '127.0.0.1', PORT: '3000', DATABASE_URL: url.href,
    DATA_DIR: data, MASTER_KEY: randomBytes(32).toString('base64'), RUN_WORKER: String(mode !== 'off'),
    INDEX_ENRICHMENT_ENABLED: 'true', DATABASE_POOL_SIZE: '12', FERAE_BATCH_SLOTS: '1', FERAE_PROCESSING_SLOTS: '1' };
  cleanup.defer(() => { process.env = original; });
  const { db, migrate, closeDb } = await load('db');
  cleanup.defer(closeDb);
  const calls = {};
  let measuring = false;
  db.on('connect', connection => {
    const query = connection.query;
    connection.query = function (...args) {
      if (measuring) {
        const text = typeof args[0] === 'string' ? args[0] : args[0].text;
        const command = /^\s*(SELECT|WITH|UPDATE|INSERT|DELETE|BEGIN|COMMIT|ROLLBACK)\b/i.exec(text)?.[1]?.toUpperCase() ?? 'other';
        calls[command] = (calls[command] ?? 0) + 1;
      }
      return Reflect.apply(query, this, args);
    };
  });
  await migrate();
  const { createApp } = await load('app');
  const { startResearchWorker } = await load('research/worker');
  const executors = (await load('handoff/domains')).projectExecutors();
  const app = await createApp({ logger: false, executors,
    agentWorker: mode === 'all' || mode === 'agent', executorWorker: mode === 'all' || mode === 'executor' });
  cleanup.defer(() => app.close());
  if (mode === 'research' || mode === 'all') cleanup.defer(await startResearchWorker(executors));
  await app.listen({ host: '127.0.0.1', port: 0 });
  await delay(900);
  const begin = performance.now();
  measuring = true;
  await delay(5000);
  measuring = false;
  const ms = Math.round(performance.now() - begin);
  const count = Object.values(calls).reduce((total, n) => total + n, 0);
  assert.ok(count > 0);
  result = { git_sha: release.git_sha, build_id: release.build_id, mode, executors: executors.length, ms, count, calls };
} finally { await cleanup.disposeAsync(); }
assert.deepEqual(await verifyRelease(candidate), release, 'The candidate changed during measurement');
console.log(JSON.stringify(result));
