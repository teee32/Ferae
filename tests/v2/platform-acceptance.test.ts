import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { archive } from '../../domain-sdk/dev/package.js';
import { connectReading } from '../../domain-sdk/reading.js';
import type { AgentGroup, TaskSpec } from '../../server/platform/orchestration/types.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';

const integration = process.env.VIBE_INTEGRATION_TESTS === '1';

// A real HTTP protocol boundary for observing what the worker actually sent.
// Never use an operator's profile or key. No external model inference occurs.
async function protocol() {
  const received: { credential: string; content: string }[] = [];
  const release = Promise.withResolvers<void>();
  const revoke = Promise.withResolvers<void>();
  const closed = new Set<string>();
  const server = createServer(async (request, reply) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      reply.writeHead(404).end();
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const content = Buffer.concat(parts).toString();
    received.push({ credential: request.headers.authorization ?? '', content });
    const pending = content.match(/hold-model-(?:cancel|revoke)/)?.[0];
    if (pending) {
      await once(reply, 'close');
      closed.add(pending);
      return;
    }
    if (content.includes('defer-result')) await release.promise;
    if (content.includes('defer-revocation')) await revoke.promise;
    if (content.includes('lost-after-delivery')) {
      request.socket.destroy();
      return;
    }
    const refusal = content.match(/response-status-(\d{3})/);
    if (refusal) {
      reply.writeHead(Number(refusal[1]), { 'Content-Type': 'application/json' });
      reply.end(JSON.stringify({ error: { message: 'private-provider-diagnostic' } }));
      return;
    }
    if (content.includes('limit-once') && received.filter(item => item.content.includes('limit-once')).length === 1) {
      reply.writeHead(429, { 'Content-Type': 'application/json' });
      reply.end(JSON.stringify({ error: { message: 'fixture rate limit' } }));
      return;
    }
    const text = content.includes('reflect-value') ? request.headers.authorization ?? '' : 'protocol-result';
    reply.writeHead(200, { 'Content-Type': 'application/json' });
    reply.end(JSON.stringify({
      id: 'acceptance-test', model: 'local-protocol', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: content.includes('unmetered-turn') ? undefined : { prompt_tokens: 37, completion_tokens: 8, total_tokens: 45 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { received, release, revoke, closed, origin: 'http://127.0.0.1:' + address.port,
    async close() {
      release.resolve();
      revoke.resolve();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test('Reading cross-host acceptance with isolated user, admin and second workspace', { skip: !integration }, async t => {
  const model = await protocol();
  const old = process.env.MODEL_ALLOWED_ORIGINS;
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  t.after(async () => {
    if (old === undefined) delete process.env.MODEL_ALLOWED_ORIGINS;
    else process.env.MODEL_ALLOWED_ORIGINS = old;
    await model.close();
  });
  const { db, app, owner, member, login, workspace } = await fixture(t, { agentWorker: true });
  const admin = client(app, owner);
  const reader = client(app, member);
  const uid = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0].id as string;
  const aid = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='owner'", [workspace])).rows[0].id as string;
  const second = randomUUID(), foreignId = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Independent')", [second]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Other admin','owner')", [foreignId, second]);
  const other = client(app, await login(foreignId));
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';

  const { id: project } = await reader.request('POST', 'projects', { title: 'Private', visibility: 'private' }, 201);
  const { id: outside } = await reader.request('POST', 'projects', { title: 'Out of scope', visibility: 'private' }, 201);
  const { id: publicId } = await other.request('POST', 'projects', { title: 'Workspace', visibility: 'workspace' }, 201);
  const files = connectReading({ api, project_id: project, headers: member });
  const picked = await files.save({ kind: 'markdown' }, 'selected-marker');
  const ignored = await files.save({ kind: 'markdown' }, 'unselected-marker');
  const excluded = await connectReading({ api, project_id: outside, headers: member }).save({ kind: 'markdown' }, 'private-marker');
  const root = 'projects/' + project;
  const route = root + '/agent-groups';
  const goal = 'Private group';
  const body = (tasks: TaskSpec[]) => ({ goal, tasks });
  const submit = (task: TaskSpec, key: string = randomUUID(), code = 202): Promise<AgentGroup> =>
    reader.request('POST', route, body([task]), code, { 'idempotency-key': key });
  const get = (id: string): Promise<AgentGroup> => reader.request('GET', 'agent-groups/' + id);
  const finish = async (id: string) => (await until(() => get(id),
    group => ['succeeded', 'failed', 'unknown', 'cancelled'].includes(group.status))).tasks[0];
  const action = (g: AgentGroup, kind: string, code = 200) => reader.request('POST', 'agent-groups/' + g.id + '/actions',
    { action: kind, revision: g.revision, task_key: g.tasks[0].key }, code);
  const provider = randomUUID(), revision = randomUUID(), vault = randomUUID();
  await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Reading','personal')", [vault, workspace, uid]);
  await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'fixture','personal')", [provider, workspace, uid, vault]);
  await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
    VALUES($1,$2,'openai',$3,'local-protocol','chat','{}')`, [revision, provider, model.origin + '/v1']);
  await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, revision]);
  const grant = async (mode: 'full' | 'temporary') => {
    const value = randomUUID();
    const data = await reader.request('POST', 'providers/' + provider + '/grants', { mode, api_key: value }, 201);
    assert.equal(JSON.stringify(data).includes(value), false);
    return { id: data.id, value };
  };
  const spec: TaskSpec = { kind: 'model', provider_id: provider, key: 'review', goal: 'Read explicitly selected input',
    input_version_ids: [picked.id] };

  await t.test('no project membership, legacy job route, cross-project version or workspace fallback', async () => {
    for (const actor of [other, admin]) {
      await actor.request('GET', route, undefined, 404);
      await actor.request('GET', root + '/agent-options', undefined, 404);
      await actor.request('POST', route, body([spec]), 404, { 'idempotency-key': randomUUID() });
      await actor.request('GET', 'artifact-versions/' + picked.id + '/content', undefined, 404);
    }
    await reader.request('GET', 'projects/' + publicId + '/agent-options', undefined, 404);
    await reader.request('POST', 'jobs', { kind: 'agent_task', project_id: project }, 400);
    await reader.request('POST', route, body([spec]), 403, { origin: 'https://unrelated.invalid', 'idempotency-key': randomUUID() });
    const noSession = client(app, { origin: member.origin, authorization: 'Bearer ' + randomUUID() });
    await noSession.request('GET', route, undefined, 401);
    assert.deepEqual((await reader.request('GET', root + '/agent-options')).models, []);
    await submit(spec, randomUUID(), 409);
    const tool: TaskSpec = { key: 'report', kind: 'tool', tool: 'research.report', approval: true, goal: 'Review' };
    await submit({ ...tool, input_version_ids: [excluded.id] }, randomUUID(), 404);
    const key = randomUUID();
    const group = await submit(tool, key);
    assert.equal((await submit(tool, key)).id, group.id);
    await submit({ ...tool, goal: 'Altered' }, key, 409);
    const run = group.tasks[0].run_id;
    assert.equal((await reader.request('GET', 'jobs')).items.length, 0);
    for (const path of ['jobs/' + run, 'jobs/' + run + '/steps', 'jobs/' + run + '/events', 'runs/' + run]) {
      await reader.request('GET', path, undefined, 404);
    }
    for (const path of ['cancel', 'retry']) await reader.request('POST', 'jobs/' + run + '/' + path, {}, 404);
    assert.equal((await get(group.id)).tasks[0].status, 'waiting_approval');
    for (const path of ['agent-groups/' + group.id, 'agent-groups/' + group.id + '/history',
      'agent-groups/' + group.id + '/events', 'agent-runs/' + run + '/execution', 'agent-runs/' + run + '/steps']) {
      for (const actor of [other, admin]) await actor.request('GET', path, undefined, 404);
    }
    await action(group, 'cancel');
    await action(group, 'cancel');
    assert.equal((await get(group.id)).status, 'cancelled');
  });

  await t.test('member project access does not unlock private grants or private task traces', async () => {
    const first = await grant('full');
    await reader.request('POST', root + '/members', { user_id: aid, role: 'viewer' });
    assert.deepEqual((await admin.request('GET', root + '/agent-options')), { models: [], tools: [] });
    await admin.request('POST', route, body([spec]), 403, { 'idempotency-key': randomUUID() });
    await reader.request('POST', root + '/members', { user_id: aid, role: 'editor' });
    const options = await admin.request('GET', root + '/agent-options');
    assert.equal(options.models.length, 0);
    assert.ok(options.tools.length > 0);
    await admin.request('POST', route, body([spec]), 404, { 'idempotency-key': randomUUID() });
    await admin.request('DELETE', 'grants/' + first.id, undefined, 404);

    const waiting = await submit({ ...spec, approval: true });
    const second = await grant('temporary');
    await action(waiting, 'approve');
    const completed = await finish(waiting.id);
    assert.equal(completed.status, 'succeeded', completed.error_code ?? '');
    assert.equal(completed.usage.input_tokens, 37);
    assert.equal(completed.usage.output_tokens, 8);
    assert.equal(model.received.length, 1);
    assert.ok(model.received[0].credential === 'Bearer ' + first.value);
    assert.match(model.received[0].content, /selected-marker/);
    assert.doesNotMatch(model.received[0].content, /unselected-marker|private-marker/);
    assert.equal(model.received[0].content.includes(ignored.id), false);
    const trace = 'agent-runs/' + completed.run_id + '/steps';
    const privateData = JSON.stringify([await get(waiting.id), await reader.request('GET', trace),
      (await db.query('SELECT payload FROM research_jobs WHERE id=$1', [completed.run_id])).rows,
      (await db.query('SELECT spec,pin FROM agent_tasks WHERE job_id=$1', [completed.run_id])).rows]);
    assert.ok(!privateData.includes(first.value) && !privateData.includes(second.value));
    await admin.request('GET', trace, undefined, 404);
    await admin.request('GET', 'agent-groups/' + waiting.id, undefined, 404);
    assert.deepEqual((await admin.request('GET', route)).items, []);

    const cancelled = await submit({ ...spec, approval: true });
    await reader.request('DELETE', 'grants/' + second.id);
    await action(cancelled, 'approve', 409);
    await action(cancelled, 'cancel');
    assert.equal(model.received.length, 1);
    const reflected = await finish((await submit({ ...spec, goal: 'reflect-value', output_kind: 'markdown' })).id);
    assert.equal(reflected.status, 'failed');
    assert.equal(reflected.result, null);
    assert.ok(!JSON.stringify(await reader.request('GET', 'agent-runs/' + reflected.run_id + '/steps')).includes(first.value));
    const racing = await submit({ ...spec, goal: 'defer-result', output_kind: 'markdown' });
    try {
      await until(async () => model.received.length, count => count === 3);
      await reader.request('DELETE', 'grants/' + first.id);
    } finally { model.release.resolve(); }
    const after = await finish(racing.id);
    assert.equal(after.status, 'failed', JSON.stringify(after));
    assert.equal(after.error_code, 'authorization_required');
    assert.equal(after.result, null);
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [after.run_id])).rowCount, 0);
    assert.deepEqual((await reader.request('GET', root + '/agent-options')).models, []);
  });

  await t.test('local input rejection does not create a permanently unknown model operation', async () => {
    const active = await grant('full');
    const binary = await files.save({ kind: 'binary' }, new Uint8Array([255, 0, 254]));
    const before = model.received.length;
    const task = await finish((await submit({ ...spec, input_version_ids: [binary.id] })).id);
    assert.equal(model.received.length, before);
    assert.equal(task.status, 'failed', JSON.stringify({ status: task.status, code: task.error_code }));
    assert.equal(task.error_code, 'invalid_text');
    assert.equal(task.charged.model_calls, 0);
    await reader.request('DELETE', 'grants/' + active.id);
  });

  await t.test('an explicit rate limit can be retried under the same run ID, missing usage cannot publish', async () => {
    const active = await grant('full');
    const group = await submit({ ...spec, goal: 'limit-once', output_kind: 'markdown' });
    const limited = await finish(group.id);
    assert.equal(limited.error_code, 'model_rate_limit');
    assert.equal(limited.status, 'failed');
    const controls = await get(group.id);
    await action(controls, 'retry');
    await action(controls, 'retry');
    const retried = await finish(group.id);
    assert.equal(retried.run_id, limited.run_id);
    assert.equal(retried.attempts, 2);
    assert.equal(retried.status, 'succeeded', retried.error_code ?? '');
    assert.equal(retried.charged.model_calls, 2);
    assert.equal(model.received.filter(item => item.content.includes('limit-once')).length, 2);
    const trace = await reader.request('GET', 'agent-runs/' + retried.run_id + '/steps');
    assert.deepEqual(trace.items.map((row: { status: string }) => row.status), ['failed', 'succeeded']);
    const published = await db.query('SELECT id FROM work_versions WHERE run_id=$1 AND sealed_at IS NOT NULL', [retried.run_id]);
    assert.deepEqual(published.rows, [{ id: retried.result?.version_id }]);
    const missing = await finish((await submit({ ...spec, goal: 'unmetered-turn', output_kind: 'markdown' })).id);
    assert.equal(missing.error_code, 'usage_missing');
    assert.equal(missing.status, 'failed');
    assert.equal(missing.charged.model_calls, 1);
    assert.ok(missing.charged.input_tokens > 0);
    assert.equal(missing.usage.input_tokens, undefined);
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [missing.run_id])).rowCount, 0);
    await reader.request('DELETE', 'grants/' + active.id);
  });

  await t.test('explicit model request rejections terminate while ambiguous delivery stays unresolved', async () => {
    const active = await grant('full');
    const responses = [
      { codes: [400, 404, 405, 413, 415, 422], error: 'model_request_rejected' },
      { codes: [401, 403], error: 'model_auth_failed' },
      { codes: [429], error: 'model_rate_limit' },
      { codes: [408, 409, 503], error: 'outcome_unknown' },
    ];
    for (const { codes, error } of responses) {
      for (const code of codes) {
        const goal = 'response-status-' + code;
        const group = await submit({ ...spec, goal, output_kind: 'markdown' });
        const task = await finish(group.id);
        assert.equal(task.status, error === 'outcome_unknown' ? 'unknown' : 'failed', goal);
        assert.equal(task.error_code, error, goal);
        assert.equal(task.charged.model_calls, 1);
        assert.equal(model.received.filter(call => call.content.includes(goal)).length, 1);
        assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [task.run_id])).rowCount, 0);
        const steps = await reader.request('GET', 'agent-runs/' + task.run_id + '/steps');
        assert.doesNotMatch(JSON.stringify([task, steps]), /private-provider-diagnostic/);
        if (task.status === 'unknown') {
          const pending = await get(group.id);
          const refusal = await action(pending, 'retry', 409);
          assert.equal(refusal.error.code, 'reconciliation_unavailable');
          assert.equal(task.reconciliation?.mode, 'unavailable');
          assert.equal((await get(group.id)).revision, pending.revision);
          if (code === 503) {
            // Make any scheduled lookup due immediately. A shared worker has
            // a Linux lookup implementation but no provider receipt endpoint.
            await db.query('UPDATE research_jobs SET available_at=clock_timestamp() WHERE id=$1', [task.run_id]);
            const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
            const { readingHost } = await import('../../server/platform/reading.js');
            assert.equal(await processAgentTask(readingHost([])), false);
            const row = (await db.query('SELECT attempts,status FROM research_jobs WHERE id=$1', [task.run_id])).rows[0];
            assert.deepEqual(row, { attempts: 1, status: 'queued' });
            assert.equal(model.received.filter(call => call.content.includes(goal)).length, 1);
          }
          await action(pending, 'cancel');
        }
      }
    }
    await reader.request('DELETE', 'grants/' + active.id);
  });

  await t.test('a broken connection after delivery cannot reissue a non-idempotent model call', async () => {
    const active = await grant('full');
    const task = { ...spec, goal: 'lost-after-delivery', output_kind: 'markdown' };
    const key = randomUUID();
    const group = await submit(task, key);
    const lost = await finish(group.id);
    assert.equal(lost.status, 'unknown');
    assert.equal(lost.error_code, 'outcome_unknown');
    const count = async () => (await db.query('SELECT attempts,status FROM research_jobs WHERE id=$1', [lost.run_id])).rows[0];
    const before = (await count()).attempts;
    const original = await get(group.id);
    const refusal = await action(original, 'retry', 409);
    assert.equal(refusal.error.code, 'reconciliation_unavailable');
    assert.equal(lost.reconciliation?.mode, 'unavailable');
    assert.deepEqual(await count(), { attempts: before, status: 'queued' });
    assert.equal((await get(group.id)).revision, original.revision);
    const replay = await submit(task, key);
    assert.equal(replay.id, group.id);
    assert.equal(replay.tasks[0].run_id, lost.run_id);
    assert.equal(replay.tasks[0].attempts, 1);
    assert.equal(replay.tasks[0].reconciliation?.mode, 'unavailable');
    await action(replay, 'cancel');
    assert.equal((await get(group.id)).status, 'cancelled');
    assert.equal(model.received.filter(item => item.content.includes('lost-after-delivery')).length, 1);
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [lost.run_id])).rowCount, 0);
    await reader.request('DELETE', 'grants/' + active.id);
  });

  for (const mode of ['cancel', 'revoke']) await t.test('model ' + mode + ' interrupts HTTP without leaving a Linux stop or permitting replay', async () => {
    const active = await grant('full');
    const goal = 'hold-model-' + mode;
    const { id } = await reader.request('POST', 'projects', { title: goal, visibility: 'private' }, 201);
    const path = 'projects/' + id;
    const request = body([{ kind: 'model', provider_id: provider, key: 'hold', goal, output_kind: 'markdown' }]);
    const key = { 'idempotency-key': randomUUID() };
    const group: AgentGroup = await reader.request('POST', path + '/agent-groups', request, 202, key);
    const run = group.tasks[0].run_id;
    const calls = () => model.received.filter(call => call.content.includes(goal)).length;
    await until(async () => calls(), n => n === 1);
    if (mode === 'cancel') await action(await get(group.id), 'cancel');
    else await reader.request('DELETE', 'grants/' + active.id);
    await until(async () => model.closed.has(goal), Boolean, 5000);
    const read = async () => (await db.query(`SELECT t.phase, t.cancel_after IS NOT NULL AS pending,
        t.submissions,j.result FROM agent_tasks t JOIN research_jobs j ON t.job_id=j.id WHERE t.job_id=$1`, [run])).rows[0];
    const status = mode === 'cancel' ? 'cancelled' : 'failed';
    const final = await until(read, row => row.phase === status && !row.pending, 5000);
    assert.deepEqual(final, { phase: status, pending: false, submissions: 1, result: null });
    await action(await get(group.id), 'retry', 409);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [run])).rowCount, 0);
    assert.equal(calls(), 1);
    // An already-saved stop from an earlier build must drain after an upgrade.
    await db.query('UPDATE agent_tasks SET cancel_after=clock_timestamp() WHERE job_id=$1', [run]);
    await until(read, row => !row.pending, 5000);
    assert.deepEqual(await reader.request('DELETE', path), { deleted: true });
    if (mode === 'cancel') await reader.request('DELETE', 'grants/' + active.id);
    assert.equal(calls(), 1);
  });

  await t.test('project removal fences live delivery and keeps late output out of the ledger', async () => {
    const active = await grant('full');
    const { id } = await admin.request('POST', 'projects', { title: 'Temporary project access', visibility: 'private' }, 201);
    const path = 'projects/' + id;
    await admin.request('POST', path + '/members', { user_id: uid, role: 'editor' });
    const projectFiles = connectReading({ api, project_id: id, headers: owner });
    const source = await projectFiles.save({ kind: 'markdown' }, 'shared-with-reviewer');
    const task: TaskSpec = { ...spec, goal: 'defer-revocation', input_version_ids: [source.id], output_kind: 'markdown' };
    const key = { 'idempotency-key': randomUUID() };
    const group: AgentGroup = await reader.request('POST', path + '/agent-groups', body([task]), 202, key);
    const run = group.tasks[0].run_id;
    try {
      await until(async () => model.received.some(call => call.content.includes('defer-revocation')), Boolean);
      await admin.request('DELETE', path + '/members/' + uid);
      for (const item of [path + '/agent-groups', 'agent-groups/' + group.id, 'agent-groups/' + group.id + '/events',
        'agent-runs/' + run + '/steps', 'agent-runs/' + run + '/execution', 'artifact-versions/' + source.id + '/content']) {
        await reader.request('GET', item, undefined, 404);
      }
      await reader.request('POST', path + '/agent-groups', body([task]), 404, key);
    } finally { model.revoke.resolve(); }
    const status = await until(async () => (await db.query('SELECT status,error_code,result FROM research_jobs WHERE id=$1', [run])).rows[0],
      row => row.status !== 'running');
    assert.deepEqual(status, { status: 'failed', error_code: 'access_changed', result: null });
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [run])).rowCount, 0);
    assert.equal((await db.query('SELECT output FROM task_steps WHERE job_id=$1 AND output IS NOT NULL', [run])).rowCount, 0);
    assert.equal(model.received.filter(call => call.content.includes('defer-revocation')).length, 1);
    await admin.request('POST', path + '/members', { user_id: uid, role: 'viewer' });
    const visible = await get(group.id);
    assert.equal(visible.status, 'failed');
    assert.equal(visible.tasks[0].result, null);
    await action(visible, 'retry', 403);
    await reader.request('DELETE', 'grants/' + active.id);
  });

  await t.test('simultaneous review from two sessions preserves both disjoint edits through explicit rebase', async () => {
    const source = '\ufeffHeader\r\n\r\nFirst line\r\n\r\nKeep\r\n\r\nLast line';
    const base = await files.save({ kind: 'markdown' }, source);
    const first = source.replace('First line', 'First change');
    const second = source.replace('Last line', 'Last change');
    const tasks: TaskSpec[] = [first, second].map((context, i) => ({
      key: 'revision' + i, goal: 'Prepare a disjoint change', kind: 'tool', tool: 'writing.revise',
      context, input_version_ids: [base.id], edit_version_id: base.id,
    }));
    const started = await reader.request('POST', route, { ...body(tasks), max_concurrency: 2 }, 202, { 'idempotency-key': randomUUID() });
    const group = await until(() => get(started.id), result => result.status !== 'running');
    assert.equal(group.status, 'succeeded');
    const headers = [member, await login(uid)];
    const proposals = await Promise.all(group.tasks.map(async (result, i) => {
      const path = 'agent-proposals/' + result.result!.proposal_id;
      const session = client(app, headers[i]);
      const review = await session.request('GET', path);
      assert.equal(review.head_id, base.id);
      assert.equal(review.groups.length, 1);
      assert.equal(review.groups[0].reason, null);
      return { session, path, body: { head_id: base.id, groups: [review.groups[0].id] } };
    }));
    const answers = await Promise.all(proposals.map(({ path, body }, i) => app.inject({
      method: 'POST', url: '/api/v1/' + path + '/accept', headers: headers[i], payload: body,
    })));
    assert.deepEqual(answers.map(answer => answer.statusCode).sort(), [200, 409]);
    const winner = answers.findIndex(answer => answer.statusCode === 200);
    const accepted = answers[winner].json().version;
    const loser = 1 - winner;
    assert.equal(answers[loser].json().error.code, 'version_conflict');
    const { path, session } = proposals[loser];
    const latest = await session.request('GET', path);
    assert.equal(latest.head_id, accepted.id);
    assert.equal(latest.groups[0].reason, null);
    const replay = { head_id: accepted.id, groups: [latest.groups[0].id] };
    const [a, b] = await Promise.all([reader, session].map(actor => actor.request('POST', path + '/accept', replay)));
    assert.equal(a.version.id, b.version.id);
    assert.equal(a.version.parent_id, accepted.id);
    assert.equal(Buffer.from(await files.download(base.id)).toString(), source);
    assert.equal(Buffer.from(await files.download(accepted.id)).toString(), [first, second][winner]);
    assert.equal(Buffer.from(await files.download(a.version.id)).toString(), first.replace('Last line', 'Last change'));
    const versions = await db.query('SELECT id FROM work_versions WHERE artifact_id=$1 AND sealed_at IS NOT NULL', [base.artifact_id]);
    assert.equal(versions.rowCount, 3);
  });

  await t.test('identity changes on upgrade and rollback while earlier protected versions stay readable', async () => {
    const source = await archive('domain-sdk/examples/isolated-writing');
    const entry = source.domain.frontend!;
    const manifest = JSON.parse(source.files.get('plugin.json')!.toString());
    const replacement = zipSync({ ...Object.fromEntries(source.files),
      'plugin.json': Buffer.from(JSON.stringify({ ...manifest, version: '2.0.0' })),
      [entry]: Buffer.from(source.files.get(entry)!.toString() + '\n// reviewed test release\n'),
    });
    const v1 = await admin.stage(source.zip);
    const sha = (item: typeof v1): string => item.pkg.files.find((file: { path: string }) => file.path === entry).sha256;
    function permissions(item: typeof v1) {
      return { skills: [], version: item.staged.version, domain: true, frontend: { tools: [], sha256: sha(item) } };
    }
    const activated = await admin.enable(v1.path, permissions(v1));
    const path = root + '/' + v1.path + '/frontend';
    const pin = await reader.request('GET', path + '/status');
    const invoke = (target: string, identity: object, request: object, status = 200) =>
      reader.request('POST', target + '/invoke', { ...identity, request }, status, { 'idempotency-key': randomUUID() });
    const create = { op: 'save', kind: 'markdown', input_version_ids: [], text: 'Keep\n\nDraft\n', base_id: null };
    const { version } = await invoke(path, pin, create);
    const protect = 'artifacts/' + version.artifact_id + '/agent-protection';
    const protection = { revision: 0, head_id: version.id, ranges: [{ start: 1, end: 1 }] };
    await admin.request('PUT', protect, protection, 403);
    await reader.request('PUT', protect, protection);
    const candidate = { ...create, input_version_ids: [version.id], base_id: version.id };
    const failure = await invoke(path, pin, { ...candidate, text: 'Changed\n\nDraft\n' }, 409);
    assert.equal(failure.error.code, 'edit_blocked');
    const next = await invoke(path, pin, { ...candidate, text: 'Keep\n\nRevised\n' });
    assert.equal(next.version.parent_id, version.id);
    await invoke(path, pin, { ...candidate, text: 'Keep\n\nConcurrent\n' }, 409);
    assert.equal(Buffer.from(await files.download(version.id)).toString(), create.text);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM work_versions WHERE artifact_id=$1', [version.artifact_id])).rows[0].n, 2);

    const v2 = await admin.stage(replacement);
    assert.notEqual(sha(v2), sha(v1));
    await admin.request('PUT', v2.path + '/grant', { ...permissions(v2), frontend: permissions(v1).frontend }, 422);
    const promoted = await admin.enable(v2.path, permissions(v2));
    const newPath = root + '/' + v2.path + '/frontend';
    const updated = await reader.request('GET', newPath + '/status');
    assert.notEqual(updated.package_id, pin.package_id);
    assert.equal(updated.sha256, sha(v2));
    const read = { op: 'read', version_id: version.id };
    await invoke(path, pin, read, 409);
    await invoke(newPath, pin, read, 403);
    await invoke(newPath, { ...updated, sha256: pin.sha256 }, read, 409);
    await invoke(newPath, updated, { ...read, version_id: excluded.id }, 404);
    assert.equal((await invoke(newPath, updated, read)).text, create.text);
    await other.request('GET', v2.path, undefined, 404);
    await other.request('GET', 'plugin-packages/' + v2.pkg.id, undefined, 404);
    await other.request('GET', 'projects/' + publicId + '/' + v2.path + '/frontend', undefined, 404);
    await other.request('POST', 'plugins', { package_id: v2.pkg.id }, 404);

    const previous = await admin.request('GET', v1.path);
    assert.equal(previous.state, 'disabled');
    assert.ok(previous.version > activated.version);
    await admin.request('POST', v1.path + '/enable', { version: previous.version, catalog_digest: previous.catalog_digest });
    await invoke(newPath, updated, read, 409);
    await invoke(path, pin, read, 409);
    const restored = await reader.request('GET', path + '/status');
    assert.equal(restored.sha256, pin.sha256);
    assert.notEqual(restored.grant_revision, pin.grant_revision);
    assert.equal((await invoke(path, restored, read)).text, create.text);
    const old = await admin.request('GET', v2.path);
    assert.ok(old.version > promoted.version);
    await admin.request('DELETE', v2.path, { version: old.version });
    await invoke(newPath, updated, read, 404);
    assert.equal(Buffer.from(await files.download(next.version.id)).toString(), 'Keep\n\nRevised\n');
  });

  await t.test('a restarted Reading worker honors only the original persistent grant', async isolated => {
    const durable = await grant('full');
    const survives = await submit({ ...spec, goal: 'persistent-pin', approval: true, output_kind: 'markdown' });
    const temporary = await grant('temporary');
    const volatile = await submit({ ...spec, goal: 'temporary-pin', approval: true, output_kind: 'markdown' });
    const pins = await db.query(`SELECT t.job_id,pin->>'grant_id' AS id,encrypted_key IS NOT NULL AS persisted
      FROM agent_tasks t JOIN execution_grants g ON g.id::text=t.pin->>'grant_id'
      WHERE t.job_id=ANY($1) ORDER BY persisted DESC`, [[survives.tasks[0].run_id, volatile.tasks[0].run_id]]);
    assert.deepEqual(pins.rows, [
      { job_id: survives.tasks[0].run_id, id: durable.id, persisted: true },
      { job_id: volatile.tasks[0].run_id, id: temporary.id, persisted: false },
    ]);

    // Keep approval in the process that owns the temporary key. Only the
    // replacement worker claims the jobs, after both have been authorized.
    await app.close();
    const { createApp } = await import('../../server/app.js');
    const { config } = await import('../../server/config.js');
    const control = await createApp({ agentWorker: false, logger: false });
    isolated.after(() => control.close());
    const { request } = client(control, member);
    for (const group of [survives, volatile]) {
      const accepted = await request('POST', 'agent-groups/' + group.id + '/actions', {
        action: 'approve', task_key: spec.key, revision: group.revision,
      });
      assert.equal(accepted.tasks[0].status, 'ready');
    }
    const before = model.received.length;
    const worker = spawn(process.execPath, [
      '--import', 'tsx', fileURLToPath(new URL('./platform-acceptance-worker.ts', import.meta.url)),
    ], {
      timeout: 15_000,
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, NODE_ENV: 'test', VIBE_INTEGRATION_TESTS: '1',
        DATABASE_URL: process.env.DATABASE_URL, DATA_DIR: config.dataDir, MASTER_KEY: config.masterKey,
        MODEL_ALLOWED_ORIGINS: model.origin,
      },
    });
    const [code, signal] = await once(worker, 'close');
    assert.equal(code, 0, 'Isolated worker terminated with ' + (signal ?? code));
    assert.equal(model.received.length, before + 1);
    assert.ok(model.received[before].credential === 'Bearer ' + durable.value);
    assert.match(model.received[before].content, /persistent-pin/);
    assert.doesNotMatch(model.received[before].content, /temporary-pin/);
    const delivered: AgentGroup = await request('GET', 'agent-groups/' + survives.id);
    const refused: AgentGroup = await request('GET', 'agent-groups/' + volatile.id);
    assert.equal(delivered.status, 'succeeded');
    assert.equal(refused.status, 'failed');
    assert.equal(refused.tasks[0].error_code, 'authorization_required');
    assert.equal(refused.tasks[0].charged.model_calls, 0);
    const versions = await db.query('SELECT id FROM work_versions WHERE run_id=ANY($1)',
      [[survives.tasks[0].run_id, volatile.tasks[0].run_id]]);
    assert.deepEqual(versions.rows, [{ id: delivered.tasks[0].result!.version_id }]);
    for (const key of [durable, temporary]) await request('DELETE', 'grants/' + key.id);
  });
});
