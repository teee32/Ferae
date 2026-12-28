import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import type { AgentGroupInput, TaskSpec } from '../../domain-sdk/agent-types.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';
import { registerReceiptFixture } from './platform-orchestration-interruption-adapter.mjs';

const original = 'row,value\npinned,3\nexample,7\n';
const edited = 'row,value\nlater,999\n';
const runKeys = ['recover', 'cancel', 'disable', 'access'] as const;
type RunKey = typeof runKeys[number];

// A loopback protocol fixture, not a Linux sandbox or a real plugin process.
// The receipt is durable before the first socket closes. A second submit
// would fail the exclusive file create, even across worker processes.
async function service(t: TestContext, dir: string, environment: string) {
  const runs = new Map<string, RunKey>();
  const calls: string[] = [];
  const failures: unknown[] = [];
  const releases = new Map(runKeys.map(key => [key, Promise.withResolvers<void>()]));
  let recovery: 'disconnect' | 'outage' | 'online' = 'disconnect';
  const server = createServer(async (request, response) => {
    try {
      const [, binding, id, op] = request.url!.split('/');
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.authorization, undefined);
      assert.equal(request.headers.cookie, undefined);
      assert.equal(binding, environment);
      const key = runs.get(id);
      assert.ok(key, 'Unexpected run ID');
      const receipt = join(dir, id + '.json');
      const chunks = [];
      for await (const bytes of request) chunks.push(bytes);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      calls.push(key + '/' + op);
      if (op === 'submit') {
        assert.equal(data.id, id);
        assert.deepEqual(data.args, ['-I', '-B', '-S', 'runner.py']);
        const read = (file: string) => Buffer.from(data.inputs[file], 'base64').toString();
        const { paths } = JSON.parse(read('request.json')) as { paths: string[] };
        assert.deepEqual(paths.filter(path => path.startsWith('input/')), ['input/sample.csv']);
        assert.equal(read('f' + paths.indexOf('input/sample.csv')), original);
        const text = key === 'recover' ? 'Durable result' : 'PRIVATE-' + key;
        await writeFile(receipt, JSON.stringify({
          'receipt.json': JSON.stringify({ exit_code: 0, programs: ['python3'] }),
          'stream.out': text, 'stream.err': '', o0: text,
        }), { flag: 'wx' });
        if (key === 'recover') return response.destroy();
      } else if (op === 'status') {
        if (key === 'recover' && recovery === 'disconnect') {
          // The first worker is interrupted while reconciling by run ID.
          await once(response, 'close');
          return;
        }
        if (key === 'recover' && recovery === 'outage') return response.writeHead(503).end();
        return response.end(JSON.stringify('succeeded'));
      } else if (op === 'collect') {
        if (key !== 'recover') await releases.get(key)!.promise;
        return response.end(await readFile(receipt));
      } else if (op === 'outbox') {
        // A transport success is not necessarily a completed stop. The
        // broker can still be collecting remote work on the first attempt.
        const pending = key === 'cancel' && calls.filter(call => call === 'cancel/outbox').length === 1;
        return response.end(JSON.stringify({ state: pending ? 'running' : 'cancelled' }));
      } else assert.equal(op, 'cancel');
      response.end('{}');
    } catch (error) {
      failures.push(error);
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  process.env.FERAE_TEST_RECEIPT_ORIGIN = 'http://127.0.0.1:' + address.port;
  t.after(async () => {
    for (const gate of releases.values()) gate.resolve();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    assert.deepEqual(failures, []);
  });
  return {
    runs, calls,
    assertHealthy() { if (failures.length) throw failures[0]; },
    release(key: RunKey) { releases.get(key)!.resolve(); },
    outage() { recovery = 'outage'; },
    restore() { recovery = 'online'; },
  };
}

test('Ferae reconciles one committed operation across cancellation, grant loss, worker death and reconnection', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90_000,
}, async t => {
  registerReceiptFixture();
  const dir = await mkdtemp(join(tmpdir(), 'ferae-interruption-'));
  process.env.DATA_DIR = dir;
  process.env.FERAE_PLUGIN_REMOTE_MODES = 'workspace';
  delete process.env.FERAE_PLUGIN_SANDBOX;
  const environment = randomUUID();
  const remote = await service(t, dir, environment);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { app, db, member, owner, login } = await fixture(t);
  const admin = client(app, owner);
  const editor = client(app, member);
  const actor = (await editor.request('GET', 'auth/me')).user.id;
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const { id: project_id } = await admin.request('POST', 'projects', { title: 'Recovery', visibility: 'private' }, 201);
  const members = 'projects/' + project_id + '/members';
  const grant = () => admin.request('POST', members, { user_id: actor, role: 'editor' });
  await grant();
  const sdk = connectReading({ api, project_id, headers: member });
  const next = connectReading({ api, project_id, headers: await login(actor) });
  const { agents } = sdk;
  const base = await sdk.save({ kind: 'csv' }, original);
  // Only the optional execution service's binding is supplied by the fixture.
  // On an integrated checkout use the execution table in the same disposable schema.
  await db.query('CREATE TABLE IF NOT EXISTS research_environments(id uuid PRIMARY KEY, owner_id uuid, project_id uuid, target text, directory text, mode text, deleted_at timestamptz)');
  await db.query("INSERT INTO research_environments(id,owner_id,project_id,target,directory,mode) VALUES($1,$2,$3,'fixture','','workspace')",
    [environment, actor, project_id]);
  async function install(name: string) {
    const pkg = await admin.stage(zipSync({
      'plugin.json': Buffer.from(JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name, version: '1.0.0',
        extensions: { 'ferae-execution': { schema_version: 1, network: 'none', tools: [
          { name: 'run', runtime: 'python', entry: 'scripts/task.py', inputs: ['sample.csv'], outputs: ['result.txt'] },
        ] } },
      })), 'scripts/task.py': Buffer.from('raise RuntimeError("fixture files are never executed")\n'),
    }));
    const active = await admin.enable(pkg.path, { version: pkg.staged.version, skills: [],
      execution: { environments: ['workspace'], tools: ['run'] } });
    return { path: pkg.path, version: active.version, pin: { installation_id: active.id, version: pkg.pkg.digest } };
  }
  const steady = await install('continuing-tool'), temporary = await install('temporary-tool');
  const job = (key: RunKey): TaskSpec => ({
    key, goal: 'Execute ' + key, kind: 'tool', tool: 'run', environment, input_version_ids: [base.id],
    ...(key === 'disable' ? temporary.pin : steady.pin),
  });
  const graph: AgentGroupInput = {
    goal: 'Audit one pinned input', max_concurrency: 4, budget: { tool_calls: 6 },
    tasks: [
      job('recover'), job('cancel'), job('disable'),
      { key: 'stats', goal: 'Compute', kind: 'tool', tool: 'csv.stats', approval: true, input_version_ids: [base.id] },
      { key: 'report', goal: 'Summarize', kind: 'summary', output_kind: 'markdown',
        depends_on: ['recover', 'stats'], share_from: ['recover', 'stats'] },
      { ...job('access'), depends_on: ['report'] },
      { key: 'blocked', goal: 'No dispatch', kind: 'tool', tool: 'csv.stats',
        depends_on: ['cancel'], input_version_ids: [base.id] },
    ],
  };
  const key = randomUUID();
  const initial = await agents.start(graph, key);
  const { id } = initial;
  const run = (name: string) => initial.tasks.find(task => task.key === name)!.run_id;
  for (const name of runKeys) remote.runs.set(run(name), name);
  const state = async () => {
    remote.assertHealthy();
    return (await db.query('SELECT task_key,phase,cancel_after FROM agent_tasks WHERE group_id=$1', [id])).rows;
  };
  const worker = spawn(process.execPath, ['--import', 'tsx',
    fileURLToPath(new URL('./platform-orchestration-interruption-worker.ts', import.meta.url))], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, DATA_DIR: dir,
      NODE_ENV: 'test', FERAE_INTEGRATION_TESTS: '1', PLUGINS_ENABLED: 'true', FERAE_PLUGIN_REMOTE_MODES: 'workspace',
      FERAE_TEST_RECEIPT_ORIGIN: process.env.FERAE_TEST_RECEIPT_ORIGIN },
  });
  const closed = once(worker, 'close');
  const observe = async () => {
    assert.equal(worker.exitCode, null, 'worker exited prematurely');
    assert.equal(worker.signalCode, null, 'worker interrupted prematurely');
    return state();
  };
  let beforeRestart = '0';
  try {
    // Loading the independent server and its dependencies can be slow on a
    // shared CI machine. Observe job transitions only once the loop exists.
    const [ready] = await Promise.race([once(worker, 'message'), closed]);
    assert.equal(ready, 'ready', 'worker did not initialize');
    await until(observe, () => ['recover/status', 'cancel/collect', 'disable/collect']
      .every(call => remote.calls.includes(call)), 30_000);
    const checkpoint = await agents.show(id);
    assert.equal(checkpoint.tasks.find(task => task.key === 'stats')!.status, 'waiting_approval');
    assert.equal(checkpoint.tasks.find(task => task.key === 'report')!.status, 'pending');
    assert.ok((await agents.history(id)).items.some(event => event.kind === 'unknown' && event.task_key === 'recover'));
    const cancelled = await next.agents.act(id, { action: 'cancel', task_key: 'cancel', revision: checkpoint.revision });
    await admin.request('POST', temporary.path + '/disable', { version: temporary.version });
    remote.release('cancel');
    remote.release('disable');
    // This sibling cannot have been dispatched before the receipt was lost.
    await agents.act(id, { action: 'approve', task_key: 'stats', revision: cancelled.revision });
    await until(observe, () => remote.calls.includes('cancel/outbox'));
    // Advance only this test's retry deadline. A nonterminal receipt must
    // leave the cancellation pending across the rest of the group.
    await db.query(`UPDATE agent_tasks SET cancel_after=clock_timestamp()
      WHERE job_id=$1 AND cancel_after IS NOT NULL`, [run('cancel')]);
    await until(observe, rows => remote.calls.filter(op => op === 'cancel/outbox').length >= 2
      && rows.some(r => r.task_key === 'stats' && r.phase === 'succeeded')
      && ['cancel', 'disable'].every(name => rows.some(r => r.task_key === name
        && ['failed', 'cancelled'].includes(r.phase) && !r.cancel_after && remote.calls.includes(name + '/outbox'))));
    const saved = await agents.show(id);
    assert.equal(saved.tasks.find(row => row.key === 'recover')!.status, 'running');
    beforeRestart = saved.event_cursor;
  } finally {
    worker.kill('SIGKILL');
    await closed;
  }
  assert.equal(worker.signalCode, 'SIGKILL');
  const head = await next.commit(base, edited);
  remote.outage();
  // Advance only the dead worker's lease, preserving its reservation and intent.
  const displaced = await db.query("UPDATE research_jobs SET lease_until=clock_timestamp() WHERE id=$1 AND status='running'", [run('recover')]);
  assert.equal(displaced.rowCount, 1);
  const { readingHost } = await import('../../server/platform/reading.js');
  const { processAgentTask, startAgentWorker } = await import('../../server/platform/orchestration/worker.js');
  const host = readingHost([]);
  assert.equal(await processAgentTask(host), true);
  const unresolved = await next.agents.show(id);
  const pending = unresolved.tasks.find(task => task.key === 'recover')!;
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.reconciliation?.mode, 'lookup_or_replay');
  assert.equal(pending.charged.tool_calls, 1);
  remote.restore();
  const retry = { action: 'retry' as const, revision: unresolved.revision, task_key: 'recover' };
  const results = await Promise.all([agents.act(id, retry), next.agents.act(id, retry)]);
  assert.ok(results.every(group => group.revision === unresolved.revision + 1));
  const stop = startAgentWorker(host, { concurrency: 4, pollMs: 50 });
  try {
    await until(state, () => remote.calls.includes('access/collect'));
    const recovered = await agents.show(id);
    assert.equal(recovered.tasks.find(row => row.key === 'report')!.status, 'succeeded');
    await admin.request('DELETE', members + '/' + actor);
    remote.release('access');
    await until(state, rows => rows.some(r => r.task_key === 'access' && r.phase === 'failed' && !r.cancel_after));
    assert.ok(remote.calls.includes('access/outbox'));
    await assert.rejects(agents.show(id), { status: 404 });
    await assert.rejects(next.agents.start(graph, key), { status: 404 });
    await assert.rejects(next.agents.history(id), { status: 404 });
    await editor.request('GET', 'agent-groups/' + id + '/history', undefined, 404);
    await editor.request('GET', 'agent-groups/' + id + '/events', undefined, 404);
    const published = recovered.tasks.find(row => row.key === 'recover')!.result!.version_id!;
    await assert.rejects(next.download(published), { status: 404 });
    for (const view of ['steps', 'execution']) {
      await editor.request('GET', 'agent-runs/' + run('recover') + '/' + view, undefined, 404);
      await admin.request('GET', 'agent-runs/' + run('recover') + '/' + view, undefined, 404);
    }
  } finally { await stop(); }
  await grant();
  const final = await next.agents.start(graph, key);
  assert.equal(final.id, id);
  assert.equal(final.status, 'partial');
  assert.deepEqual(final.tasks.map(row => row.status), ['succeeded', 'cancelled', 'failed', 'succeeded', 'succeeded', 'failed', 'blocked']);
  assert.equal(final.tasks[2].error_code, 'plugin_not_enabled');
  assert.equal(final.tasks[5].error_code, 'access_changed');
  assert.equal(final.charged.tool_calls, 6);
  assert.equal(final.charged.model_calls, 0);
  assert.ok(final.charged.wall_seconds <= final.budget.wall_seconds);
  assert.equal(await processAgentTask(host), false);
  for (const name of runKeys) assert.equal(remote.calls.filter(op => op === name + '/submit').length, 1);
  assert.equal(remote.calls.filter(op => op === 'recover/collect').length, 1);
  assert.ok(!remote.calls.includes('recover/cancel') && !remote.calls.includes('recover/outbox'));
  const audit = await db.query('SELECT status FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt', [run('recover')]);
  assert.deepEqual(audit.rows.map(row => row.status), ['unknown', 'lease_expired', 'unknown', 'succeeded']);
  const history = await next.agents.history(id);
  const afterRestart = [];
  for await (const event of next.agents.watch(id, beforeRestart, AbortSignal.timeout(15_000))) afterRestart.push(event);
  assert.deepEqual(afterRestart, history.items.filter(event => BigInt(event.cursor) > BigInt(beforeRestart)));
  const position = (key: string, kind: string) => {
    const index = history.items.findIndex(event => event.task_key === key && event.kind === kind);
    assert.ok(index >= 0, key + '/' + kind);
    return index;
  };
  assert.ok(position('recover', 'unknown') < position('stats', 'started'));
  assert.ok(position('stats', 'succeeded') < position('recover', 'succeeded'));
  assert.ok(position('recover', 'succeeded') < position('report', 'started'));
  const events = history.items.filter(e => e.task_key === 'recover');
  assert.equal(events.filter(e => e.kind === 'dispatched').length, 1);
  assert.equal(events.filter(e => e.kind === 'reconciling').length, 3);
  assert.equal(events.filter(e => e.kind === 'retry').length, 1);
  assert.doesNotMatch(JSON.stringify([final, history]), /PRIVATE-/);
  for (const row of final.tasks) {
    const success = row.status === 'succeeded';
    const files = await db.query('SELECT id FROM work_versions WHERE run_id=$1', [row.run_id]);
    assert.equal(files.rowCount, Number(success));
    const execution = await next.agents.execution(id, row.run_id);
    assert.equal(execution.items.length, Number(row.key === 'recover'));
    assert.equal(execution.outputs.length, Number(success));
    const steps = await next.agents.steps(id, row.run_id);
    assert.equal(steps.items.length, Number(row.key !== 'blocked'));
    assert.equal(row.charged.tool_calls, steps.items.length);
    if (steps.items.length) assert.equal(steps.items[0].status, row.key === 'cancel' ? 'interrupted' : row.status);
    assert.doesNotMatch(JSON.stringify([execution, steps]), /PRIVATE-/);
    if (!success) { assert.equal(row.result, null); continue; }
    const expected = row.key === 'report' ? [final.tasks[0], final.tasks[3]].map(t => t.result!.version_id) : [base.id];
    const output = await sdk.version(files.rows[0].id);
    assert.deepEqual(output.input_version_ids, expected);
    const content = Buffer.from(await next.download(output.id)).toString();
    assert.doesNotMatch(content, /PRIVATE-|later,999/);
    if (row.key === 'recover') {
      assert.equal(row.attempts, 1);
      assert.equal(content, 'Durable result');
      assert.equal(execution.items[0].report.inputs[0].sha256, base.sha256);
    }
    if (row.key === 'stats') assert.equal(JSON.parse(content).columns[1].mean, 5);
    if (row.key === 'report') {
      assert.match(content, /Durable result/);
      for (const version of output.input_version_ids) assert.ok(content.includes(version));
    }
  }
  const artifact = (await sdk.artifacts()).items.find(row => row.id === base.artifact_id)!;
  assert.equal(artifact.head_id, head.id);
  assert.equal(Buffer.from(await sdk.download(head.id)).toString(), edited);
  assert.equal(Buffer.from(await sdk.download(base.id)).toString(), original);
  remote.assertHealthy();
});
