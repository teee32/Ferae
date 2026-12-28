// Opt-in. Use the package recreated by platform-execution-memory.mjs.
// Measure actual requests and new sandboxed processes, without using the
// public npm registry during measurement or touching a user's MCP server.
import assert from 'node:assert/strict';
import memoryPins from '../fixtures/plugin-memory/artifacts.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';

const catalog = '81db469bfe6897e108345dcc105ac2e5d52cbef6975d361b87adb7a131f923f7';
const round = value => Number(value.toFixed(3));
const distribution = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { p50: percentile(.5), p95: percentile(.95), max: sorted.at(-1) ?? null };
};

test('Ferae dispatches the pinned npm MCP Memory server with fresh stdio and module trees', async t => {
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  assert.equal(process.env.NODE_ENV, 'test');
  assert.notEqual(process.getuid(), 0);
  const url = new URL(process.env.DATABASE_URL);
  assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.search && !url.hash);
  const count = Number(process.env.FERAE_AGENT_SAMPLES ?? 20);
  assert(Number.isSafeInteger(count) && count >= 1 && count <= 50);
  const zip = await readFile(process.env.FERAE_PLUGIN_MEMORY_ZIP ?? 'work/platform-memory/memory.zip');
  assert.equal(createHash('sha256').update(zip).digest('hex'),
    memoryPins.archive_sha256);
  const temp = await mkdtemp(join(tmpdir(), 'stdio-metrics-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  process.env.DATA_DIR = temp;
  process.env.FERAE_PLUGIN_SANDBOX = 'bubblewrap';
  const { app, owner, db } = await fixture(t, { agentWorker: true });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const admin = client(app, owner);
  const { id: project_id } = await admin.request('POST', 'projects', { title: 'Timing', visibility: 'private' }, 201);
  const { agents } = connectReading({ api, project_id, headers: owner });
  const { pkg, path, staged } = await admin.stage(zip);
  assert.equal(pkg.digest, memoryPins.package_sha256);
  const grant = await admin.enable(path, { version: staged.version, skills: [],
    execution: { tools: ['memory'], environments: ['bubblewrap'] } });
  const task = { key: 'offline', kind: 'tool', goal: 'Inspect', tool: 'memory', version: pkg.digest,
    installation_id: grant.id, environment: 'bubblewrap' };
  const actions = { list: { action: 'list' }, call: { action: 'call', name: 'read_graph', arguments: {}, catalog_digest: catalog } };
  const runs = new Set();
  async function run(name) {
    const timer = performance.now(), cpu = process.cpuUsage();
    const group = await agents.start({ goal: 'MCP', tasks: [{ ...task, mcp: actions[name] }] });
    const events = await Array.fromAsync(agents.watch(group.id, '0', AbortSignal.timeout(30_000)));
    const result = (await agents.show(group.id)).tasks[0];
    const { items, outputs } = await agents.execution(group.id, result.run_id);
    const total_ms = round(performance.now() - timer);
    const { user, system } = process.cpuUsage(cpu);
    assert.equal(result.status, 'succeeded', result.error_code);
    assert.ok(events.some(e => e.kind === 'succeeded'));
    assert.equal(result.attempts, 1);
    assert.ok(!runs.has(result.run_id));
    runs.add(result.run_id);
    assert.equal(items.length, 1);
    assert.deepEqual(outputs, []);
    const { report } = items[0];
    assert.equal(report.exit_code, 0);
    assert.equal(report.dependencies.length, 7);
    if (name === 'list') {
      assert.equal(report.mcp.tools.length, 9);
      assert.equal(report.mcp.catalog_digest, catalog);
    } else {
      assert.deepEqual(JSON.parse(result.result.text.split('\n').at(-1)), { entities: [], relations: [] });
    }
    return { total_ms, execution_ms: report.execution_ms, host_cpu_ms: round((user + system) / 1000),
      host_rss_mib: round(process.memoryUsage.rss() / 2 ** 20), pool: db.totalCount,
      descriptors: (await readdir('/proc/self/fd')).length };
  }
  await run('list');
  await run('call');
  const failures = [], samples = { list: [], call: [] };
  for (let i = 0; i < count; i++) {
    for (const name of i % 2 ? ['call', 'list'] : ['list', 'call']) {
      try { samples[name].push(await run(name)); }
      catch (error) { failures.push(error); }
    }
  }
  for (const [name, rows] of Object.entries(samples)) {
    const values = Object.fromEntries(Object.keys(rows[0] ?? {}).map(key => [key, distribution(rows.map(row => row[key]))]));
    t.diagnostic(JSON.stringify({ operation: 'memory_' + name, n: count, failures: count - rows.length,
      failure_rate: (count - rows.length) / count, values, samples: rows }));
  }
  if (failures.length) throw new AggregateError(failures, 'Incomplete stdio measurements');
  assert.equal(runs.size, 2 * (count + 1));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM plugin_execution_receipts')).rows[0].n, runs.size);
});
