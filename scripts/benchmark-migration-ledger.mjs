// Repeated startup ledger check on an already migrated, disposable schema.
// Both paths use one warm pool, the same directory, lock and transaction.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/v2/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.FERAE_INTEGRATION_TESTS ?? process.env.VIBE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const url = new URL(process.env.DATABASE_URL);
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname));
await using cleanup = new AsyncDisposableStack();
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
cleanup.defer(() => admin.end());
const schema = 'ledger_' + randomUUID().replaceAll('-', '');
for (const ext of ['vector', 'pg_trgm']) await admin.query('CREATE EXTENSION IF NOT EXISTS ' + ext + ' WITH SCHEMA public');
await admin.query('CREATE SCHEMA ' + schema);
cleanup.defer(() => admin.query('DROP SCHEMA ' + schema + ' CASCADE'));
const directory = await mkdtemp(join(tmpdir(), 'ferae-ledger-'));
cleanup.defer(() => rm(directory, { recursive: true, force: true }));
url.searchParams.set('options', '-csearch_path=' + schema + ',public');
Object.assign(process.env, { DATABASE_URL: url.href, DATA_DIR: directory, RUN_WORKER: 'false', DATABASE_POOL_SIZE: '1' });
const { db, migrate, transaction, closeDb } = await import('../server/db.ts');
cleanup.defer(closeDb);
assert.equal((await db.query('SELECT current_schema() AS s')).rows[0].s, schema);
await migrate();
const ledger = async () => (await db.query('SELECT name,applied_at::text FROM schema_migrations ORDER BY name')).rows;
const before = await ledger();

// This is the previous no-op path. A missing file invalidates the benchmark.
const perFile = () => transaction(async client => {
  await client.query('SELECT pg_advisory_xact_lock(7631001)');
  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const files = await readdir(new URL('../server/migrations/', import.meta.url));
  for (const name of files.filter(file => file.endsWith('.sql')).sort()) {
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name])).rowCount)
      throw new Error('Missing ledger entry for ' + name);
  }
});
const paths = [perFile, migrate], measurements = [[], []];
const warmup = 2, samples = 40;
for (let round = 0; round < warmup + samples; round++) {
  for (const i of round % 2 ? [1, 0] : [0, 1]) {
    const cpu = process.cpuUsage();
    const start = performance.now();
    await paths[i]();
    const ms = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    if (round >= warmup) measurements[i].push({ ms, cpu: user + system, rss: process.memoryUsage.rss() });
  }
}
assert.deepEqual(await ledger(), before);
function stats(rows) {
  const ms = rows.map(r => r.ms).sort((a, b) => a - b);
  return {
    median_ms: (ms[19] + ms[20]) / 2, p95_ms: ms[37],
    node_cpu_us: rows.reduce((total, r) => total + r.cpu, 0),
    node_max_sampled_rss_bytes: Math.max(...rows.map(r => r.rss)),
  };
}
console.log(JSON.stringify({
  node: process.version, postgres: (await db.query('SHOW server_version')).rows[0].server_version,
  migrations: before.length, warmup, samples, per_file: stats(measurements[0]), single_read: stats(measurements[1]),
}));
