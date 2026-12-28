import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { zipSync } from 'fflate';
import { connectReading } from '../../domain-sdk/reading.js';
import type { AgentGroup, TaskSpec } from '../../server/platform/orchestration/types.js';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { fixture } from '../domain/database.js';
import { client } from './platform-client.js';
import { call, tools } from './tool-task-fixture.js';

// Local OpenAI protocol only. Record delivery before deciding whether to
// return a definitive rejection, a valid result or an intentionally late one.
async function provider(t: TestContext) {
  type Reply = { content: string } | ReturnType<typeof tools> | 429;
  const queue: (() => Promise<Reply>)[] = [];
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    calls++;
    const reply = await queue.shift()?.();
    if (!reply || reply === 429) {
      res.writeHead(reply === 429 ? 429 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'private provider diagnostic' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: randomUUID(), model: 'fixture', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', ...reply }, finish_reason: reply.content ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.equal(queue.length, 0);
  });
  return {
    origin: 'http://127.0.0.1:' + address.port, count: () => calls,
    respond(reply: Reply) { queue.push(async () => reply); },
    hold() {
      const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const returned = Promise.withResolvers<void>();
      queue.push(async () => {
        sent.resolve();
        await release.promise;
        returned.resolve();
        return { content: 'Late private output' };
      });
      return { sent: sent.promise, release: release.resolve, returned: returned.promise };
    },
  };
}

test('durable agent receipts after revoked access and a lost client response', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const model = await provider(t);
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  const directory = await mkdtemp(join(tmpdir(), 'agent-receipts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  process.env.DATA_DIR = directory;
  const { app, db, owner, member, login } = await fixture(t, { agentWorker: false });
  const { readingHost } = await import('../../server/platform/reading.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const admin = client(app, owner), first = client(app, member);
  const { user } = await first.request('GET', 'auth/me');
  const second = client(app, await login(user.id));
  const project = await admin.request('POST', 'projects', { title: 'Shared', visibility: 'private' }, 201);
  const path = 'projects/' + project.id;
  const grant = (role = 'editor') => admin.request('POST', path + '/members', { user_id: user.id, role });
  const revoke = () => admin.request('DELETE', path + '/members/' + user.id);
  await grant();
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const sdk = connectReading({ api, project_id: project.id, headers: member });
  const csv = await sdk.save({ kind: 'csv' }, 'name,value\na,1\nb,3\n');
  const key = randomKey(), api_key = randomUUID();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await first.request('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
  const binding = { protocol: 'openai', base_url: model.origin + '/v1', model: 'fixture', purpose: 'chat' };
  const secret = await encryptProviderSecret(key, api_key, binding);
  const { id: provider_id } = await first.request('POST', 'providers', {
    vault_id: vault.id, name: 'Model', scope: 'personal', ...binding, secret,
  }, 201);
  const profile = 'providers/' + provider_id;
  const modelGrant = await first.request('POST', profile + '/grants', { mode: 'temporary', api_key }, 201);
  await first.request('PUT', profile + '/capabilities', { tools: true });
  const pkg = await admin.stage(zipSync({
    '.claude-plugin/plugin.json': Buffer.from('{"name":"writer"}'),
    'skills/style/SKILL.md': Buffer.from('Write concise text in plain language.'),
  }));
  const active = await admin.enable(pkg.path, { version: pkg.staged.version, skills: ['style'] });
  const preview = await first.request('POST', path + '/agent-skill-preview', {
    installation_id: active.id, package_id: active.package_id, grant_revision: active.grant_revision, name: 'style',
  });
  const single: TaskSpec = { key: 'draft', goal: 'Draft a line', kind: 'model', provider_id, output_kind: 'markdown' };
  const skill: TaskSpec = { ...single, key: 'style', approval: true, skill: preview.selection };
  const multi: TaskSpec = { ...single, key: 'data', model_tools: ['csv.stats'], input_version_ids: [csv.id],
    budget: { model_calls: 6, tool_calls: 6, input_tokens: 196608, output_tokens: 24576 } };
  const start = (task: TaskSpec, id = randomUUID()): Promise<AgentGroup> =>
    first.request('POST', path + '/agent-groups', { goal: 'Review', tasks: [task] }, 202, { 'idempotency-key': id });
  const show = (id: string): Promise<AgentGroup> => second.request('GET', 'agent-groups/' + id);
  const act = (group: AgentGroup, body: object, code = 200, actor = second) =>
    actor.request('POST', 'agent-groups/' + group.id + '/actions', { ...body, revision: group.revision }, code);
  const step = () => processAgentTask(readingHost([]));

  for (const task of [single, skill, multi]) await t.test(task.key + ' cannot repeat an unconfirmed model request after regrant', async () => {
    const key = randomUUID(), before = model.count();
    const group = await start(task, key);
    if (task.approval) await act(group, { action: 'approve', task_key: task.key });
    if (task.model_tools) model.respond(tools(call('csv_stats', {})));
    const pending = model.hold();
    const working = step();
    try {
      await Promise.race([pending.sent, working.then(() => assert.fail('request was not delivered'))]);
      await revoke();
      await second.request('GET', 'agent-groups/' + group.id, undefined, 404);
      // Keep the response pending until the heartbeat has fenced this attempt.
      assert.equal(await working, true);
    } finally {
      pending.release();
      await grant();
    }
    await pending.returned;
    const current = await show(group.id);
    const row = current.tasks[0], previous = task.model_tools ? 1 : 0;
    assert.equal(row.status, 'failed');
    assert.equal(row.error_code, 'access_changed');
    assert.equal(row.result, null);
    assert.equal(row.run_id, group.tasks[0].run_id);
    assert.equal(row.attempts, 1);
    assert.equal(row.charged.model_calls, task.model_tools ? 3 : 1);
    assert.equal(row.charged.input_tokens, row.charged.model_calls * 32768);
    assert.equal(row.charged.output_tokens, row.charged.model_calls * 4096);
    assert.equal(row.charged.tool_calls, task.model_tools || task.skill ? 1 : 0);
    assert.equal(row.usage.model_calls, previous || undefined);
    assert.equal(row.usage.input_tokens, previous ? 50 : undefined);
    assert.equal(row.usage.output_tokens, previous ? 20 : undefined);
    assert.equal(row.retry_blocked_by, undefined, 'there is budget to pay twice');
    if (task.skill) {
      const loads = await db.query("SELECT status,usage FROM task_steps WHERE job_id=$1 AND kind='skill'", [row.run_id]);
      assert.equal(loads.rowCount, 1);
      assert.equal(loads.rows[0].status, 'succeeded');
      assert.equal(loads.rows[0].usage.tool_calls, 1);
      assert.equal(row.usage.tool_calls, 1);
    }
    const refusals = await Promise.all([
      act(current, { action: 'retry', task_key: task.key }, 409),
      act(current, { action: 'retry' }, 409, first),
    ]);
    for (const refusal of refusals) assert.equal(refusal.error.code, 'reconciliation_unavailable');
    assert.equal(row.reconciliation?.mode, 'unavailable');
    // An upgraded worker must also protect an earlier host's failed row.
    await db.query("UPDATE research_jobs SET progress=progress-'unconfirmed_model' WHERE id=$1", [row.run_id]);
    assert.deepEqual(await start(task, key), current);
    await act(current, { action: 'retry' }, 409);
    assert.equal(await step(), false);
    assert.equal(model.count() - before, previous + 1);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [row.run_id])).rowCount, 0);
    const history = await sdk.agents.steps(group.id, row.run_id);
    assert.doesNotMatch(JSON.stringify([current, history]), /Late private output|private provider diagnostic/);
  });

  await t.test('takeover cannot turn an interrupted provider call into a new attempt after regrant', async () => {
    const before = model.count(), group = await start(single);
    const stop = new AbortController(), pending = model.hold();
    const running = processAgentTask(readingHost([]), stop.signal);
    try {
      await Promise.race([pending.sent, running.then(() => assert.fail('request was not delivered'))]);
      stop.abort();
      assert.equal(await running, true);
      assert.equal((await show(group.id)).tasks[0].status, 'running');
      await revoke();
      assert.equal(await step(), true);
    } finally {
      pending.release();
      await grant();
    }
    await pending.returned;
    const failed = await show(group.id);
    const row = failed.tasks[0];
    assert.equal(row.error_code, 'access_changed');
    assert.equal(row.reconciliation?.mode, 'unavailable');
    assert.equal(row.charged.model_calls, 1);
    assert.equal(row.attempts, 1);
    assert.equal((await act(failed, { action: 'retry' }, 409)).error.code, 'reconciliation_unavailable');
    assert.equal(await step(), false);
    assert.equal(model.count(), before + 1);
    const attempts = await db.query('SELECT status FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt', [row.run_id]);
    assert.deepEqual(attempts.rows.map(a => a.status), ['interrupted', 'failed']);
  });

  await t.test('a spent allocation retains its existing budget refusal even without a receipt', async () => {
    const group = await start({ ...single, budget: { model_calls: 1 } });
    const pending = model.hold(), running = step();
    try {
      await Promise.race([pending.sent, running.then(() => assert.fail('request was not delivered'))]);
      await revoke();
      assert.equal(await running, true);
    } finally {
      pending.release();
      await grant();
    }
    await pending.returned;
    const failed = await show(group.id);
    assert.equal(failed.tasks[0].retry_blocked_by, 'budget_exhausted');
    assert.equal((await act(failed, { action: 'retry' }, 409)).error.code, 'budget_exhausted');
  });

  await t.test('a confirmed local rejection has no model charge and can be retried', async () => {
    const before = model.count();
    const group = await start({ ...single, budget: { input_tokens: 1 } });
    assert.equal(await step(), true);
    const current = await show(group.id);
    const row = current.tasks[0];
    assert.equal(row.error_code, 'budget_exhausted');
    assert.equal(row.charged.model_calls, 0);
    assert.equal(row.usage.model_calls, 0);
    assert.equal(row.reconciliation, undefined);
    await act(current, { action: 'retry' });
    assert.equal(await step(), true);
    const retried = (await show(group.id)).tasks[0];
    assert.equal(retried.attempts, 2);
    assert.equal(retried.charged.model_calls, 0);
    assert.equal(model.count(), before);
  });

  for (const task of [single, multi]) await t.test(task.key + ' may retry a confirmed 429 despite conservative charges', async () => {
    const before = model.count();
    model.respond(429);
    const group = await start(task);
    assert.equal(await step(), true);
    const current = await show(group.id);
    const row = current.tasks[0];
    assert.equal(row.error_code, 'model_rate_limit');
    assert.ok(row.charged.input_tokens > 0);
    assert.equal(row.usage.input_tokens, undefined);
    assert.equal(row.reconciliation, undefined);
    await act(current, { action: 'retry', task_key: task.key });
    if (task.model_tools) {
      // The full reservation from the 429 leaves cumulative charges higher
      // than verified use, but this fresh turn has its own exact receipt.
      model.respond(tools(call('unselected', {})));
      assert.equal(await step(), true);
      const refused = await show(group.id);
      const again = refused.tasks[0];
      assert.equal(again.error_code, 'unknown_tool');
      assert.ok(again.charged.model_calls > again.usage.model_calls!);
      assert.equal(again.reconciliation, undefined);
      await act(refused, { action: 'retry' });
      model.respond(tools(call('csv_stats', {})));
    }
    model.respond({ content: 'Acknowledged.' });
    assert.equal(await step(), true);
    const done = (await show(group.id)).tasks[0];
    assert.equal(done.status, 'succeeded', done.error_code ?? undefined);
    assert.equal(done.run_id, row.run_id);
    assert.equal(done.attempts, task.model_tools ? 3 : 2);
    assert.equal(model.count() - before, task.model_tools ? 4 : 2);
  });

  const root = () => start({ ...single, approval: true });
  await t.test('a lost add receipt survives disabling the pinned skill without granting new access', async () => {
    const group = await root();
    const command = { action: 'add', task: skill };
    const committed: AgentGroup = await act(group, command, 200, first);
    assert.equal(committed.revision, group.revision + 1);
    assert.equal(committed.tasks[1].status, 'waiting_approval');
    await admin.request('POST', pkg.path + '/disable', { version: active.version });
    // A second session can recover the first commit. Neither a fresh add
    // nor approval may resolve the now-disabled package.
    const recovered = await act(group, command);
    assert.deepEqual(recovered, committed);
    const changed = { action: 'add', task: { ...skill, key: 'another' } };
    assert.equal((await act(group, changed, 409)).error.code, 'revision_conflict');
    assert.equal((await act(committed, changed, 409)).error.code, 'plugin_not_enabled');
    assert.equal((await act(committed, { action: 'approve', task_key: skill.key }, 409)).error.code, 'plugin_not_enabled');
    await act(group, command, 404, admin);
    await grant('viewer');
    await act(group, command, 403);
    await revoke();
    await act(group, command, 404);
    await grant();
    assert.deepEqual(await act(group, command), committed);
    assert.equal(await step(), false);
    const events = await db.query("SELECT kind FROM agent_events WHERE group_id=$1 AND task_key=$2 ORDER BY cursor",
      [group.id, skill.key]);
    assert.deepEqual(events.rows, [{ kind: 'added' }, { kind: 'add' }]);
  });

  await t.test('a concurrent add sees the committed receipt even if its own model pin loses authorization', async () => {
    const { actOnGroup } = await import('../../server/platform/orchestration/actions.js');
    const host = readingHost([]);
    const group = await root();
    const command = { action: 'add', task: { ...single, key: 'reviewer', approval: true } };
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    // Both clients read the same revision before either request commits.
    const competing = actOnGroup({
      ...host,
      async pin(request) {
        entered.resolve();
        await resume.promise;
        return host.pin(request);
      },
    }, user, group.id, { ...command, revision: group.revision });
    let committed: AgentGroup;
    try {
      await Promise.race([entered.promise, competing.then(() => assert.fail('pin did not run'))]);
      committed = await act(group, command, 200, first);
      await first.request('DELETE', 'grants/' + modelGrant.id);
    } finally { resume.resolve(); }
    assert.deepEqual(await competing, committed);
    assert.deepEqual(await act(group, command), committed);
    const changed = { action: 'add', task: { ...single, key: 'new' } };
    assert.equal((await act(committed, changed, 409)).error.code, 'authorization_required');
    assert.deepEqual(await show(group.id), committed);
    assert.equal(committed.tasks.length, 2);
    assert.equal(committed.revision, group.revision + 1);
    assert.equal(await step(), false);
  });
});
