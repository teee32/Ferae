import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import type { AgentHost, TaskSpec } from '../../server/platform/orchestration/types.js';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';
import { answer, call, modelFixture, tools } from './tool-task-fixture.js';

test('model tool boundaries across decoded output, metering and worker handoff', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const server = await modelFixture(t), second = await modelFixture(t);
  process.env.MODEL_ALLOWED_ORIGINS = [server.origin, second.origin].join(',');
  const tmp = await mkdtemp(join(tmpdir(), 'platform-model-boundaries-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  process.env.DATA_DIR = tmp;
  const { app, db, owner, member } = await fixture(t, { agentWorker: false });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const { request } = client(app, owner);
  const { user } = await request('GET', 'auth/me');
  const { id: project_id } = await request('POST', 'projects', { title: 'Boundaries', visibility: 'private' }, 201);
  const sdk = connectReading({ api, project_id, headers: owner });
  const { agents } = sdk;
  const key = randomKey(), token = 'fixture-' + randomUUID();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
  async function connect(origin: string, model: string, api_key: string): Promise<string> {
    const binding = { protocol: 'openai', base_url: origin + '/v1', model, purpose: 'chat' };
    const secret = await encryptProviderSecret(key, api_key, binding);
    const provider = await request('POST', 'providers', { vault_id: vault.id, name: model, scope: 'personal', ...binding, secret }, 201);
    const profile = 'providers/' + provider.id;
    await request('POST', profile + '/grants', { mode: 'temporary', api_key }, 201);
    await request('PUT', profile + '/capabilities', { tools: true });
    return provider.id;
  }
  const provider_id = await connect(server.origin, 'fixture', token);
  const csv = await sdk.save({ kind: 'csv' }, 'sample,value\nnot-model-input,4\nother-sample,8\n');
  const { startResearchWorker } = await import('../../server/research/worker.js');
  const stop = await startResearchWorker();
  const form = new FormData();
  form.set('project_id', project_id);
  form.set('file', new Blob(['Cooling protects the selected part.'], { type: 'text/markdown' }), 'source.md');
  const res = await fetch(api + '/documents', { method: 'POST', headers: owner, body: form });
  assert.equal(res.status, 201);
  const doc = await res.json();
  const parsed = await until(() => request('GET', 'jobs/' + doc.job_id), j => ['succeeded', 'failed'].includes(j.status), 60_000).finally(stop);
  assert.equal(parsed.status, 'succeeded');
  const [block] = (await request('GET', 'documents/' + doc.id + '/blocks')).items;
  const { readingHost } = await import('../../server/platform/reading.js');
  const { processAgentTask, startAgentWorker } = await import('../../server/platform/orchestration/worker.js');
  const host = readingHost([]);
  const reader: TaskSpec = {
    key: 'reader', kind: 'model', provider_id, goal: 'Summarize the cooling trial',
    model_tools: ['library.search'], document_ids: [doc.id], output_kind: 'markdown',
  };
  const stats: TaskSpec = {
    key: 'stats', kind: 'model', provider_id, goal: 'Compute averages',
    model_tools: ['csv.stats'], input_version_ids: [csv.id], output_kind: 'markdown',
  };
  const search = () => tools(call('library_search', { query: 'cooling' }));
  const analyze = () => tools(call('csv_stats', {}));
  const start = (task: TaskSpec) => agents.start({ goal: 'Audit', tasks: [task] });
  const run = async (task: TaskSpec) => {
    const initial = await start(task);
    assert.equal(await processAgentTask(host), true);
    return agents.show(initial.id);
  };
  const versions = async (id: string) => (await db.query('SELECT id FROM work_versions WHERE run_id=$1', [id])).rowCount;

  await t.test('decoded citation answers cannot reflect provider credentials into public output', async () => {
    const content = JSON.stringify({ answer: token, source_block_ids: [block.id] }).replace('fixture-', '\\u0066ixture-');
    assert.ok(!content.includes(token));
    server.replies.push(search(), { content });
    const group = await run(reader);
    const row = group.tasks[0];
    const steps = await agents.steps(group.id, row.run_id);
    const file = row.result?.version_id ? Buffer.from(await sdk.download(row.result.version_id)).toString() : '';
    assert.deepEqual([JSON.stringify(group), JSON.stringify(steps), file].map(value => value.includes(token)), [false, false, false]);
    assert.equal(row.status, 'failed');
    assert.equal(await versions(row.run_id), 0);
  });

  await t.test('invalid and sensitive decoded queries are refused before jsonb storage', async () => {
    for (const query of ['cooling\u0000trial', 'cooling\ud800', 'Bearer\tfixture-only-value']) {
      server.replies.push(tools(call('library_search', { query })));
      const group = await run(reader);
      const row = group.tasks[0];
      assert.equal(row.status, 'failed');
      assert.equal(row.error_code, 'invalid_agent_output');
      assert.equal(row.usage.model_calls, 1);
      assert.equal(row.usage.tool_calls, 0);
      const steps = await agents.steps(group.id, row.run_id);
      assert.ok(!steps.items.some(step => step.kind === 'tool'));
      assert.equal(await versions(row.run_id), 0);
    }
  });

  await t.test('an invalid output with verified usage bills the same tokens to both ledgers', async () => {
    server.replies.push(tools(call('library_search', { query: 'Bearer fixture-only-value' })));
    const group = await run(reader);
    const row = group.tasks[0];
    assert.equal(row.error_code, 'invalid_agent_output');
    const steps = await agents.steps(group.id, row.run_id);
    const calls = steps.items.filter(step => step.kind === 'model' && step.seq > 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].status, 'failed');
    assert.equal(calls[0].output, null);
    assert.equal(row.charged.input_tokens, 50);
    assert.equal(row.charged.output_tokens, 20);
    for (const field of ['input_tokens', 'output_tokens'] as const)
      assert.equal(calls[0].usage[field], row.charged[field]);
  });

  await t.test('a receipt exceeding its output allowance gets no token or call refund', async () => {
    const budget = { model_calls: 2, tool_calls: 1, input_tokens: 4096, output_tokens: 1 };
    server.replies.push(tools(call('library_search', { query: 'Bearer fixture-only-value' })));
    const group = await run({ ...reader, budget });
    const row = group.tasks[0];
    assert.equal(row.error_code, 'budget_exhausted');
    for (const field of Object.keys(budget) as (keyof typeof budget)[]) assert.equal(row.charged[field], budget[field]);
    const steps = await agents.steps(group.id, row.run_id);
    const inner = steps.items[1];
    for (const field of ['model_calls', 'input_tokens', 'output_tokens'])
      assert.equal(inner.usage[field], inner.reserved![field]);
    assert.equal(await versions(row.run_id), 0);
  });

  const capabilities = (tools: boolean) => request('PUT', 'providers/' + provider_id + '/capabilities', { tools });
  await t.test('revoking capability during a turn suppresses the output but preserves verified usage', async () => {
    // Arm at the HTTP boundary, revoke immediately after a verified response,
    // and block the adapter there so the heartbeat must win the race. The
    // original authorization check is still mandatory before any next action.
    let armed = false;
    const arm = async () => { armed = true; };
    const gated: AgentHost = {
      ...host,
      execute(req) {
        return host.execute({ ...req, async assertActive() {
          if (armed) {
            armed = false;
            await capabilities(false);
            if (!req.signal.aborted) await once(req.signal, 'abort', { signal: AbortSignal.timeout(5000) });
          }
          await req.assertActive();
        } });
      },
    };
    server.replies.push(search());
    server.hooks.push(arm);
    const initial = await start(reader);
    assert.equal(await processAgentTask(gated).finally(() => capabilities(true)), true);
    const group = await agents.show(initial.id);
    const row = group.tasks[0];
    assert.equal(row.error_code, 'authorization_required');
    assert.equal(await versions(row.run_id), 0);
    const steps = await agents.steps(group.id, row.run_id);
    assert.ok(!steps.items.some(step => step.output || step.kind === 'tool'));
    const inner = steps.items[1];
    assert.equal(inner.status, 'failed');
    for (const field of ['model_calls', 'input_tokens', 'output_tokens'] as const)
      assert.equal(inner.usage[field], row.charged[field]);

    // The next attempt has a successful turn and search before its grant
    // changes. Its final receipt must exclude both previous model turns.
    server.replies.push(search(), answer(block.id));
    server.hooks.push(async () => {}, arm);
    await agents.act(group.id, { action: 'retry', task_key: row.key, revision: group.revision });
    assert.equal(await processAgentTask(gated).finally(() => capabilities(true)), true);
    const retry = (await agents.show(group.id)).tasks[0];
    assert.equal(retry.error_code, 'authorization_required');
    assert.equal(retry.charged.model_calls, 3);
    assert.equal(retry.charged.tool_calls, 1);
    assert.equal(await versions(row.run_id), 0);
    const { items } = await agents.steps(group.id, row.run_id);
    const final = items.find(step => step.attempt === 2 && step.seq === 4);
    assert.equal(final?.status, 'failed');
    assert.equal(final?.output, null);
    assert.equal(final?.usage.input_tokens, 50);
    assert.equal(final?.usage.output_tokens, 20);
    for (const field of ['model_calls', 'tool_calls', 'input_tokens', 'output_tokens'] as const)
      assert.equal(items.reduce((sum, step) => sum + Number(step.usage[field] ?? 0), 0), retry.charged[field]);
    const receipts = await db.query("SELECT input_tokens,output_tokens FROM model_usage WHERE job_id=$1 AND status='success'", [row.run_id]);
    assert.deepEqual(receipts.rows, Array(3).fill({ input_tokens: 50, output_tokens: 20 }));
  });

  await t.test('revoking before HTTP returns preserves the pending model charge and only verified tool calls', async () => {
    for (const previous of [0, 1]) {
      const release = Promise.withResolvers<void>();
      if (previous) {
        server.replies.push(search());
        server.hooks.push(async () => {});
      }
      server.replies.push(previous ? answer(block.id) : search());
      server.hooks.push(async () => {
        await capabilities(false);
        await release.promise;
      });
      const group = await run(reader).finally(async () => { release.resolve(); await capabilities(true); });
      const row = group.tasks[0];
      assert.equal(row.error_code, 'authorization_required');
      assert.equal(await versions(row.run_id), 0);
      assert.equal(row.result, null);
      assert.equal(row.charged.model_calls, row.budget.model_calls);
      assert.equal(row.charged.input_tokens, row.budget.input_tokens);
      assert.equal(row.charged.output_tokens, row.budget.output_tokens);
      assert.equal(row.charged.tool_calls, previous);
      assert.equal(row.usage.tool_calls, previous);
      assert.equal(row.usage.model_calls, previous || undefined);
      assert.equal(row.usage.input_tokens, previous ? 50 : undefined);
      assert.equal(row.usage.output_tokens, previous ? 20 : undefined);
      const steps = await agents.steps(group.id, row.run_id);
      assert.equal(steps.items.filter(step => step.kind === 'tool').length, previous);
      const pending = steps.items.at(-1)!;
      assert.equal(pending.status, 'failed');
      assert.equal(pending.output, null);
      for (const field of ['model_calls', 'input_tokens', 'output_tokens'])
        assert.equal(pending.usage[field], pending.reserved![field]);
    }
  });

  await t.test('JSON versions preserve structured answers with and without source citations', async () => {
    for (const task of [stats, reader]) {
      if (task === stats) server.replies.push(analyze(), { content: 'The mean is 6.' });
      else server.replies.push(search(), answer(block.id));
      const group = await run({ ...task, output_kind: 'json' });
      const row = group.tasks[0];
      assert.equal(row.status, 'succeeded', row.error_code ?? row.status);
      const version = await sdk.version(row.result!.version_id!);
      assert.equal(version.kind, 'json');
      const data = JSON.parse(Buffer.from(await sdk.download(version.id)).toString());
      if (task === stats) assert.deepEqual(data, { text: 'The mean is 6.' });
      else assert.deepEqual(data, { text: row.result!.text, citations: row.result!.citations });
    }
  });

  await t.test('parallel providers isolate their pinned versions, transcripts and nested reservations', async () => {
    const other = await connect(second.origin, 'statistics', randomUUID());
    const before = server.turns.length;
    const barrier = Promise.withResolvers<void>();
    let arrivals = 0;
    async function checkpoint() { arrivals++; await barrier.promise; }
    server.hooks.push(checkpoint);
    second.hooks.push(checkpoint);
    server.replies.push(search(), answer(block.id));
    second.replies.push(analyze(), { content: 'Mean is six.' });
    const budget = { model_calls: 2, tool_calls: 1 };
    const initial = await agents.start({
      goal: 'Parallel', max_concurrency: 2, budget: { model_calls: 4, tool_calls: 2 },
      tasks: [{ ...reader, budget }, { ...stats, budget, provider_id: other }],
    });
    const close = startAgentWorker(host, { concurrency: 2 });
    try {
      await until(async () => arrivals, n => n === 2);
      const held = await agents.show(initial.id);
      assert.ok(held.tasks.every(row => row.status === 'running' && row.charged.model_calls === 2));
      assert.equal(held.charged.tool_calls, 2);
      barrier.resolve();
      const group = await until(() => agents.show(initial.id), g => g.status !== 'running');
      assert.equal(group.status, 'succeeded');
      assert.equal(group.charged.input_tokens, 200);
      assert.equal(group.charged.output_tokens, 80);
      assert.equal(group.charged.model_calls, 4);
      assert.equal(group.charged.tool_calls, 2);
      const first = server.turns.slice(before);
      assert.equal(first.length, 2);
      assert.equal(second.turns.length, 2);
      assert.ok(!JSON.stringify(first).includes(csv.id));
      assert.ok(!JSON.stringify(second.turns).includes(doc.id));
      assert.ok(!JSON.stringify(second.turns).includes('not-model-input'));
      for (const row of group.tasks) {
        const output = await sdk.version(row.result!.version_id!);
        assert.deepEqual(output.input_version_ids, row.input_version_ids ?? []);
        const steps = await agents.steps(group.id, row.run_id);
        assert.deepEqual(steps.items.map(step => step.tool), row.key === 'reader'
          ? ['model.agent', 'fixture', 'library.search', 'fixture']
          : ['model.agent', 'statistics', 'csv.stats', 'statistics']);
      }
    } finally {
      barrier.resolve();
      await close();
    }
  });

  await t.test('a provider 503 keeps the original reservation without silent resubmission', async t => {
    let calls = 0;
    const failing = createServer((req, res) => {
      calls++;
      req.resume();
      res.writeHead(503).end('service interrupted');
    });
    await new Promise<void>(resolve => failing.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => failing.close(() => resolve())));
    const address = failing.address();
    assert.ok(address && typeof address !== 'string');
    const origin = 'http://127.0.0.1:' + address.port;
    process.env.MODEL_ALLOWED_ORIGINS += ',' + origin;
    const group = await run({ ...stats, provider_id: await connect(origin, 'offline', randomUUID()) });
    const row = group.tasks[0];
    assert.equal(row.status, 'unknown');
    assert.equal(row.charged.model_calls, row.budget.model_calls);
    assert.equal(row.reconciliation?.mode, 'unavailable');
    await assert.rejects(agents.act(group.id, { action: 'retry', task_key: row.key, revision: group.revision }),
      { status: 409, code: 'reconciliation_unavailable' });
    assert.equal(await processAgentTask(host), false);
    assert.equal(calls, 1);
    assert.equal(await versions(row.run_id), 0);
    await agents.act(group.id, { action: 'cancel', revision: group.revision });
  });

  await t.test('a lost worker after a completed action cannot replay its provider turn on takeover', async () => {
    const stop = new AbortController();
    const before = server.turns.length;
    server.replies.push(analyze(), { content: 'Average is six' });
    server.hooks.push(async () => {}, async () => { stop.abort(); });
    const group = await start(stats);
    const id = group.tasks[0].run_id;
    assert.equal(await processAgentTask(host, stop.signal), true);
    assert.equal(await processAgentTask(host), true);
    const taken = await agents.show(group.id);
    assert.equal(taken.status, 'unknown');
    assert.equal(taken.tasks[0].reconciliation?.mode, 'unavailable');
    assert.equal(await processAgentTask(host), false);
    assert.equal(server.turns.length - before, 2);
    const steps = await agents.steps(group.id, id);
    assert.ok(steps.items.some(step => step.tool === 'csv.stats' && step.status === 'succeeded'));
    assert.ok(!JSON.stringify(steps).includes('not-model-input'));
    assert.equal(await versions(id), 0);
    await agents.act(group.id, { action: 'cancel', revision: taken.revision });
  });

  await t.test('removing the document link retires all private step access', async () => {
    server.replies.push(search(), answer(block.id));
    const group = await run(reader);
    assert.equal(group.status, 'succeeded');
    const path = 'agent-runs/' + group.tasks[0].run_id + '/steps';
    const steps = await request('GET', path);
    assert.ok(JSON.stringify(steps).includes(block.id));
    await client(app, member).request('GET', path, undefined, 404);
    await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project_id, doc.id]);
    await request('GET', path, undefined, 403);
  });
});
