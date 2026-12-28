import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AgentGroupInput, TaskSpec } from '../../domain-sdk/agent-types.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { fixture } from '../domain/database.js';
import { client } from './platform-client.js';
import { call, tools } from './tool-task-fixture.js';

type Reply = {
  path: string;
  body: object;
  meter: { input_tokens: number; output_tokens: number } | null;
};

const partial = 'The measured effect was cut off before';
function chat(finish_reason: string | undefined, message: object, metered = true): Reply {
  const prompt_tokens = finish_reason === 'tool_calls' ? 37 : 53;
  const completion_tokens = finish_reason === 'tool_calls' ? 9 : 17;
  return {
    path: '/v1/chat/completions',
    body: {
      id: randomUUID(), model: 'openai', object: 'chat.completion', created: 1,
      choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }],
      ...(metered && { usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens } }),
    },
    meter: metered ? { input_tokens: prompt_tokens, output_tokens: completion_tokens } : null,
  };
}

type ToolProtocol = 'openai-responses' | 'anthropic' | 'ollama';
const complete = 'The sample mean is 6.';
function statsTurn(protocol: ToolProtocol, stage: 'tool' | 'answer', interrupted: boolean): Reply {
  const tool = stage === 'tool';
  const text = interrupted ? partial : complete;
  const meter = tool ? { input_tokens: 41, output_tokens: 9 } : { input_tokens: 83, output_tokens: 17 };
  const name = 'csv_stats';
  if (protocol === 'openai-responses') {
    // Even a completed envelope can contain an incomplete function call.
    const status = interrupted && !tool ? 'incomplete' : 'completed';
    const output = tool
      ? { type: 'function_call', name, call_id: 'call_stats', arguments: '{}', status: interrupted ? 'incomplete' : 'completed' }
      : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
    return { path: '/v1/responses', meter, body: {
      id: randomUUID(), object: 'response', model: protocol, status, output: [output],
      usage: { ...meter, total_tokens: meter.input_tokens + meter.output_tokens },
    } };
  }
  if (protocol === 'anthropic') {
    const content = tool ? { type: 'tool_use', id: 'tool_stats', name, input: {} } : { type: 'text', text };
    return { path: '/v1/messages', meter, body: {
      id: randomUUID(), type: 'message', role: 'assistant', model: protocol, content: [content],
      stop_reason: interrupted ? 'max_tokens' : tool ? 'tool_use' : 'end_turn',
      usage: { input_tokens: meter.input_tokens - 12, cache_read_input_tokens: 7, cache_creation_input_tokens: 5,
        output_tokens: meter.output_tokens },
    } };
  }
  const message = tool ? { content: '', tool_calls: [{ function: { name, arguments: {} } }] } : { content: text };
  return { path: '/api/chat', meter, body: {
    model: protocol, message: { role: 'assistant', ...message }, done: !(tool && interrupted),
    done_reason: interrupted ? (tool ? undefined : 'length') : 'stop',
    prompt_eval_count: meter.input_tokens, eval_count: meter.output_tokens,
  } };
}

test('explicitly interrupted generations cannot publish, delegate or invoke a tool', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  // Only the provider is a fixture. Preserve the exact completion markers
  // (including absent fields) across the real SDK and HTTP boundary.
  const requests: string[] = [];
  const bodies: string[] = [];
  const pending: Reply[] = [];
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString());
    requests.push(req.url!);
    const reply = pending.shift();
    if (!reply) { res.writeHead(500).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => http.close(() => resolve())));
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  process.env.MODEL_ALLOWED_ORIGINS = origin;
  const dir = await mkdtemp(join(tmpdir(), 'platform-completion-'));
  process.env.DATA_DIR = dir;
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { app, db, owner } = await fixture(t, { agentWorker: false });
  const { request } = client(app, owner);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const { user } = await request('GET', 'auth/me');
  const { id: project_id } = await request('POST', 'projects', { title: 'Completion', visibility: 'private' }, 201);
  const sdk = connectReading({ api, project_id, headers: owner });
  const { agents } = sdk;
  const key = randomKey();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
  async function profile(protocol: 'openai' | ToolProtocol): Promise<string> {
    const api_key = randomUUID();
    const binding = { protocol, base_url: protocol === 'ollama' ? origin : origin + '/v1', model: protocol, purpose: 'chat' };
    const secret = await encryptProviderSecret(key, api_key, binding);
    const { id } = await request('POST', 'providers', {
      vault_id: vault.id, name: protocol, scope: 'personal', ...binding, secret,
    }, 201);
    await request('POST', 'providers/' + id + '/grants', { mode: 'temporary', api_key }, 201);
    return id;
  }
  const provider_id = await profile('openai');
  const report: TaskSpec = { key: 'writer', kind: 'model', provider_id, goal: 'Write a report', output_kind: 'markdown' };
  const { readingHost } = await import('../../server/platform/reading.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const host = readingHost([]);

  async function run(input: AgentGroupInput, ...replies: Reply[]) {
    const before = requests.length;
    const initial = await agents.start(input);
    if (input.tasks[0].approval) {
      assert.equal(initial.status, 'waiting_approval');
      assert.equal(await processAgentTask(host), false);
      assert.equal(requests.length, before);
      await agents.act(initial.id, { action: 'approve', revision: initial.revision, task_key: input.tasks[0].key });
    }
    pending.push(...replies);
    assert.equal(await processAgentTask(host), true);
    assert.deepEqual(requests.slice(before), replies.map(reply => reply.path));
    const group = await agents.show(initial.id);
    assert.equal(group.tasks.length, 1);
    const row = group.tasks[0];
    const { items } = await agents.steps(group.id, row.run_id);
    const receipts = await db.query('SELECT status,input_tokens,output_tokens FROM model_usage WHERE job_id=$1 ORDER BY created_at',
      [row.run_id]);
    return { group, row, items, receipts: receipts.rows };
  }

  async function interrupted(input: AgentGroupInput, ...replies: Reply[]) {
    const { group, row, items, receipts } = await run(input, ...replies);
    assert.equal(group.status, 'failed');
    assert.equal(row.status, 'failed');
    assert.equal(row.error_code, 'model_incomplete');
    assert.equal(row.result, null);
    assert.ok(!JSON.stringify([group, items]).includes(partial));
    for (const sql of ['SELECT id FROM work_versions WHERE run_id=$1', 'SELECT id FROM agent_proposals WHERE job_id=$1',
      'SELECT version_id FROM agent_outputs WHERE job_id=$1']) {
      assert.equal((await db.query(sql, [row.run_id])).rowCount, 0);
    }
    // The parent intent owns the single turn, or only elapsed time when
    // actual provider calls appear as nested steps in the tool loop.
    assert.equal(items[0].status, 'failed');
    assert.equal(items[0].reason_code, 'model_incomplete');
    assert.equal(items[0].output, null);
    const calls = row.model_tools ? items.filter(step => step.kind === 'model' && step.seq > 1) : items;
    assert.equal(calls.length, replies.length);
    const actions = items.filter(step => step.kind === 'tool');
    assert.deepEqual(actions.map(step => [step.tool, step.status]), replies.length === 2 ? [['csv.stats', 'succeeded']] : []);
    assert.equal(row.charged.tool_calls, actions.length);
    assert.equal(receipts.length, replies.length);
    for (const [i, { meter }] of replies.entries()) {
      const last = i === replies.length - 1;
      const step = calls[i];
      assert.equal(step.status, last ? 'failed' : 'succeeded');
      if (last) {
        assert.equal(step.reason_code, 'model_incomplete');
        assert.equal(step.output, null);
      }
      assert.deepEqual(receipts[i], { status: last ? 'failed' : 'success',
        ...(meter ?? { input_tokens: null, output_tokens: null }) });
      assert.equal(step.usage.model_calls, 1);
      for (const field of ['input_tokens', 'output_tokens'] as const) {
        if (meter) assert.equal(step.usage[field], meter[field]);
        else {
          assert.ok(Number(step.reserved![field]) > 0);
          assert.equal(step.usage[field], step.reserved![field]);
          assert.equal(row.usage[field], undefined);
        }
      }
    }
    for (const field of ['model_calls', 'input_tokens', 'output_tokens', 'tool_calls'] as const) {
      const total = items.reduce((sum, step) => sum + Number(step.usage[field] ?? 0), 0);
      assert.equal(row.charged[field], total);
      assert.equal(group.charged[field], total);
      if (replies.every(reply => reply.meter)) assert.equal(row.usage[field] ?? 0, total);
    }
    return group;
  }

  const single = (task: TaskSpec): AgentGroupInput => ({ goal: 'Review', tasks: [task] });
  await t.test('Chat length rejects a partial Markdown report even with a paid receipt', async () => {
    await interrupted(single(report), chat('length', { content: partial }));
  });

  await t.test('Chat content_filter rejects even a syntactically complete JSON artifact', async () => {
    await interrupted(single({ ...report, output_kind: 'json' }), chat('content_filter', { content: JSON.stringify({ partial }) }));
    await interrupted(single(report), chat('content_filter', { content: null }));
  });

  await t.test('Responses incomplete cannot delegate a valid structured plan', async () => {
    const leader: TaskSpec = { key: 'lead', kind: 'plan', goal: 'Choose a writer', plan_format: 'json_schema',
      provider_id: await profile('openai-responses') };
    const text = JSON.stringify({ tasks: [{ key: report.key, goal: partial, depends_on: [], share_from: [] }] });
    await interrupted({ ...single(leader), mode: 'dynamic', agents: [report] }, {
      path: '/v1/responses',
      body: {
        id: 'resp_test', object: 'response', model: 'openai-responses', status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }],
        usage: { input_tokens: 62, output_tokens: 28, total_tokens: 90 },
      },
      meter: { input_tokens: 62, output_tokens: 28 },
    });
    assert.equal(await processAgentTask(host), false);
  });

  await t.test('Anthropic max_tokens after approval keeps the original and bills cached input once', async () => {
    const base = await sdk.save({ kind: 'markdown' }, 'Original draft.\n');
    await interrupted(single({ ...report, provider_id: await profile('anthropic'), approval: true,
      input_version_ids: [base.id], edit_version_id: base.id }), {
      path: '/v1/messages',
      body: {
        id: 'msg_test', type: 'message', role: 'assistant', model: 'anthropic', stop_reason: 'max_tokens',
        content: [{ type: 'text', text: partial }],
        usage: { input_tokens: 31, cache_creation_input_tokens: 13, cache_read_input_tokens: 11, output_tokens: 19 },
      },
      meter: { input_tokens: 55, output_tokens: 19 },
    });
    assert.equal(Buffer.from(await sdk.download(base.id)).toString(), 'Original draft.\n');
  });

  await t.test('a length-limited tool turn cannot dispatch even a well-formed call', async () => {
    await request('PUT', 'providers/' + provider_id + '/capabilities', { tools: true });
    const csv = await sdk.save({ kind: 'csv' }, 'sample,value\nA,4\nB,8\n');
    const stats = single({ ...report, model_tools: ['csv.stats'], input_version_ids: [csv.id] });
    const analyze = () => tools(call('csv_stats', {}));
    await interrupted(stats, chat('length', analyze()));
    await interrupted(stats, chat('tool_calls', analyze()), chat('length', { content: partial }));
  });

  await t.test('a missing usage report keeps the token reservation without claiming measured tokens', async () => {
    await interrupted(single(report), chat('length', { content: partial }, false));
  });

  await t.test('stop and historical Chat replies without a finish marker still publish', async () => {
    for (const reason of ['stop', undefined]) {
      const content = 'Complete report ' + (reason ?? 'legacy');
      const { group, row, receipts } = await run(single(report), chat(reason, { content }));
      assert.equal(group.status, 'succeeded', row.error_code ?? row.status);
      assert.equal(row.result?.text, content);
      assert.equal(Buffer.from(await sdk.download(row.result!.version_id!)).toString(), content);
      assert.deepEqual(receipts, [{ status: 'success', input_tokens: 53, output_tokens: 17 }]);
    }
  });

  await t.test('unmetered turns retain the model reservation and only bill tools that actually ran', async () => {
    await request('PUT', 'providers/' + provider_id + '/capabilities', { tools: true });
    const csv = await sdk.save({ kind: 'csv' }, 'sample,value\nA,4\nB,8\n');
    const stats = single({ ...report, model_tools: ['csv.stats'], input_version_ids: [csv.id] });
    const analyze = () => tools(call('csv_stats', {}));
    for (const previous of [0, 1]) {
      const prior = previous ? [chat('tool_calls', analyze())] : [];
      for (const code of ['model_incomplete', 'usage_missing']) {
        const reason = code === 'model_incomplete' ? 'length' : previous ? 'stop' : 'tool_calls';
        const missing = chat(reason, previous ? { content: partial } : analyze(), false);
        const { group, row, items, receipts } = await run(stats, ...prior, missing);
        assert.equal(group.status, 'failed');
        assert.equal(row.status, 'failed');
        assert.equal(row.error_code, code);
        assert.equal(row.result, null);
        assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [row.run_id])).rowCount, 0);
        assert.equal(row.charged.tool_calls, previous);
        assert.equal(row.usage.tool_calls, previous);
        assert.equal(row.usage.model_calls, previous || undefined);
        assert.equal(row.usage.input_tokens, prior[0]?.meter?.input_tokens);
        assert.equal(row.usage.output_tokens, prior[0]?.meter?.output_tokens);
        assert.equal(items.filter(step => step.kind === 'tool').length, previous);
        assert.equal(receipts.length, previous + 1);
        assert.equal(receipts[previous].input_tokens, null);
        assert.equal(receipts[previous].output_tokens, null);
        const last = items.at(-1)!;
        assert.equal(last.kind, 'model');
        assert.equal(last.status, 'failed');
        assert.equal(last.reason_code, code);
        assert.equal(last.output, null);
        for (const field of ['model_calls', 'input_tokens', 'output_tokens'] as const) {
          assert.equal(row.charged[field], row.budget[field]);
          assert.equal(group.charged[field], row.budget[field]);
          assert.equal(last.usage[field], last.reserved![field]);
        }
      }
    }
  });

  for (const protocol of ['openai-responses', 'anthropic', 'ollama'] as const) {
    await t.test(protocol + ' stops before dispatch or publication and replays one explicit retry only once', async () => {
      const id = await profile(protocol);
      await request('PUT', 'providers/' + id + '/capabilities', { tools: true });
      const csv = await sdk.save({ kind: 'csv' }, 'sample,value\nA,4\nB,8\n');
      const stats = single({ ...report, provider_id: id, model_tools: ['csv.stats'], input_version_ids: [csv.id],
        budget: { model_calls: 3, tool_calls: 1 } });
      const tool = statsTurn(protocol, 'tool', false);
      const answer = statsTurn(protocol, 'answer', false);
      const cut = statsTurn(protocol, 'tool', true);
      function checkContinuation() {
        const body = JSON.parse(bodies.at(-1)!);
        const last = (body.input ?? body.messages).at(-1);
        const result = JSON.parse(protocol === 'openai-responses' ? last.output
          : protocol === 'anthropic' ? last.content[0].content : last.content);
        assert.equal(result.version_id, csv.id);
        assert.equal(result.statistics.columns[1].mean, 6);
      }

      // Truncating the answer cannot refund the already executed CSV operation.
      const spent = await interrupted(stats, tool, statsTurn(protocol, 'answer', true));
      checkContinuation();
      assert.equal(spent.tasks[0].retry_blocked_by, 'budget_exhausted');
      const retry = { action: 'retry' as const, task_key: report.key, revision: spent.revision };
      await assert.rejects(agents.act(spent.id, retry), { status: 409, code: 'budget_exhausted' });
      assert.equal(await processAgentTask(host), false);

      // A truncated tool request used one model call and no tool credit.
      const failed = await interrupted(stats, cut);
      const first = failed.tasks[0];
      assert.equal(first.reconciliation, undefined);
      assert.equal(await processAgentTask(host), false);
      const before = requests.length;
      const action = { ...retry, revision: failed.revision };
      await agents.act(failed.id, action);
      pending.push(tool, answer);
      assert.equal(await processAgentTask(host), true);
      const done = await agents.act(failed.id, action);
      assert.equal(await processAgentTask(host), false);
      assert.deepEqual(requests.slice(before), [tool.path, answer.path]);
      checkContinuation();
      const row = done.tasks[0];
      assert.equal(done.status, 'succeeded', row.error_code ?? row.status);
      assert.equal(row.run_id, first.run_id);
      assert.equal(row.attempts, 2);
      assert.equal(Buffer.from(await sdk.download(row.result!.version_id!)).toString(), complete);
      const versions = await db.query('SELECT id FROM work_versions WHERE run_id=$1', [row.run_id]);
      assert.deepEqual(versions.rows, [{ id: row.result!.version_id }]);
      const { items } = await agents.steps(done.id, row.run_id);
      assert.deepEqual(items.filter(step => step.kind === 'tool').map(step => [step.attempt, step.tool, step.status]),
        [[2, 'csv.stats', 'succeeded']]);
      const receipts = await db.query('SELECT status,input_tokens,output_tokens FROM model_usage WHERE job_id=$1 ORDER BY created_at',
        [row.run_id]);
      assert.deepEqual(receipts.rows, [cut, tool, answer].map((turn, i) => ({ status: i ? 'success' : 'failed', ...turn.meter })));
      const expected = { model_calls: 3, tool_calls: 1, input_tokens: 165, output_tokens: 35 };
      for (const field of Object.keys(expected) as (keyof typeof expected)[]) {
        assert.equal(row.usage[field], expected[field]);
        assert.equal(row.charged[field], expected[field]);
        assert.equal(done.charged[field], expected[field]);
        assert.equal(items.reduce((n, step) => n + Number(step.usage[field] ?? 0), 0), expected[field]);
      }
    });
  }
});
