// Opt-in comparison of the two row loads on the heartbeat path. This isn't
// task latency or a load test. Use only the disposable PostgreSQL harness.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { fixture } from '../domain/database.js';
import { client } from './platform-client.js';

test('compare full and projected group and package reads against the same PostgreSQL rows', async t => {
  assert.equal(process.env.VIBE_INTEGRATION_TESTS, '1');
  const root = await mkdtemp(join(tmpdir(), 'platform-renewals-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.DATA_DIR = root;
  process.env.VIBE_PLUGIN_SANDBOX = 'bubblewrap';
  const { app, owner, db } = await fixture(t);
  const { transaction } = await import('../../server/db.js');
  const { groupColumns, lockGroup } = await import('../../server/platform/orchestration/store.js');
  const { installation } = await import('../../server/plugins/store.js');
  const { authorizeProgram } = await import('../../server/platform/programs.js');
  const { request, stage, enable } = client(app, owner);
  const { user } = await request('GET', 'auth/me');
  const { id: project_id } = await request('POST', 'projects', { title: 'Lease reads', visibility: 'private' }, 201);

  // Deterministic, non-secret standalone fixture. No worker runs these roles.
  const hash = seed => createHash('sha256').update(String(seed)).digest('hex');
  const roles = Array.from({ length: 28 }, (_, n) => ({
    spec: { kind: 'tool', key: 'item' + n, goal: 'Extract', tool: 'csv.stats',
      context: Array.from({ length: 256 }, (_, i) => hash(n * 256 + i)).join('') },
    pin: { idempotent: true, external: false },
  }));
  const group = randomUUID();
  await db.query(`INSERT INTO agent_groups(id,user_id,project_id,goal,mode,max_concurrency,budget,agents,request_key,request_hash)
    VALUES($1,$2,$3,'Project reading','dynamic',4,'{}',$4,'lease-fixture','lease-fixture')`,
  [group, user.id, project_id, JSON.stringify(roles)]);

  const contents = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => ['sample/file-' + i + '.txt', Buffer.from(hash(i))]));
  const tools = Array.from({ length: 32 }, (_, i) => ({ name: 'example' + i, runtime: 'python', entry: 'scripts/main.py' }));
  const manifest = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'lease-test',
    extensions: { 'vibe-execution': { schema_version: 1, tools } },
  };
  const { pkg, staged, path } = await stage(zipSync({
    'plugin.json': Buffer.from(JSON.stringify(manifest)),
    'scripts/main.py': Buffer.from('raise RuntimeError("This benchmark never runs a plugin")'),
    ...contents,
  }));
  const name = tools.at(-1).name;
  const active = await enable(path, { skills: [], version: staged.version,
    execution: { tools: [name], environments: ['bubblewrap'] } });
  const task = { kind: 'tool', key: 'probe', goal: 'Check', tool: name, version: pkg.digest,
    installation_id: active.id, environment: 'bubblewrap' };
  const pin = { package_id: pkg.id, plugin_revision: active.grant_revision, installation_digest: pkg.digest };
  const run_id = randomUUID();
  // The two baseline statements match the full reads at 40130a4. The projected
  // case includes the actual permission checks, the baseline only fetches rows.
  const operations = {
    full: async connection => {
      const row = (await connection.query(`SELECT ${groupColumns},g.agents,g.budget
        FROM agent_groups g WHERE g.id=$1 FOR UPDATE`, [group])).rows[0];
      const result = await installation(user, active.id, connection);
      assert.equal(row.agents.length, roles.length);
      assert.equal(result.files.length, 1026);
      assert.equal(result.model.execution.tools.at(-1).name, name);
    },
    projected: async connection => {
      const row = await lockGroup(connection, group);
      assert.equal(row.id, group);
      assert.ok(!Object.hasOwn(row, 'agents'));
      await authorizeProgram({ user, project_id, task, pin, run_id, client: connection });
    },
  };
  const keys = Object.keys(operations);
  const values = { full: [], projected: [] };
  const errors = [];
  for (let i = -4; i < 50; i++) {
    for (const key of (i % 2 ? [...keys].reverse() : keys)) {
      const start = performance.now();
      try {
        await transaction(operations[key]);
        if (i >= 0) values[key].push(performance.now() - start);
      } catch (error) {
        if (i < 0) throw error;
        errors.push(error);
      }
    }
  }
  for (const key of keys) {
    const samples = values[key].map(x => Number(x.toFixed(3)));
    const ordered = [...samples].sort((a, b) => a - b);
    const percentile = p => ordered[Math.ceil(ordered.length * p) - 1];
    const failures = 50 - ordered.length;
    t.diagnostic(JSON.stringify({
      operation: 'lease_' + key, n: 50, failures, failure_rate: failures / 50, role_bytes: Buffer.byteLength(JSON.stringify(roles)),
      files: pkg.files.length, tools: tools.length, p50_ms: percentile(.5), p95_ms: percentile(.95), samples,
    }));
  }
  if (errors.length) throw new AggregateError(errors, 'Incomplete measurements');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM research_jobs')).rows[0].n, 0);
});
