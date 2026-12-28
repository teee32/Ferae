import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { connectReading } from '../../domain-sdk/reading.ts';
import { fixture } from '../domain/database.ts';
import { client, until } from './platform-client.ts';

test('Linux plugin pins survive lost cancellation receipts and every output obeys project policy', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-agent-'));
  const socket = join(root, 'broker.sock');
  process.env.FERAE_EXECUTION_SOCKET = socket;
  process.env.FERAE_PLUGIN_REMOTE_MODES = 'workspace';
  process.env.DATA_DIR = root;
  delete process.env.DATA_DIR_FILE;
  delete process.env.FERAE_PLUGIN_SANDBOX;
  // A protocol fixture replaces only the service on the private socket.
  // Real grant checks, package hashes, dispatch and publication stay enabled.
  const requests = [];
  const preference = 'I prefer a jasper appendix in all reports';
  let privateId, sentMemory = false;
  let running = false, acknowledged = false;
  const files = {
    'receipt.json': JSON.stringify({ exit_code: 0, programs: ['python3'] }),
    'stream.out': '', 'stream.err': '', o0: '{"result":1}', o1: 'Reviewed content.',
  };
  const broker = createServer(connection => {
    let next = '';
    connection.setEncoding('utf8');
    connection.on('data', bytes => {
      next += bytes;
      if (!next.includes('\n')) return;
      const { op, id, owner, task, spec, name, agent } = JSON.parse(next);
      requests.push({ op, id, owner, task, agent });
      if (next.includes(preference) || (privateId && next.includes(privateId))) sentMemory = true;
      const respond = value => connection.end(JSON.stringify(value) + '\n');
      if (op === 'programs') return respond({ id, runtime: 'workspace', programs: ['python'] });
      if (op === 'run') {
        assert.equal(spec.program, 'python');
        return respond({ state: 'running' });
      }
      if (op === 'status') return respond({ state: running ? 'running' : 'succeeded', outputs: Object.keys(files) });
      if (op === 'cancel') return respond({ state: acknowledged ? 'cancelled' : 'running' });
      assert.equal(op, 'fetch');
      const data = Buffer.from(files[name]);
      return respond({ content: data.toString('base64'), sha256: createHash('sha256').update(data).digest('hex') });
    });
  });
  broker.listen(socket);
  await once(broker, 'listening');
  t.after(async () => {
    await new Promise(resolve => broker.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  const { owner, member, app, db } = await fixture(t);
  const admin = client(app, owner), { request } = client(app, member);
  const { readingHost } = await import('../../server/platform/reading.ts');
  const { processAgentTask, startAgentWorker } = await import('../../server/platform/orchestration/worker.ts');
  const host = readingHost([]);
  const actor = (await request('GET', 'auth/me')).user.id;
  const { id: project } = await admin.request('POST', 'projects', { title: 'Scope', visibility: 'private' }, 201);
  const base = 'projects/' + project;
  await admin.request('POST', base + '/members', { user_id: actor, role: 'editor' });
  const environment = randomUUID();
  await db.query(`INSERT INTO research_environments(id,project_id,owner_id,target,mode)
    VALUES($1,$2,$3,'private','workspace')`, [environment, project, actor]);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const sdk = connectReading({ api, project_id: project, headers: member });
  const seed = await sdk.save({ kind: 'markdown' }, 'A fixed version.');
  const tools = ['pair', 'measure'].map(name => ({
    name, runtime: 'python', entry: 'scripts/report.py', inputs: ['seed.md'],
    outputs: name === 'pair' ? ['report.json', 'notes.md'] : ['report.json'], timeout_ms: 30_000,
  }));
  const pack = await admin.stage(zipSync({
    'plugin.json': Buffer.from(JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'review-pin', version: '1.0.0',
      extensions: { 'ferae-execution': { schema_version: 1, network: 'none', tools } },
    })),
    'scripts/report.py': Buffer.from('print("test")\n'),
  }));
  const active = await admin.enable(pack.path, { version: pack.staged.version, skills: [],
    execution: { environments: ['workspace'], tools: tools.map(t => t.name) } });
  const options = await request('GET', base + '/agent-options');
  const selected = options.tools.find(item => item.tool === 'measure' && item.installation_id === active.id);
  const { installation_id, package_id, grant_revision, version } = selected;
  assert.equal(package_id, pack.pkg.id);
  assert.equal(grant_revision, active.grant_revision);
  assert.equal(selected.environment, environment);
  const grants = base + '/run-approvals';
  const agent = { kind: 'plugin', installation_id, package_id, grant_revision };
  const input_version_ids = [seed.id];
  const action = { tool: 'measure', version, environment, input_version_ids, agent, kind: 'json' };
  const issue = async (operation = action) => {
    const { id } = await request('POST', grants, operation);
    await admin.request('POST', grants + '/' + id + '/review', {
      action: 'approve', reason: 'One pinned tool', expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    return id;
  };
  const policy = async (tool, kind, check) => {
    const proposed = await request('POST', base + '/constraints', {
      title: 'Output rule', rule: { scope: { actor: 'automation', tool, kind }, check }, reason: 'Inspect operation',
    });
    const review = action => admin.request('POST', base + '/constraints/' + proposed.constraint_id + '/review',
      { revision: proposed.revision, action, reason: 'Check policy' });
    await review('approve');
    return () => review('disable');
  };
  const start = (tool, expected = 202, approval_id) => request('POST', base + '/agent-groups', {
    goal: 'Agent policy', tasks: [{ key: 'report', kind: 'tool', tool, environment, installation_id, version,
      input_version_ids, goal: 'Report', approval_id }],
  }, expected, { 'idempotency-key': randomUUID() });
  const result = async group => (await request('GET', 'agent-groups/' + group.id)).tasks[0];
  const pending = async run => (await db.query(
    'SELECT cancel_after IS NOT NULL AS pending FROM agent_tasks WHERE job_id=$1', [run],
  )).rows[0].pending;
  const count = async () => (await db.query('SELECT count(*)::int AS n FROM work_versions')).rows[0].n;

  await request('PATCH', 'memory/settings', { enabled: true, expected_version: 0 });
  const privateItem = await request('POST', 'memory/items', {
    content: preference, category: 'preference', confirmed: true, project_id: project, slot: 'format',
  }, 201);
  privateId = privateItem.id;
  const recalled = await request('POST', 'memory/recall', { q: 'Report', project_id: project });
  assert.deepEqual(recalled.items.map(hit => hit.item.id), [privateItem.id]);
  const privatePin = { id: privateItem.id, version: privateItem.version };
  const denied = await request('POST', base + '/agent-groups', {
    goal: 'Agent policy', tasks: [{ key: 'report', kind: 'tool', tool: 'pair', environment, installation_id, version,
      input_version_ids, goal: 'Report', memory: { mode: 'selected', items: [privatePin] } }],
  }, 400, { 'idempotency-key': randomUUID() });
  assert.equal(denied.error.code, 'context_forbidden');
  assert.equal(requests.length, 0);

  await t.test('the second output can block dispatch or roll back the entire first output', async () => {
    const remove = await policy('pair', 'md', { type: 'forbid', operation: 'execute' });
    assert.equal((await start('pair', 422)).error.code, 'constraint_violation');
    assert.equal(requests.length, 0);
    await remove();
    const disable = await policy('pair', 'md', { type: 'validate', validator: 'unavailable-v1' });
    const group = await start('pair');
    await processAgentTask(host);
    const rejected = await result(group);
    assert.equal(rejected.error_code, 'constraint_unverified');
    assert.equal(await pending(rejected.run_id), false);
    assert.equal(await count(), 1);
    assert.equal((await db.query('SELECT 1 FROM agent_outputs')).rowCount, 0);
    await disable();
    const valid = await start('pair');
    await processAgentTask(host);
    const task = await result(valid);
    assert.equal(task.status, 'succeeded', JSON.stringify(task));
    assert.ok(requests.some(r => r.op === 'run' && r.task === task.run_id));
    assert.equal(sentMemory, false);
    assert.equal((await db.query('SELECT FROM memory_uses WHERE target_id=$1', [task.run_id])).rowCount, 0);
    assert.equal(task.result.version_ids.length, 2);
    const receipt = await request('GET', 'agent-runs/' + task.run_id + '/execution');
    assert.equal(receipt.items[0].grant_revision, grant_revision);
    assert.deepEqual(receipt.outputs.map(file => file.name), ['notes.md', 'report.json']);
    await admin.request('GET', 'agent-runs/' + task.run_id + '/execution', undefined, 404);
    const graph = await admin.request('GET', base + '/provenance/' + task.result.version_ids[1]);
    assert.equal(graph.nodes.find(node => node.id === task.result.version_ids[1]).origin, 'agent');
    assert(!JSON.stringify(graph).includes('notes.md'));
    assert.equal(await count(), 3);

    // Only the first file has work_versions.run_id. Later reports still
    // need current tool-specific proof for a secondary Agent output.
    const { recheckEvidence } = await import('../../server/constraints/enforce.ts');
    const { transaction } = await import('../../server/db.ts');
    const guard = await policy('pair', 'md', { type: 'validate', validator: 'not-installed' });
    await assert.rejects(transaction(connection => recheckEvidence(connection, {
      project_id: project, kind: 'summary', input_version_ids: [task.result.version_ids[1]],
    }, randomUUID(), [0])), { code: 'constraint_unverified' });
    await guard();
  });

  await t.test('a project grant binds the selected plugin package, revision and private environment', async () => {
    await policy('measure', 'json', { type: 'approval', mode: 'each' });
    assert.equal((await start('measure', 403)).error.code, 'approval_required');
    const approval = await issue();
    const valid = await start('measure', 202, approval);
    await processAgentTask(host);
    const done = await result(valid);
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    const trail = (await request('GET', grants + '?id=' + approval)).items[0];
    assert.equal(trail.used_runs, 1);
    assert.deepEqual(trail.agent_runs, [done.run_id]);
    assert.deepEqual(trail.operation.agent, agent);
    assert.equal(await count(), 4);
  });

  await t.test('a denied live call keeps the stop request until the same broker confirms termination', async () => {
    running = true;
    const approval = await issue();
    const group = await start('measure', 202, approval);
    const run = group.tasks[0].run_id;
    const processing = processAgentTask(host);
    await until(async () => requests.some(r => r.op === 'run' && r.task === run), Boolean);
    await admin.request('POST', pack.path + '/disable', { version: active.version });
    await processing;
    assert.equal((await result(group)).error_code, 'plugin_not_enabled');
    assert.equal(await pending(run), true);
    assert.equal(await count(), 4);
    const cancels = () => requests.filter(r => r.op === 'cancel' && r.task === run);
    const deliver = async () => {
      const before = cancels().length;
      const stop = startAgentWorker(host, { pollMs: 20, concurrency: 1 });
      try { await until(async () => cancels().length > before, Boolean); } finally { await stop(); }
    };
    await deliver();
    assert.equal(await pending(run), true);
    acknowledged = true;
    await db.query('UPDATE agent_tasks SET cancel_after=clock_timestamp() WHERE job_id=$1', [run]);
    await deliver();
    assert.equal(await pending(run), false);
    assert.equal(requests.filter(r => r.op === 'run' && r.task === run).length, 1);
    assert(requests.every(r => r.owner === actor && r.id === environment && r.agent));
    assert.equal(sentMemory, false);
  });
});
