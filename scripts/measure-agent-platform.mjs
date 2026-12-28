// After npm run build, use a disposable PostgreSQL database on loopback.
// node --env-file=work/v2-tests/.env --import tsx scripts/measure-agent-platform.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { connectReading } from '../domain-sdk/reading.ts';
import { requireDisposableDatabase } from '../tests/v2/disposable-database.mjs';
// Allow --startup-only from a clean checkout of the preceding release.
// Both the verifier and the database migrator must belong to that release.
const fromCheckout = name => import(pathToFileURL(join(process.cwd(), name)).href);
// Only time the disabled path in the diagnostic pass. Do not mix
// instrumented samples with the on/off comparison.
const startupPhases = process.argv.includes('--startup-phases');
const startupDiscovery = process.argv.includes('--startup-discovery');
assert(!(startupDiscovery && startupPhases), 'Measure startup phases and discovery in separate runs.');
const startupOnly = startupDiscovery || startupPhases || process.argv.includes('--startup-only');
const verify = JSON.parse(await readFile('dist-server/release.json', 'utf8')).web
  ? (await fromCheckout('scripts/web-build.mjs')).verifyWebRelease
  : (await fromCheckout('scripts/release.mjs')).verifyRelease;

const repetitions = Number(process.env.VIBE_AGENT_SAMPLES || 20);
assert(Number.isInteger(repetitions) && repetitions >= 1 && repetitions <= 100);
requireDisposableDatabase();
const url = new URL(process.env.DATABASE_URL);
assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.search && !url.hash);
assert.equal(process.env.NODE_ENV, 'test');
assert(!process.env.DATABASE_URL_FILE && !process.env.NODE_ENV_FILE);
await verify(process.cwd());
const { git_sha, dirty, build_id } = JSON.parse(await readFile('dist-server/release.json', 'utf8'));
const dir = await mkdtemp(join(tmpdir(), 'vibe-agent-measure-'));
const schema = 'agent_measure_' + randomUUID().replaceAll('-', '');
const cleanup = new AsyncDisposableStack();
cleanup.defer(() => rm(dir, { recursive: true, force: true }));
const round = n => Number(n.toFixed(3));
const trace = v => console.log(JSON.stringify(v));
const failures = [];
const measurements = new Map();
const measure = async (operation, work) => {
  const stats = measurements.get(operation) ?? { samples: [], failures: 0 };
  measurements.set(operation, stats);
  try {
    const sample = await work();
    for (const value of Object.values(sample)) assert(Number.isFinite(value));
    stats.samples.push(sample);
  } catch (error) {
    stats.failures++;
    failures.push(error);
  }
};
function report() {
  for (const [operation, { samples, failures: failed }] of measurements) {
    const count = samples.length + failed;
    const values = {};
    for (const key of Object.keys(samples[0] ?? {})) {
      const sorted = samples.map(row => row[key]).sort((a, b) => a - b);
      const p = q => round(sorted[Math.ceil(q * sorted.length) - 1]);
      values[key] = { p50: p(.5), p95: p(.95), max: p(1) };
    }
    trace({ operation, n: count, failures: failed, failure_rate: failed / count, values, samples });
  }
}

// The optional discovery pass runs after the server has listened. It trusts
// a fresh loopback test certificate for this one child only. Certificate and
// fixture setup are outside both the startup and the discovery timings.
const discover = startupDiscovery ? String.raw`
  const { default: assert } = await import('node:assert/strict');
  const { mcpFixture } = await import('./tests/v2/mcp-fixture.ts');
  const teardown = [];
  const endpoint = await mcpFixture({ after: fn => teardown.push(fn) });
  try {
    process.env.TOOL_ALLOWED_ORIGINS = endpoint.origin;
    process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = endpoint.origin;
    const { discoverTools } = await import('./dist-server/plugins/mcp.js');
    for (const label of ['first', 'second']) {
      const begin = performance.now();
      const cpu = process.cpuUsage();
      const tools = await discoverTools({ url: endpoint.url, headers: {} }, AbortSignal.timeout(30_000));
      phases[label + '_ms'] = performance.now() - begin;
      const used = process.cpuUsage(cpu);
      phases[label + '_cpu_ms'] = (used.user + used.system) / 1000;
      assert.deepEqual(tools, endpoint.tools);
    }
    assert.equal(endpoint.requests.filter(r => r.method === 'tools/list').length, 2);
    phases.ready_and_first_ms = ready_ms + phases.first_ms;
  } finally {
    for (const fn of teardown.reverse()) await fn();
  }
` : '';

// A fresh Node process, warmed OS caches, on-disk production code, empty
// catalog. Include migrations on an already upgraded schema and listen().
// The broad research worker and static assets are measured separately in Chromium.
const cold = String.raw`
  const phases = {};
  let lastTime = 0, lastCpu = 0;
  function mark(name) {
    if (!${startupPhases}) return;
    const elapsed = performance.now();
    const { user, system } = process.cpuUsage();
    const cpu = (user + system) / 1000;
    phases[name + '_ms'] = elapsed - lastTime;
    phases[name + '_cpu_ms'] = cpu - lastCpu;
    lastCpu = cpu;
    lastTime = elapsed;
  }
  mark('node');
  const { closeDb, migrate } = await import('./dist-server/db.js');
  mark('db_import');
  const { projectExecutors } = await import('./dist-server/handoff/domains.js');
  mark('domains_import');
  const { createApp } = await import('./dist-server/app.js');
  mark('app_import');
  await migrate();
  mark('db_migrations');
  const app = await createApp({ agentWorker: true, executors: projectExecutors(), logger: false });
  mark('app_create');
  await app.listen({ host: '127.0.0.1', port: 0 });
  mark('listen');
  const ready_ms = performance.now();
  const { user, system } = process.cpuUsage();
  const rss_mib = process.memoryUsage.rss() / 2 ** 20;
  ${discover}
  console.log(JSON.stringify({ ready_ms, cpu_ms: (user + system) / 1000, rss_mib, ...phases }));
  await app.close();
  await closeDb();
`;

async function startup(env, enabled) {
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', cold], {
    timeout: 30_000, env: { ...env, PLUGINS_ENABLED: String(enabled) },
  });
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

async function benchmark() {
  // No schema created here can outlive the harness under normal shutdown.
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  cleanup.defer(() => client.end());
  await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await client.query('CREATE SCHEMA ' + schema);
  cleanup.defer(() => client.query('DROP SCHEMA ' + schema + ' CASCADE'));
  await client.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const env = {
    PATH: process.env.PATH, TMPDIR: dir, NODE_ENV: 'test', PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: url.href, DATA_DIR: dir, MASTER_KEY: randomBytes(32).toString('base64'),
    RUN_WORKER: 'true', VIBE_AGENT_CONCURRENCY: '4', PLUGINS_ENABLED: 'false',
  };
  for (const key of Object.keys(env)) assert(!process.env[key + '_FILE']);
  Object.assign(process.env, env);
  const { db, closeDb, migrate } = await fromCheckout('dist-server/db.js');
  cleanup.defer(closeDb);
  await migrate();
  const size = async () => Number((await db.query(`SELECT sum(pg_total_relation_size(c.oid)) AS bytes FROM pg_class c
    WHERE c.relnamespace=current_schema()::regnamespace AND relkind='r'`)).rows[0].bytes);
  trace({ startup_only: startupOnly, startup_phases: startupPhases, startup_discovery: startupDiscovery, git_sha, dirty, build_id, node: process.version, cpus: cpus().length,
    postgres: (await db.query('SHOW server_version')).rows[0].server_version, repetitions });
  const modes = startupPhases ? [false] : startupDiscovery ? [true] : [false, true];
  for (const mode of modes) await startup(env, mode);
  for (let i = 0; i < repetitions; i++) {
    for (const mode of i % 2 ? modes.toReversed() : modes) {
      await measure(mode ? 'startup_on' : 'startup_off', () => startup(env, mode));
    }
  }
  if (startupOnly) {
    report();
    if (failures.length) throw new AggregateError(failures, 'Incomplete startup measurement');
    return;
  }
  const { hashToken } = await fromCheckout('dist-server/auth.js');
  const { createApp } = await fromCheckout('dist-server/app.js');
  const { projectExecutors } = await fromCheckout('dist-server/handoff/domains.js');
  const app = await createApp({ agentWorker: true, executors: projectExecutors(), logger: false });
  cleanup.defer(() => app.close());
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const workspace = randomUUID(), user = randomUUID(), token = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Measurements')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'owner','owner')", [user, workspace]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), user, hashToken(token)]);
  const headers = { origin: env.PUBLIC_ORIGIN, cookie: 'vibe_session=' + token };
  const project = await fetch(api + '/projects', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Schedule', visibility: 'private' }) });
  assert.equal(project.status, 201);
  const sdk = connectReading({ api, project_id: (await project.json()).id, headers });
  const csv = await sdk.save({ kind: 'csv' }, 'time,value\n1,4\n2,5\n3,9\n');
  const footprint = async (cpu, start) => {
    const elapsed = performance.now() - start;
    const { user: u, system } = process.cpuUsage(cpu);
    return {
      cpu_ms: round((u + system) / 1000), core_percent: round((u + system) / (elapsed * 10)),
      rss_mib: round(process.memoryUsage.rss() / 2 ** 20), db_pool: db.totalCount,
      descriptors: (await readdir('/proc/self/fd')).length,
    };
  };
  const schedule = async width => {
    const tasks = Array.from({ length: width }, (_, i) => ({ key: 'T' + i, kind: 'tool', tool: 'csv.stats',
      version: '1', environment: 'local', goal: 'Compute means', input_version_ids: [csv.id] }));
    const cpu = process.cpuUsage(), start = performance.now();
    const group = await sdk.agents.start({ goal: 'Statistics', tasks, max_concurrency: width });
    const submit_ms = round(performance.now() - start);
    let status = group.status;
    while (status === 'running' && performance.now() - start < 15_000) {
      await delay(10);
      status = (await db.query('SELECT status FROM agent_groups WHERE id=$1', [group.id])).rows[0].status;
    }
    assert.equal(status, 'succeeded');
    const schedule = (await db.query(`SELECT
      (1000*extract(epoch FROM min(t.started_at)-g.created_at))::float8 AS first_ms,
      (1000*extract(epoch FROM max(t.started_at)-g.created_at))::float8 AS last_ms,
      (1000*extract(epoch FROM max(t.finished_at)-g.created_at))::float8 AS done_ms,
      (1000*extract(epoch FROM min(t.finished_at)-max(t.started_at)))::float8 AS overlap_ms
      FROM agent_tasks t JOIN agent_groups g ON t.group_id=g.id WHERE g.id=$1 GROUP BY g.id`, [group.id])).rows[0];
    const resources = await footprint(cpu, start);
    const result = await sdk.agents.show(group.id);
    assert.equal(result.tasks.length, width);
    for (const task of result.tasks) {
      assert.equal(task.status, 'succeeded');
      assert.equal(JSON.parse(task.result.text).columns[1].mean, 6);
      assert(task.result.version_id);
    }
    return { submit_ms, ...schedule, ...resources };
  };
  for (const width of [1, 4]) await schedule(width);
  const before = await size();
  for (let i = 0; i < repetitions; i++) {
    for (const width of i % 2 ? [4, 1] : [1, 4]) await measure('group_' + width, () => schedule(width));
  }
  const after = await size();
  trace({ operation: 'storage', schema_bytes_before: before, schema_bytes_after: after,
    ...((await db.query('SELECT count(*)::int AS versions,sum(byte_size)::int AS version_bytes FROM work_versions')).rows[0]) });
  for (let i = 0; i < repetitions; i++) await measure('idle_500ms', async () => {
    const cpu = process.cpuUsage(), start = performance.now();
    await delay(500);
    return footprint(cpu, start);
  });
  report();
  if (failures.length) throw new AggregateError(failures, 'Incomplete benchmark');
}

try { await benchmark(); }
finally { await cleanup.disposeAsync(); }
