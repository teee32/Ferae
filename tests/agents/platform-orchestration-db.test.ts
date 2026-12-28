import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import pg from 'pg';
import test from 'node:test';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { digest } from '../../server/research/text.js';
import { HttpError } from '../../server/errors.js';
import type {
  AgentAction, AgentEvent, AgentGroup, AgentHost, AgentRequest, AgentSuccess, TaskSpec,
} from '../../server/platform/orchestration/types.js';

const task = (key: string, options: Partial<TaskSpec> = {}): TaskSpec => ({
  key, goal: 'Do ' + key, kind: 'tool', tool: 'test', ...options,
});
const success = (text: string): AgentSuccess => ({
  status: 'succeeded', result: { text }, usage: { tool_calls: 1 },
});
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  const end = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for an orchestration transition');
    await delay(25);
  }
}

test('private agent groups over Ferae sessions, PostgreSQL and real HTTP', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 120_000,
}, async t => {
  requireDisposableDatabase();
  assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const schema = 'agents_test_' + randomUUID().replaceAll('-', '');
  await admin.connect();
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz DEFAULT now())');
  const isolated = new URL(process.env.DATABASE_URL!);
  isolated.searchParams.set('options', '-csearch_path=' + schema + ',public');
  await mkdir('work', { recursive: true });
  const directory = await mkdtemp(resolve('work', 'agent-test-'));
  process.env.DATABASE_URL = isolated.href;
  process.env.DATA_DIR = directory;
  const { db, migrate, transaction } = await import('../../server/db.js');
  const { registerAuth, hashToken } = await import('../../server/auth.js');
  const { config } = await import('../../server/config.js');
  const { registerPrivateCachePolicy } = await import('../../server/http-cache.js');
  const { beginVersion, insertChunk, seal } = await import('../../server/runs/versions.js');
  const { registerAgentGroups, startAgentWorker, readAgentRun } = await import('../../server/platform/orchestration/index.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const app = Fastify();
  const workspace = randomUUID(), project = randomUUID(), secondProject = randomUUID();
  const actor = { id: randomUUID(), role: 'member' as const, workspace_id: workspace, name: 'editor' };
  const owner = { ...actor, id: randomUUID(), role: 'admin' as const, name: 'project_owner' };
  const first = randomUUID(), next = randomUUID(), other = randomUUID();
  t.after(async () => {
    await app.close();
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    await rm(directory, { recursive: true, force: true });
  });

  await migrate();
  await migrate();
  await db.query('CREATE TABLE agent_test_receipts (id uuid PRIMARY KEY, status text NOT NULL)');
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'workspace')", [workspace]);
  for (const u of [actor, owner])
    await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [u.id, workspace, u.name, u.role]);
  for (const [user, token] of [[actor.id, first], [actor.id, next], [owner.id, other]])
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), user, hashToken(token)]);
  for (const id of [project, secondProject])
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'research')",
      [id, workspace, owner.id]);
  const grant = () => db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, actor.id]);
  const revoke = () => db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, actor.id]);
  await grant();

  const denied = new Set<string>();
  const cancelled = new Set<string>();
  const calls: AgentRequest[] = [];
  const providers = new Map<string, string>();
  const operations = new Map<string, AgentHost['execute']>();
  const receipts = new Map<string, AgentHost['lookup']>();
  const host: AgentHost = {
    async pin({ task }) {
      return {
        idempotent: task.tool !== 'nonrepeatable', external: ['remote', 'nonrepeatable'].includes(task.tool ?? ''),
        ...task.provider_id && { provider_revision_id: providers.get(task.provider_id) ?? randomUUID() },
      };
    },
    async authorize(request) {
      if (denied.has(request.task.key)) throw new HttpError(403, 'access_changed', 'grant revoked');
    },
    async execute(request) {
      calls.push(request);
      const operation = operations.get(request.task.key);
      return operation ? operation(request) : success(request.task.key);
    },
    canLookup(task) { return task.tool !== 'one-shot'; },
    async lookup(request) {
      const lookup = receipts.get(request.task.key);
      return lookup ? lookup(request) : { status: 'unknown' };
    },
    async cancel(request) { cancelled.add(request.run_id); },
    async record(client, request, report) {
      await client.query('INSERT INTO agent_test_receipts(id,status) VALUES($1,$2)', [request.run_id, report.status]);
    },
    async publish(client, request, report) {
      if (!report.output) return report.result;
      const data = Buffer.from(report.output);
      const sha256 = digest(data);
      const version = await beginVersion(client, request.user_id, {
        project_id: request.project_id, kind: 'text', artifact_id: null, expected_version_id: null,
        input_version_ids: request.task.input_version_ids ?? [],
      }, { byte_size: data.length, sha256 }, { run: request.run_id });
      await insertChunk(client, version.id, 0, sha256, data);
      await seal(client, version);
      return { ...report.result, artifact_id: version.artifact_id, version_id: version.id };
    },
  };

  await app.register(cookie);
  registerPrivateCachePolicy(app);
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send({ error: { code: error.code } });
    throw error;
  });
  await registerAuth(app);
  await registerAgentGroups(app, host);
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const path = '/projects/' + project + '/agent-groups';
  const session = (token: string) => ({ cookie: 'ferae_session=' + token });
  async function http(
    route: string, body?: unknown, status = 200, token: string = first, key: string = randomUUID(),
  ) {
    const response = await fetch(url + '/api/v1' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...session(token), origin: config.publicOrigin,
        ...body !== undefined && { 'content-type': 'application/json', 'idempotency-key': key },
      },
      ...body !== undefined && { body: JSON.stringify(body) },
    });
    const result = await response.json();
    assert.equal(response.status, status, route + ' ' + JSON.stringify(result).slice(0, 300));
    return result;
  }
  const post = async (tasks: TaskSpec[], options: Record<string, unknown> = {}, key: string = randomUUID()) =>
    await http(path, { goal: 'test', tasks, ...options }, 202, first, key) as AgentGroup;
  const get = async (id: string, token = first as string) => await http('/agent-groups/' + id, undefined, 200, token) as AgentGroup;
  const action = async (group: AgentGroup, body: Omit<AgentAction, 'revision'>, status = 200) =>
    await http('/agent-groups/' + group.id + '/actions', { revision: group.revision, ...body }, status) as AgentGroup;
  const getEvents = (id: string, token = first, cursor = '0') =>
    fetch(url + '/api/v1/agent-groups/' + id + '/events?cursor=0', {
      headers: { ...session(token), 'last-event-id': cursor }, signal: AbortSignal.timeout(15_000),
    });
  const step = async () => assert.ok(await processAgentTask(host));
  const transitionError = { code: '23514', constraint: 'agent_job_transition' };
  const legacyRetry = (id: string) => db.query(`UPDATE research_jobs SET status='queued',cancel_requested=false,
    lease_owner=NULL,lease_until=NULL,error=NULL,error_code=NULL,result=NULL,available_at=now(),updated_at=now()
    WHERE id=$1 AND status IN ('failed','cancelled','waiting_authorization')`, [id]);

  await t.test('a pre-platform jobs handler cannot cancel or requeue a private agent on its own', async () => {
    const pending = await post([task('guarded', { approval: true })]);
    const job = pending.tasks[0].run_id;
    // This is a late failure at COMMIT. Even a second write in the legacy
    // transaction must roll back, leaving the real action receipt unspent.
    await assert.rejects(transaction(async client => {
      const update = await client.query(`UPDATE research_jobs SET status='cancelled',cancel_requested=true,
        lease_owner=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 AND status='queued'`, [job]);
      assert.equal(update.rowCount, 1);
      await client.query("UPDATE agent_groups SET goal='should roll back' WHERE id=$1", [pending.id]);
    }), transitionError);
    assert.deepEqual(await get(pending.id), pending);
    const cancelled = await action(pending, { action: 'cancel', task_key: 'guarded' });
    assert.equal(cancelled.status, 'cancelled');
    await assert.rejects(legacyRetry(job), transitionError);
    assert.deepEqual(await get(pending.id), cancelled);
    assert.deepEqual((await db.query('SELECT status,cancel_requested FROM research_jobs WHERE id=$1', [job])).rows,
      [{ status: 'cancelled', cancel_requested: true }]);
    assert.equal(await processAgentTask(host), false);
  });

  await t.test('idempotent admission, cross-client controls and private event replay', async () => {
    const key = randomUUID();
    const input = [task('approval', { approval: true })];
    const [a, b] = await Promise.all([post(input, {}, key), post(input, {}, key)]);
    assert.equal(a.id, b.id);
    assert.equal(a.status, 'waiting_approval');
    await http(path, { goal: 'different', tasks: input }, 409, first, key);
    assert.equal(await processAgentTask(host), false);
    await http('/agent-groups/' + a.id, undefined, 404, other);
    await http('/agent-groups/' + a.id + '/history', undefined, 404, other);
    await assert.rejects(readAgentRun(owner, a.tasks[0].run_id), { code: 'agent_group_not_found' });
    const paused = await action(a, { action: 'pause' });
    assert.equal(paused.status, 'paused');
    const repeated = await action(a, { action: 'pause' });
    assert.equal(repeated.revision, paused.revision);
    await action(a, { action: 'cancel' }, 409);
    const adjusted = await action(paused, { action: 'amend', task_key: 'approval', goal: 'Edit the goal' });
    const approved = await action(adjusted, { action: 'approve', task_key: 'approval' });
    assert.equal(await processAgentTask(host), false);
    await action(approved, { action: 'resume' });
    await step();
    const result = await get(a.id, next);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.tasks[0].goal, 'Edit the goal');
    const snapshot = await readAgentRun(actor, result.tasks[0].run_id);
    assert.equal(snapshot.group_id, a.id);
    const history = await http('/agent-groups/' + a.id + '/history?cursor=' + a.event_cursor) as { items: AgentEvent[] };
    const events = await getEvents(a.id, next, a.event_cursor);
    assert.match(events.headers.get('cache-control')!, /no-store/);
    const sse = await events.text();
    assert.match(sse, /event: complete/);
    assert.doesNotMatch(sse, /Edit the goal/);
    assert.deepEqual([...sse.matchAll(/^id: (\d+)$/gm)].map(m => m[1]), history.items.map(e => e.cursor));
    assert.equal(history.items.at(-1)!.cursor, result.event_cursor);
    await http('/agent-groups/' + a.id + '/history?cursor=9999999999999999999', undefined, 400);
    assert.deepEqual((await http(path, undefined, 200, other) as { items: unknown[] }).items, []);
  });

  await t.test('an unresponsive cancellation does not occupy the only worker dispatch slot on restart', async () => {
    const key = 'cancel-offline';
    operations.set(key, async () => ({ status: 'unknown' }));
    const group = await post([task(key, { tool: 'remote' }), task('after-cancel')], { max_concurrency: 1 });
    await step();
    assert.equal(await processAgentTask(host), false);
    await action(group, { action: 'cancel', task_key: key });
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    let timedOut = false;
    operations.set('after-cancel', async () => {
      await started.promise;
      release.resolve();
      return success('available');
    });
    const stop = startAgentWorker({
      ...host,
      async cancel(request) {
        if (request.run_id !== group.tasks[0].run_id) return;
        started.resolve();
        await release.promise;
        timedOut = request.signal.aborted;
        finished.resolve();
      },
    }, { concurrency: 1, pollMs: 20 });
    try {
      const state = await until(() => get(group.id), item => item.status === 'partial');
      await finished.promise;
      assert.equal(timedOut, false);
      assert.equal(state.tasks[0].status, 'cancelled');
      assert.equal(state.tasks[1].status, 'succeeded');
      assert.equal(state.charged.tool_calls, 2);
    } finally {
      release.resolve();
      await stop();
    }
  });

  await t.test('two worker loops overlap real Python and Node processes and respect both ordering and context edges', async () => {
    const ready = Promise.withResolvers<void>();
    const intervals = new Map<string, [number, number]>();
    const start = new Map<string, number>();
    const execute: AgentHost['execute'] = async request => {
      const name = request.task.key;
      const python = name === 'python';
      const command = python ? 'python3' : process.execPath;
      const args = python
        ? ['-I', '-c', 'import time;print(time.time_ns()//1000000,flush=True);input();print(sum(range(10000)),time.time_ns()//1000000)']
        : ['-e', "console.log(Date.now());process.stdin.once('data',()=>console.log(9999*10000/2,Date.now()))"];
      const child = spawn(command, args, { signal: request.signal, timeout: 10_000 });
      const done = once(child, 'close');
      const [data] = await once(child.stdout, 'data');
      start.set(name, Number(data));
      if (start.size === 2) ready.resolve();
      await ready.promise;
      await delay(20, undefined, { signal: request.signal });
      const reply = once(child.stdout, 'data');
      child.stdin.end('go\n');
      const [chunk] = await reply;
      const [sum, end] = String(chunk).trim().split(' ').map(Number);
      assert.equal((await done)[0], 0);
      assert.equal(sum, 49995000);
      intervals.set(name, [start.get(name)!, end]);
      return { ...success(name), output: Buffer.from(String(sum)), execution: { exit_code: 0 } };
    };
    operations.set('python', execute);
    operations.set('node', execute);
    const group = await post([
      task('python', { context: 'only python' }), task('node', { context: 'only node' }),
      task('ordered', { depends_on: ['python', 'node'], share_from: ['python'] }),
      task('isolated', { depends_on: ['ordered'] }),
    ], { max_concurrency: 2 });
    const stops = [startAgentWorker(host, { pollMs: 25 }), startAgentWorker(host, { pollMs: 25 })];
    try {
      const completed = await until(() => get(group.id), g => g.status !== 'running');
      assert.equal(completed.status, 'succeeded');
      const [python, node, ordered] = completed.tasks;
      assert.ok(python.result?.version_id && node.result?.version_id);
      const [a, b] = [intervals.get('python')!, intervals.get('node')!];
      const overlap = Math.min(a[1], b[1]) - Math.max(a[0], b[0]);
      assert.ok(overlap > 0, 'processes did not overlap');
      t.diagnostic('Python and Node overlap in ms: ' + overlap);
      assert.ok(Date.parse(ordered.started_at!) >= Math.max(Date.parse(python.finished_at!), Date.parse(node.finished_at!)));
      const received = calls.find(c => c.task.key === 'ordered')!;
      assert.deepEqual(received.upstream, [{ key: 'python', result: python.result }]);
      assert.doesNotMatch(JSON.stringify(received), /only node|only python/);
      assert.deepEqual(calls.find(c => c.task.key === 'isolated')!.upstream, []);
      assert.equal(completed.charged.tool_calls, 4);
      assert.equal((await db.query('SELECT 1 FROM agent_test_receipts')).rowCount, 2);
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=ANY($1::uuid[])',
        [[python.run_id, node.run_id]])).rowCount, 2);
      const foreign = await transaction(async client => {
        const data = Buffer.from('private'), sha256 = digest(data);
        const draft = await beginVersion(client, owner.id, {
          project_id: secondProject, input_version_ids: [], expected_version_id: null, artifact_id: null, kind: 'text',
        }, { byte_size: data.length, sha256 }, { key: randomUUID(), hash: sha256 });
        await insertChunk(client, draft.id, 0, sha256, data);
        return seal(client, draft);
      });
      await http(path, { goal: 'wrong project', tasks: [task('foreign', { input_version_ids: [foreign.id] })] }, 404);
    } finally { await Promise.all(stops.map(stop => stop())); }
  });

  await t.test('dynamic delegation pins separate providers and transfers only approved output', async () => {
    const provider = randomUUID(), anotherProvider = randomUUID();
    providers.set(provider, randomUUID());
    providers.set(anotherProvider, randomUUID());
    const meter = { model_calls: 1, input_tokens: 55, output_tokens: 20 };
    const planner: TaskSpec = { key: 'coordinator', kind: 'plan', provider_id: provider, goal: 'plan' };
    const agents: TaskSpec[] = [
      { key: 'draft', kind: 'model', goal: 'draft', provider_id: anotherProvider, context: 'private instruction' },
      { key: 'review', kind: 'summary', goal: 'review', depends_on: ['draft'], share_from: ['draft'], approval: true },
    ];
    operations.set('coordinator', async request => {
      assert.doesNotMatch(JSON.stringify(request.agents), /private instruction|provider_id/);
      return { status: 'succeeded', result: { text: 'plan ready' }, usage: meter,
        proposals: [{ key: 'draft', goal: 'write chapter one' }, { key: 'review', goal: 'check', share_from: ['draft'] }] };
    });
    operations.set('draft', async request => {
      assert.equal(request.pin.provider_revision_id, providers.get(anotherProvider));
      assert.deepEqual(request.upstream, []);
      return { status: 'succeeded', result: { text: 'selected passage' }, usage: meter };
    });
    operations.set('review', async request => {
      assert.deepEqual(request.upstream, [{ key: 'draft', result: { text: 'selected passage' } }]);
      return success('review complete');
    });
    const group = await post([planner], { mode: 'dynamic', agents });
    await step();
    let current = await get(group.id);
    assert.equal(current.tasks.length, 3);
    assert.equal(current.tasks[0].provider_revision_id, providers.get(provider));
    assert.equal(current.tasks[1].goal, 'write chapter one');
    assert.equal(current.tasks[2].status, 'pending');
    await step();
    current = await get(group.id);
    assert.equal(current.status, 'waiting_approval');
    assert.equal(current.charged.model_calls, 2);
    assert.equal(current.charged.input_tokens, 110);
    assert.equal(current.charged.output_tokens, 40);
    await action(current, { action: 'approve', task_key: 'review' });
    await step();
    current = await get(group.id);
    assert.equal(current.status, 'succeeded');
    assert.equal(current.tasks[2].result?.text, 'review complete');
    await action(current, { action: 'add', task: task('followup', { depends_on: ['review'], share_from: ['review'] }) });
    await step();
    assert.equal((await get(group.id)).tasks[3].status, 'succeeded');

    operations.set('coordinator', async () => ({ status: 'succeeded', result: {}, usage: meter,
      proposals: [{ key: 'draft', goal: 'steal', share_from: ['review'], depends_on: ['review'] }] }));
    const refused = await post([planner], { mode: 'dynamic', agents });
    await step();
    const result = await get(refused.id);
    assert.equal(result.status, 'failed');
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].error_code, 'delegation_forbidden');
  });

  await t.test('an omitted summary input rolls back the whole dispatch without inheriting a template grant', async () => {
    const source = task('summary-source');
    const summary: TaskSpec = { key: 'digest', kind: 'summary', goal: 'summarize', depends_on: [source.key] };
    const denied = await http(path, { goal: 'missing input', tasks: [source, summary] }, 400) as { error: { code: string } };
    assert.equal(denied.error.code, 'summary_input_required');
    const planner: TaskSpec = { key: 'plan-summary', kind: 'plan', goal: 'coordinate', provider_id: randomUUID() };
    operations.set(planner.key, async () => ({
      status: 'succeeded', result: {}, usage: { model_calls: 1, input_tokens: 5, output_tokens: 8 },
      proposals: [{ key: source.key, goal: 'execute' }, { key: summary.key, goal: summary.goal }],
    }));
    const group = await post([planner], { mode: 'dynamic', agents: [source, { ...summary, share_from: [source.key] }] });
    await step();
    const failed = await get(group.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.tasks.length, 1);
    assert.equal(failed.tasks[0].error_code, 'summary_input_required');
    assert.equal(failed.charged.model_calls, 1);
    assert.equal(await processAgentTask(host), false);
    assert.ok(!calls.some(call => call.task.key === source.key));
  });

  await t.test('failed branches retain completed siblings, pause before dispatch and retry exactly one branch', async () => {
    let attempts = 0;
    operations.set('flaky', async () => {
      if (++attempts === 1) return { status: 'failed', error_code: 'busy', execution: { exit_code: 17 } };
      return success('ok');
    });
    const group = await post([
      task('flaky'), task('independent'), task('blocked', { depends_on: ['flaky'] }),
    ]);
    const paused = await action(group, { action: 'pause', task_key: 'independent' });
    await step();
    assert.equal((await get(group.id)).tasks[2].status, 'blocked');
    assert.equal((await db.query('SELECT status FROM agent_test_receipts WHERE id=$1', [group.tasks[0].run_id])).rows[0].status, 'failed');
    await action(paused, { action: 'resume', task_key: 'independent' });
    await step();
    const partial = await get(group.id);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.tasks[1].status, 'succeeded');
    await assert.rejects(legacyRetry(group.tasks[0].run_id), transitionError);
    assert.deepEqual(await get(group.id), partial);
    const body = { action: 'retry' as const, task_key: 'flaky' };
    const retry = await action(partial, body);
    assert.equal((await action(partial, body)).revision, retry.revision);
    await step();
    await step();
    const final = await get(group.id);
    assert.equal(final.status, 'succeeded');
    assert.equal(final.tasks[0].attempts, 2);
    assert.equal(final.tasks[0].run_id, group.tasks[0].run_id);
    assert.equal(final.tasks[1].attempts, 1);
    assert.equal(final.tasks[2].attempts, 1);
    assert.equal(final.charged.tool_calls, 4);
  });

  await t.test('atomic reservations cap simultaneous dispatch, subgroup and whole-group spending', async () => {
    const group = await post([task('cap-a'), task('cap-b'), task('cap-c')], { max_concurrency: 1, budget: { tool_calls: 2 } });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    operations.set('cap-a', async () => {
      started.resolve();
      await release.promise;
      return success('first');
    });
    const working = step();
    await started.promise;
    try {
      assert.deepEqual(await Promise.all([processAgentTask(host), processAgentTask(host)]), [false, false]);
      assert.equal((await get(group.id)).charged.tool_calls, 1);
    } finally {
      release.resolve();
      await working;
    }
    await step();
    await step();
    const final = await get(group.id);
    assert.equal(final.status, 'partial');
    assert.equal(final.charged.tool_calls, 2);
    assert.equal(final.tasks[2].error_code, 'budget_exhausted');
    assert.equal(final.tasks[2].attempts, 0);

    const taskCap = await post([task('cap-task', { budget: { tool_calls: 0 } })]);
    await step();
    const capped = await get(taskCap.id);
    assert.equal(capped.tasks[0].error_code, 'budget_exhausted');
    for (const [current, key] of [[final, 'cap-c'], [capped, 'cap-task']] as const) {
      const node = current.tasks.find(item => item.key === key)!;
      assert.equal(node.attempts, 0);
      for (const scope of [{ task_key: key }, {}]) {
        const denied = await http('/agent-groups/' + current.id + '/actions',
          { revision: current.revision, action: 'retry', ...scope }, 409) as { error: { code: string } };
        assert.equal(denied.error.code, 'budget_exhausted');
        assert.deepEqual(await get(current.id), current);
      }
      assert.equal(node.retry_blocked_by, 'budget_exhausted');
    }
    assert.equal(await processAgentTask(host), false);
    assert.ok(!calls.some(c => c.task.key === 'cap-c' || c.task.key === 'cap-task'));
    operations.set('excess', async () => ({
      ...success('untrusted usage'), output: Buffer.from('must roll back'), usage: { tool_calls: 2 },
    }));
    const excess = await post([task('excess')]);
    await step();
    assert.equal((await get(excess.id)).tasks[0].error_code, 'budget_exhausted');
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [excess.tasks[0].run_id])).rowCount, 0);
  });

  await t.test('an unissued call remains retryable while a sibling temporarily holds the last call', async () => {
    const retry = 'retry-refund', holder = 'holding';
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let attempts = 0;
    operations.set(retry, async () => ++attempts === 1
      ? { status: 'failed', error_code: 'budget_exhausted', usage: { tool_calls: 0 } } : success('retried'));
    operations.set(holder, async () => {
      started.resolve();
      await release.promise;
      return { status: 'failed', error_code: 'not_sent', usage: { tool_calls: 0 } };
    });
    const group = await post([task(retry), task(holder)], { budget: { tool_calls: 1 }, max_concurrency: 2 });
    await step();
    const held = step();
    await started.promise;
    try {
      const state = await get(group.id);
      assert.equal(state.charged.tool_calls, 1);
      assert.equal(state.tasks[0].charged.tool_calls, 0);
      assert.equal(state.tasks[0].retry_blocked_by, undefined);
      const queued = await action(state, { action: 'retry', task_key: retry });
      assert.equal(queued.revision, state.revision + 1);
      await step();
      assert.equal((await get(group.id)).tasks[0].status, 'ready');
      assert.equal(attempts, 1);
    } finally {
      release.resolve();
      await held;
    }
    await step();
    const done = await get(group.id);
    assert.equal(done.tasks[0].result?.text, 'retried');
    assert.equal(done.tasks[1].retry_blocked_by, 'budget_exhausted');
    assert.equal(done.charged.tool_calls, 1);
    assert.equal(attempts, 2);
  });

  await t.test('cancellation fences a late result and drains only the requested external operation', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    operations.set('cancel-late', async () => {
      started.resolve();
      await release.promise;
      return { ...success('late'), output: Buffer.from('must not be sealed') };
    });
    const group = await post([task('cancel-late', { tool: 'remote' }), task('not-cancelled')]);
    const working = step();
    await started.promise;
    try { await action(group, { action: 'cancel', task_key: 'cancel-late' }); }
    finally { release.resolve(); await working; }
    const stop = startAgentWorker(host, { pollMs: 20 });
    try {
      const current = await until(() => get(group.id), state => state.status === 'partial');
      assert.equal(current.tasks[0].status, 'cancelled');
      assert.equal(current.tasks[1].status, 'succeeded');
      assert.ok(cancelled.has(group.tasks[0].run_id));
      assert.ok(!cancelled.has(group.tasks[1].run_id));
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [group.tasks[0].run_id])).rowCount, 0);
    } finally { await stop(); }
    const waiting = await post([task('first-cancel', { approval: true }), task('second-cancel')]);
    const closed = await action(waiting, { action: 'cancel' });
    assert.ok(closed.tasks.every(item => item.status === 'cancelled'));
    assert.equal(await processAgentTask(host), false);
    await action(closed, { action: 'retry' }, 409);
  });

  await t.test('unknown outcomes use lookup only unless both idempotency and an explicit missing receipt allow replay', async () => {
    let submitted = 0, lookedUp = 0;
    operations.set('remote', async () => { submitted++; throw new Error('connection reset, private detail'); });
    receipts.set('remote', async () => { lookedUp++; return { status: 'missing' }; });
    const group = await post([task('remote', { tool: 'nonrepeatable' })]);
    await step();
    let unknown = await get(group.id);
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.tasks[0].error_code, 'outcome_unknown');
    assert.equal(unknown.tasks[0].reconciliation?.mode, 'lookup');
    assert.ok(Date.parse(unknown.tasks[0].reconciliation!.expires_at!) > Date.now());
    assert.doesNotMatch(JSON.stringify(unknown), /private detail/);
    unknown = await action(unknown, { action: 'retry', task_key: 'remote' });
    await step();
    assert.equal(submitted, 1);
    assert.equal(lookedUp, 1);
    assert.equal((await get(group.id)).status, 'unknown');
    receipts.set('remote', async request => {
      assert.equal(request.run_id, group.tasks[0].run_id);
      return { ...success('one receipt'), output: Buffer.from('published only once') };
    });
    await action(unknown, { action: 'retry' });
    await step();
    assert.equal((await get(group.id)).status, 'succeeded');
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [group.tasks[0].run_id])).rowCount, 1);
    assert.equal(submitted, 1);

    let count = 0;
    operations.set('idempotent', async request => {
      assert.equal(request.run_id, replay.tasks[0].run_id);
      return ++count === 1 ? { status: 'unknown' } : success('replayed');
    });
    receipts.set('idempotent', async () => ({ status: 'missing' }));
    const replay = await post([task('idempotent', { tool: 'remote' })]);
    await step();
    assert.equal((await get(replay.id)).tasks[0].reconciliation?.mode, 'lookup_or_replay');
    await action(await get(replay.id), { action: 'retry' });
    await step();
    const completed = await get(replay.id);
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.tasks[0].attempts, 2);
    assert.equal(completed.charged.tool_calls, 1);
  });

  await t.test('one-shot tools cannot use a different adapter’s lookup or manufacture a missing receipt', async () => {
    const key = 'one-shot-local';
    let lookedUp = false;
    operations.set(key, async () => ({ status: 'running' }));
    receipts.set(key, async () => { lookedUp = true; return { status: 'missing' }; });
    const group = await post([task(key, { tool: 'one-shot' })]);
    await step();
    const pending = await get(group.id);
    assert.equal(pending.status, 'unknown');
    assert.deepEqual(pending.tasks[0].reconciliation, { mode: 'unavailable' });
    await db.query('UPDATE research_jobs SET available_at=clock_timestamp() WHERE id=$1', [pending.tasks[0].run_id]);
    assert.equal(await processAgentTask(host), false);
    await action(pending, { action: 'retry' }, 409);
    assert.equal((await get(group.id)).revision, pending.revision);
    assert.equal(lookedUp, false);
    assert.equal(calls.filter(call => call.task.key === key).length, 1);
    await action(pending, { action: 'cancel' });
  });

  await t.test('a worker process dies after remote execution and a new process recovers the existing receipt', async () => {
    const group = await post([task('lost-ack', { tool: 'nonrepeatable' })]);
    const id = group.tasks[0].run_id;
    const requests: string[] = [];
    const service = createServer((request, reply) => {
      requests.push(request.method + ' ' + request.url);
      reply.setHeader('content-type', 'application/json');
      reply.end(JSON.stringify(success('confirmed')));
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    const address = service.address();
    assert.ok(address && typeof address === 'object');
    const run = async (expected: number) => {
      const child = spawn(process.execPath, [
        '--import', 'tsx', fileURLToPath(new URL('./platform-orchestration-worker.ts', import.meta.url)),
      ], {
        timeout: 15_000, stdio: 'inherit',
        env: {
          PATH: process.env.PATH, NODE_ENV: 'test', FERAE_INTEGRATION_TESTS: '1', DATABASE_URL: isolated.href,
          DATA_DIR: directory, FERAE_AGENT_TEST_ORIGIN: 'http://127.0.0.1:' + address.port,
        },
      });
      const [code] = await once(child, 'close');
      assert.equal(code, expected);
    };
    try {
      await run(75);
      assert.equal((await get(group.id)).tasks[0].status, 'running');
      // Advance only this crashed worker's lease boundary, not any production timeout.
      await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
      await run(0);
      const result = await get(group.id, next);
      assert.equal(result.status, 'succeeded');
      assert.equal(result.tasks[0].attempts, 1);
      assert.equal(result.tasks[0].result?.text, 'confirmed');
      assert.deepEqual(requests, ['POST /' + id, 'GET /' + id]);
      const attempts = await db.query('SELECT status FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt', [id]);
      assert.deepEqual(attempts.rows.map(row => row.status), ['lease_expired', 'succeeded']);
      assert.equal((await db.query('SELECT 1 FROM task_steps WHERE job_id=$1', [id])).rowCount, 1);
    } finally {
      service.close();
      await once(service, 'close');
    }
  });

  await t.test('a displaced worker cannot overwrite the replacement result, even if it returns late', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let attempts = 0;
    operations.set('takeover', async () => {
      if (++attempts === 1) {
        started.resolve();
        await release.promise;
        return { ...success('old'), output: Buffer.from('old') };
      }
      return { ...success('new'), output: Buffer.from('new') };
    });
    const group = await post([task('takeover')]);
    const old = step();
    await started.promise;
    try {
      await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
        [group.tasks[0].run_id]);
      await step();
    } finally { release.resolve(); await old; }
    const result = await get(group.id);
    assert.equal(result.tasks[0].result?.text, 'new');
    const versions = await db.query('SELECT sha256 FROM work_versions WHERE run_id=$1', [group.tasks[0].run_id]);
    assert.deepEqual(versions.rows, [{ sha256: digest('new') }]);
  });

  async function createSource() {
    const doc = randomUUID(), rev = randomUUID();
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'paper','markdown')",
      [doc, workspace, owner.id]);
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
      VALUES($1,$2,$3,'source.md','text/markdown','unused',4)`, [rev, doc, digest('data')]);
    await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [rev, doc]);
    await db.query("INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count) VALUES($1,'v1','pin',1)", [rev]);
    const addLink = () => db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, doc]);
    return { doc, rev, addLink };
  }

  await t.test('current document links and index pins gate downstream result use, publication and private reads', async () => {
    const { doc, rev, addLink } = await createSource();
    await http(path, { goal: 'unlinked', tasks: [task('source', { document_ids: [doc] })] }, 403);
    await addLink();
    const group = await post([
      task('source', { document_ids: [doc] }),
      task('reader', { depends_on: ['source'], share_from: ['source'] }),
    ]);
    await step();
    const source = calls.find(c => c.task.key === 'source')!;
    assert.deepEqual(source.pin.sources, [{ document_id: doc, revision_id: rev, fingerprint: 'pin' }]);
    await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, doc]);
    await step();
    assert.ok(!calls.some(c => c.task.key === 'reader'));
    await http('/agent-groups/' + group.id, undefined, 403);
    await addLink();
    const refused = await get(group.id);
    assert.equal(refused.tasks[1].error_code, 'access_changed');
    await action(refused, { action: 'retry', task_key: 'reader' });
    operations.set('reader', async () => {
      await db.query("UPDATE document_indexes SET fingerprint='changed' WHERE revision_id=$1", [rev]);
      return { ...success('stale'), output: Buffer.from('discard') };
    });
    await step();
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [refused.tasks[1].run_id])).rowCount, 0);
    await assert.rejects(readAgentRun(actor, refused.tasks[0].run_id), { code: 'access_changed' });
  });

  await t.test('plugin revocation between dispatch and completion suppresses diagnostics, files and late output', async () => {
    const key = 'revoked-plugin';
    operations.set(key, async () => {
      denied.add(key);
      return { ...success('revoked'), output: Buffer.from('lost'), execution: { exit_code: 0 } };
    });
    const group = await post([task(key, { tool: 'remote', installation_id: randomUUID() })]);
    await step();
    const failed = (await get(group.id)).tasks[0];
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error_code, 'access_changed');
    assert.equal(failed.result, null);
    assert.equal((await db.query('SELECT 1 FROM agent_test_receipts WHERE id=$1', [failed.run_id])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [failed.run_id])).rowCount, 0);
    await http(path, { goal: 'retry', tasks: [task(key, { tool: 'remote' })] }, 403);
  });

  await t.test('two clients replay approve, amend and retry without reviving stale approval or submitting twice', async () => {
    const key = 'once';
    let attempts = 0;
    operations.set(key, async request => {
      assert.equal(request.task.goal, 'revised goal');
      if (++attempts === 1) return { status: 'failed', error_code: 'busy' };
      return { ...success('done'), output: Buffer.from('single output') };
    });
    const group = await post([task(key, { approval: true })]);
    const route = '/agent-groups/' + group.id + '/actions';
    const sendTwice = async (state: AgentGroup, body: Omit<AgentAction, 'revision'>) => {
      const replies = await Promise.all([first, next].map(async token =>
        await http(route, { revision: state.revision, ...body }, 200, token) as AgentGroup));
      assert.deepEqual(replies.map(r => r.revision), [state.revision + 1, state.revision + 1]);
      return replies[0];
    };
    const approve = { action: 'approve' as const, task_key: key };
    const amend = { action: 'amend' as const, task_key: key, goal: 'revised goal' };
    const retry = { action: 'retry' as const, task_key: key };
    const approved = await sendTwice(group, approve);
    const revised = await sendTwice(approved, amend);
    await action(approved, { ...amend, goal: 'stale' }, 409);
    assert.equal((await action(group, approve)).tasks[0].status, 'waiting_approval');
    assert.equal(await processAgentTask(host), false);
    await sendTwice(revised, approve);
    await step();
    const failed = await get(group.id);
    assert.equal(failed.status, 'failed');
    const retried = await sendTwice(failed, retry);
    assert.deepEqual((await Promise.all([processAgentTask(host), processAgentTask(host)])).sort(), [false, true]);
    for (const snapshot of [await action(approved, amend), await action(failed, retry)]) {
      assert.equal(snapshot.status, 'succeeded');
      assert.equal(snapshot.revision, retried.revision);
    }
    assert.equal(attempts, 2);
    assert.equal((await db.query('SELECT 1 FROM agent_events WHERE group_id=$1 AND request_hash IS NOT NULL', [group.id])).rowCount, 4);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [group.tasks[0].run_id])).rowCount, 1);
  });

  await t.test('one revoked grant rolls back its dispatch and cannot strand authorized siblings', async () => {
    const group = await post([task('still-authorized'), task('lost-grant'), task('also-authorized')]);
    denied.add('lost-grant');
    const stop = startAgentWorker(host, { concurrency: 3 });
    try {
      const result = await until(() => get(group.id), item => item.status !== 'running');
      assert.equal(result.status, 'partial');
      assert.deepEqual(result.tasks.map(item => item.attempts), [1, 0, 1]);
      assert.equal(result.tasks[1].error_code, 'access_changed');
      assert.ok(!calls.some(call => call.task.key === 'lost-grant'));
      assert.equal(result.charged.tool_calls, 2);
      assert.equal((await db.query('SELECT 1 FROM task_steps WHERE job_id=ANY($1::uuid[])',
        [group.tasks.map(item => item.run_id)])).rowCount, 2);
    } finally { await stop(); }
  });

  await t.test('a sibling waiting for approval does not suppress lookup of a requested receipt', async () => {
    const key = 'lookup-first';
    operations.set(key, async () => ({ status: 'unknown' }));
    receipts.set(key, async () => success('matched'));
    const group = await post([task(key, { tool: 'nonrepeatable' }), task('needs-approval', { approval: true })]);
    try {
      await step();
      const unknown = await get(group.id);
      assert.equal(unknown.tasks[0].status, 'unknown');
      await action(unknown, { action: 'retry', task_key: key });
      await step();
      const result = await get(group.id);
      assert.equal(result.tasks[0].result?.text, 'matched');
      assert.equal(result.tasks[1].status, 'waiting_approval');
      assert.equal(result.status, 'waiting_approval');
      assert.equal(calls.filter(call => call.task.key === key).length, 1);
    } finally { await action(await get(group.id), { action: 'cancel' }); }
  });

  await t.test('a held reservation postpones a sibling until reconciliation releases the remaining budget', async () => {
    const key = 'held';
    operations.set(key, async () => ({ status: 'unknown' }));
    receipts.set(key, async () => ({ status: 'missing' }));
    const group = await post([task(key, { tool: 'nonrepeatable' }), task('use-refund')],
      { budget: { wall_seconds: 60 }, max_concurrency: 2 });
    const retry = { action: 'retry' as const, task_key: key };
    try {
      await step();
      await action(await get(group.id), retry);
      await step();
      await step();
      const held = await get(group.id);
      assert.equal(held.charged.wall_seconds, 60);
      assert.equal(held.status, 'unknown');
      assert.equal(held.tasks[1].status, 'ready');
      assert.equal(held.tasks[1].attempts, 0);
      receipts.set(key, async () => success('recovered'));
      await action(held, retry);
      await step();
      await until(() => processAgentTask(host), Boolean);
      const completed = await get(group.id);
      assert.equal(completed.status, 'succeeded');
      assert.equal(completed.charged.tool_calls, 2);
      assert.equal(completed.tasks[0].attempts, 1);
    } finally {
      const state = await get(group.id);
      if (state.tasks.some(item => ['unknown', 'ready'].includes(item.status))) await action(state, { action: 'cancel' });
    }
  });

  await t.test('live SSE stops on session or project revocation and the worker cannot commit a result', async () => {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    operations.set('revoked', async request => {
      started.resolve();
      await release.promise;
      request.signal.throwIfAborted();
      return { ...success('late'), output: Buffer.from('late') };
    });
    const group = await post([task('revoked')]);
    const sessionEvents = await getEvents(group.id, next, group.event_cursor);
    await db.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE token_hash=$1', [hashToken(next)]);
    assert.match(await sessionEvents.text(), /access_changed/);
    const projectEvents = await getEvents(group.id, first, group.event_cursor);
    const worker = step();
    await started.promise;
    try {
      await revoke();
      assert.match(await projectEvents.text(), /access_changed/);
      await http('/agent-groups/' + group.id, undefined, 404);
      await http('/agent-groups/' + group.id + '/history', undefined, 404);
      await assert.rejects(readAgentRun(actor, group.tasks[0].run_id), { code: 'agent_group_not_found' });
    } finally {
      release.resolve();
      await worker;
      await grant();
    }
    const result = (await get(group.id)).tasks[0];
    assert.equal(result.status, 'failed');
    assert.equal(result.error_code, 'access_changed');
    assert.equal(result.result, null);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [result.run_id])).rowCount, 0);
  });

  await t.test('explicit preflight refusal does not consume the only model turn, while unknown telemetry remains charged', async () => {
    let attempts = 0;
    const model: TaskSpec = { key: 'preflight', kind: 'model', goal: 'try', provider_id: randomUUID() };
    operations.set('preflight', async () => {
      if (++attempts === 1) return { status: 'failed', usage: { model_calls: 0 }, error_code: 'not_sent' };
      return { status: 'succeeded', result: { text: 'verified' },
        usage: { model_calls: 1, input_tokens: 10, output_tokens: 12 } };
    });
    const group = await post([model], { budget: { model_calls: 1, input_tokens: 10, output_tokens: 12 } });
    await step();
    const refused = await get(group.id);
    assert.equal(refused.charged.model_calls, 0);
    assert.equal(refused.tasks[0].retry_blocked_by, undefined);
    assert.equal(refused.charged.input_tokens, 0);
    assert.equal(refused.charged.output_tokens, 0);
    await action(refused, { action: 'retry' });
    await step();
    assert.equal((await get(group.id)).status, 'succeeded');
    assert.equal((await get(group.id)).charged.model_calls, 1);
  });

  await t.test('history pagination and SSE replay never skip or duplicate events', async () => {
    const group = await post([task('events', { approval: true })]);
    const items = Array.from({ length: 205 }, (_, i) => i + 1);
    await transaction(async client => {
      await client.query(`INSERT INTO agent_events(group_id,cursor,kind)
        SELECT $1,$2::bigint+n,'checkpoint' FROM unnest($3::bigint[]) AS n`,
      [group.id, group.event_cursor, items]);
      await client.query('UPDATE agent_groups SET event_cursor=event_cursor+205 WHERE id=$1', [group.id]);
    });
    const stopped = await action(group, { action: 'cancel' });
    const page = (cursor: string) => http('/agent-groups/' + group.id + '/history?cursor=' + cursor) as Promise<{
      items: AgentEvent[]; has_more: boolean;
    }>;
    const firstPage = await page(group.event_cursor);
    assert.equal(firstPage.has_more, true);
    assert.equal(firstPage.items.length, 200);
    const lastPage = await page(firstPage.items.at(-1)!.cursor);
    assert.equal(lastPage.has_more, false);
    assert.equal(lastPage.items.at(-1)!.cursor, stopped.event_cursor);
    const streamed = await (await getEvents(group.id, first, group.event_cursor)).text();
    const ids = [...streamed.matchAll(/^id: (\d+)$/gm)].map(m => m[1]);
    assert.deepEqual(ids, [...firstPage.items, ...lastPage.items].map(item => item.cursor));
    assert.equal(new Set(ids).size, ids.length);
  });

  await t.test('refunds cannot authorize a second non-repeatable dispatch after its reserved time expires', async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    operations.set('refund-time', async () => {
      started.resolve();
      await finish.promise;
      return success('unused time returned');
    });
    const key = 'expired-unknown';
    operations.set(key, async () => ({ status: 'unknown' }));
    const group = await post([task('refund-time', { budget: { wall_seconds: 50 } }),
      task(key, { tool: 'nonrepeatable' })], { max_concurrency: 2, budget: { wall_seconds: 60 } });
    const active = step();
    await started.promise;
    try {
      await step();
      const held = await get(group.id);
      assert.equal(held.tasks[1].charged.wall_seconds, 10);
      assert.equal(held.tasks[1].status, 'unknown');
    } finally { finish.resolve(); await active; }
    const retry = { action: 'retry' as const, task_key: key };
    const requested = await action(await get(group.id), retry);
    // The worker was offline beyond this attempt's deadline. The other task
    // has already returned unused wall time, so the group has spare capacity.
    await db.query("UPDATE agent_tasks SET reserved_at=clock_timestamp()-interval '1 minute' WHERE job_id=$1",
      [requested.tasks[1].run_id]);
    await step();
    const late = await get(group.id);
    try {
      assert.ok(late.charged.wall_seconds < late.budget.wall_seconds);
      if (late.tasks[1].status === 'failed') {
        await action(late, retry);
        await step();
      }
      assert.equal(calls.filter(request => request.task.key === key).length, 1);
      assert.equal(late.tasks[1].status, 'unknown');
      assert.equal(late.tasks[1].reconciliation?.mode, 'expired');
      assert.equal(late.tasks[1].attempts, 1);
      await action(late, retry, 409);
      assert.equal(await processAgentTask(host), false);
    } finally {
      const current = await get(group.id);
      if (current.tasks[1].status === 'unknown') await action(current, { action: 'cancel', task_key: key });
    }
  });

  await t.test('a live deadline abort never turns an unconfirmed submission into a retryable failure', async () => {
    const key = 'timeout-unconfirmed';
    operations.set(key, async request => {
      await once(request.signal, 'abort');
      return { ...success('too late'), output: Buffer.from('must not be published') };
    });
    const group = await post([task(key, { tool: 'nonrepeatable', budget: { wall_seconds: 2 } }), task('unrelated')],
      { max_concurrency: 2 });
    await step();
    const checked = await get(group.id);
    assert.equal(checked.tasks[0].status, 'unknown');
    assert.equal(checked.tasks[0].charged.wall_seconds, 2);
    assert.equal(checked.status, 'running');
    await step();
    const done = await get(group.id);
    assert.equal(done.status, 'unknown');
    assert.equal(done.tasks[1].status, 'succeeded');
    const reply = await http('/agent-groups/' + group.id + '/actions',
      { revision: done.revision, action: 'retry', task_key: key }, 409) as { error: { code: string } };
    assert.equal(reply.error.code, 'reconciliation_unavailable');
    assert.equal(calls.filter(call => call.task.key === key).length, 1);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [group.tasks[0].run_id])).rowCount, 0);
    assert.equal((await action(done, { action: 'cancel', task_key: key })).status, 'partial');
  });

  await t.test('a lost receipt holding the last slot cannot leave an inaccessible ready sibling stranded', async () => {
    const { doc, addLink } = await createSource();
    await addLink();
    const key = 'occupied';
    operations.set(key, async () => ({ status: 'unknown' }));
    receipts.set(key, async () => ({ status: 'missing' }));
    const group = await post([task(key, { tool: 'nonrepeatable', document_ids: [doc] }), task('parked')],
      { max_concurrency: 1 });
    await step();
    await action(await get(group.id), { action: 'retry', task_key: key });
    await step();
    assert.equal(await processAgentTask(host), false);
    const held = await get(group.id);
    assert.equal(held.tasks[1].status, 'ready');
    await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, doc]);
    await http('/agent-groups/' + group.id, undefined, 403);
    const stop = startAgentWorker(host);
    await stop();
    await addLink();
    const restored = await get(group.id);
    try {
      assert.equal(restored.status, 'cancelled');
      assert.equal(held.status, 'unknown');
      assert.equal(restored.tasks[1].attempts, 0);
      assert.equal(calls.filter(request => request.task.key === key).length, 1);
    } finally {
      if (restored.status !== 'cancelled') await action(restored, { action: 'cancel' });
    }
  });

  const activeGroups = async () => (await db.query<{ id: string }>(`SELECT id FROM agent_groups
    WHERE user_id=$1 AND status IN ('running','paused','waiting_approval','unknown')`, [actor.id])).rows;

  await t.test('cold workers retire dormant groups whose requester lost access, preserving completed results', async () => {
    const group = await post([task('completed-before'), task('parked-after', { approval: true })]);
    await step();
    const paused = await action(group, { action: 'pause' });
    const otherGroup = await post([task('never-approved', { approval: true })]);
    await revoke();
    const stops = [startAgentWorker(host, { pollMs: 50 }), startAgentWorker(host, { pollMs: 50 })];
    try {
      await until(activeGroups, rows => rows.length === 0);
      await http('/agent-groups/' + otherGroup.id, undefined, 404);
    } finally {
      await Promise.all(stops.map(stop => stop()));
      await grant();
      for (const { id } of await activeGroups()) await action(await get(id), { action: 'cancel' });
    }
    const restored = await get(paused.id);
    assert.equal(restored.status, 'cancelled');
    assert.equal(restored.tasks[0].result?.text, 'completed-before');
    assert.equal(restored.tasks[1].status, 'cancelled');
    assert.equal(restored.revision, paused.revision + 1);
    assert.equal((await get(otherGroup.id)).status, 'cancelled');
    await action(paused, { action: 'resume' }, 409);
    assert.equal(await processAgentTask(host), false);
    assert.ok(!calls.some(c => ['parked-after', 'never-approved'].includes(c.task.key)));
  });

  await t.test('read-only access keeps history visible without reviving paused work', async () => {
    const group = await post([task('after-demotion')]);
    const paused = await action(group, { action: 'pause' });
    const role = (value: string) => db.query('UPDATE project_members SET role=$1 WHERE project_id=$2 AND user_id=$3',
      [value, project, actor.id]);
    await role('viewer');
    const stop = startAgentWorker(host);
    try {
      const retired = await until(() => get(group.id), item => item.status === 'cancelled');
      assert.equal(retired.tasks[0].attempts, 0);
      assert.equal(retired.revision, paused.revision + 1);
      const trace = await http('/agent-groups/' + group.id + '/history') as { items: AgentEvent[] };
      assert.equal(trace.items.at(-1)?.stage, 'access_changed');
      await action(retired, { action: 'resume' }, 403);
    } finally {
      await stop();
      await role('editor');
    }
    await action(paused, { action: 'resume' }, 409);
    assert.equal(await processAgentTask(host), false);
  });

  await t.test('concurrent creation and reopening share the same per-user quota and reclaim hidden groups', async () => {
    const { doc, addLink } = await createSource();
    await addLink();
    operations.set('failed-at-limit', async () => ({ status: 'failed', error_code: 'busy' }));
    const completed = await post([task('closed-at-limit')]);
    const failed = await post([task('failed-at-limit')]);
    await step();
    await step();
    assert.equal((await get(completed.id)).status, 'succeeded');
    assert.equal((await get(failed.id)).status, 'failed');
    assert.equal((await activeGroups()).length, 0);
    const hold = task('approval-at-limit', { approval: true });
    const pinned = task('pinned-at-limit', { approval: true, document_ids: [doc] });
    const pending = await post([pinned]);
    const paused = await action(await post([pinned]), { action: 'pause' });
    const pausedTask = await action(await post([pinned]), { action: 'pause', task_key: pinned.key });
    for (let i = 0; i < 28; i++) await post([hold]);
    const submit = async (route: string, body: unknown) => {
      const response = await fetch(url + '/api/v1' + route, {
        method: 'POST', body: JSON.stringify(body),
        headers: { ...session(first), origin: config.publicOrigin,
          'content-type': 'application/json', 'idempotency-key': randomUUID() },
      });
      const data = await response.json() as { error?: { code: string } };
      if (response.status === 429) assert.equal(data.error?.code, 'queue_full');
      return response.status;
    };
    const create = () => submit(path, { goal: 'new', tasks: [hold] });
    const add = () => submit('/agent-groups/' + completed.id + '/actions',
      { action: 'add', revision: completed.revision, task: hold });
    const retry = () => submit('/agent-groups/' + failed.id + '/actions',
      { action: 'retry', revision: failed.revision });
    assert.deepEqual((await Promise.all([create(), create()])).sort(), [202, 429]);
    assert.equal((await activeGroups()).length, 32);
    const atLimit = await Promise.all([add(), retry()]);
    await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, doc]);
    const hidden = [pending.id, paused.id, pausedTask.id];
    for (const id of hidden) {
      await http('/agent-groups/' + id, undefined, 403);
      await http('/agent-groups/' + id + '/history', undefined, 404);
    }
    const visible = await http(path) as { items: { id: string }[] };
    assert.ok(!visible.items.some(item => hidden.includes(item.id)));
    const afterRevoke = (await Promise.all([create(), create(), add(), retry()])).sort();
    await addLink();
    assert.deepEqual(atLimit, [429, 429]);
    assert.equal(afterRevoke.filter(status => status === 429).length, 1);
    assert.ok(afterRevoke.every(status => [200, 202, 429].includes(status)));
    assert.equal((await activeGroups()).length, 32);
    for (const id of hidden) {
      const group = await get(id);
      assert.equal(group.status, 'cancelled');
      assert.equal(group.tasks[0].attempts, 0);
      await action(group, { action: 'approve', task_key: pinned.key }, 409);
    }
    for (const { id } of await activeGroups()) await action(await get(id), { action: 'cancel' });
    assert.equal((await activeGroups()).length, 0);
  });

});
