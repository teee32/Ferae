// Opt-in real CPU model and Ferae database. No provider fixture or scripted
// answers. Use the pinned artifacts in docs/agent-platform-local-model.md.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.ts';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.ts';
import { fixture } from '../domain/database.ts';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { toolModel } from './platform-acceptance-local-runtime.mjs';

const goal = 'What is the mean of the value column? Use csv_stats once with no arguments. After receiving the result, report the mean.';
const values = [31, 43];
const mean = values.reduce((a, b) => a + b) / values.length;

function verifyExchange(turns, csv) {
  const [initial, final] = turns;
  for (const { request } of turns) {
    assert.deepEqual(request.tools.map(tool => tool.function.name), ['csv_stats']);
    assert.ok(!request.tool_choice || request.tool_choice === 'auto');
  }
  assert.deepEqual(initial.request.messages.map(m => m.role), ['system', 'user']);
  const initialContext = JSON.parse(initial.request.messages[1].content);
  assert.equal(initialContext.goal, goal);
  assert.deepEqual(initialContext.files, []);
  assert.deepEqual(initialContext.upstream, []);
  assert.ok(!JSON.stringify(initial.request.messages).includes(String(mean)));
  assert.equal(initial.choice.finish_reason, 'tool_calls');
  assert.equal(initial.choice.message.tool_calls.length, 1);
  const [call] = initial.choice.message.tool_calls;
  assert.ok(call.id);
  assert.equal(call.type, 'function');
  assert.equal(call.function.name, 'csv_stats');
  assert.deepEqual(JSON.parse(call.function.arguments), {});
  const { messages } = final.request;
  assert.deepEqual(messages.map(m => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.deepEqual(messages.slice(0, 2), initial.request.messages);
  assert.equal(messages[2].tool_calls.length, 1);
  assert.equal(messages[2].tool_calls[0].id, call.id);
  assert.equal(messages[2].tool_calls[0].function.name, call.function.name);
  assert.deepEqual(JSON.parse(messages[2].tool_calls[0].function.arguments), {});
  assert.equal(messages[3].tool_call_id, call.id);
  const receipt = JSON.parse(messages[3].content);
  assert.equal(receipt.version_id, csv.id);
  assert.equal(receipt.statistics.rows, values.length);
  assert.deepEqual(receipt.statistics.columns.find(col => col.name === 'value'), {
    name: 'value', count: values.length, min: Math.min(...values), max: Math.max(...values), mean,
  });
  assert.equal(final.choice.finish_reason, 'stop');
  assert.equal(final.choice.message.tool_calls?.length ?? 0, 0);
  return receipt;
}

test('Qwen chooses csv_stats, reads only the authorized statistics, and reports the measured mean', async t => {
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  assert.equal(process.env.NODE_ENV, 'test');
  for (const name of ['DATABASE_URL', 'DATA_DIR', 'MASTER_KEY', 'BOOTSTRAP_TOKEN', 'MODEL_ALLOWED_ORIGINS']) {
    assert.ok(!process.env[name + '_FILE'], 'Use a clean test environment');
  }
  requireDisposableDatabase();
  const database = new URL(process.env.DATABASE_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(database.protocol));
  assert.ok(['localhost', '127.0.0.1'].includes(database.hostname) && !database.search && !database.hash);
  process.env.MASTER_KEY = randomBytes(32).toString('base64');
  const server = await toolModel(t);
  process.env.MODEL_ALLOWED_ORIGINS = server.origin;
  process.env.FERAE_AGENT_CONCURRENCY = '1';
  const { app, owner, member, db } = await fixture(t, { agentWorker: true });
  const api = await app.listen({ host: '127.0.0.1', port: Number(process.env.FERAE_TEST_READING_PORT || 0) }) + '/api/v1';
  const rowMarker = 'private-row-' + randomUUID();
  const hidden = 'unselected-file-' + randomUUID();
  function privateDataCheck(value) {
    const json = JSON.stringify(value);
    for (const item of [server.token, owner.cookie.split('=')[1], rowMarker, hidden]) {
      assert.ok(!json.includes(item), 'Unexpected private data in exchange or API response');
    }
  }
  async function request(method, path, body) {
    const res = await fetch(api + path, {
      method, redirect: 'error', headers: { ...owner, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    assert.equal(res.status, method === 'POST' ? 201 : 200, path);
    const data = await res.json();
    privateDataCheck(data);
    return data;
  }
  const { user } = await request('GET', '/auth/me');
  const { id: project_id } = await request('POST', '/projects', { title: 'Local tool acceptance', visibility: 'private' });
  const sdk = connectReading({ api, project_id, headers: owner });
  const { agents } = sdk;
  const key = randomKey();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('POST', '/vaults', { name: 'Local tools', scope: 'personal', envelopes: [envelope] });
  const binding = { protocol: 'openai', base_url: server.origin + '/v1', model: server.model, purpose: 'chat' };
  const secret = await encryptProviderSecret(key, server.token, binding);
  const provider = await request('POST', '/providers', { vault_id: vault.id, name: server.model, scope: 'personal', ...binding, secret });
  const profile = '/providers/' + provider.id;
  const grant = await request('POST', profile + '/grants', { mode: 'temporary', api_key: server.token });
  assert.equal(grant.revision_id, provider.revision_id);
  const csv = await sdk.save({ kind: 'csv' }, 'sample,value\n' + values.map((v, i) => rowMarker + i + ',' + v + '\n').join(''));
  const other = await sdk.save({ kind: 'markdown' }, hidden);
  const graph = { goal: 'Analyze the selected CSV', max_concurrency: 1, tasks: [{
    key: 'analyze', kind: 'model', provider_id: provider.id, goal, output_kind: 'markdown',
    model_tools: ['csv.stats'], input_version_ids: [csv.id],
    budget: { model_calls: 2, tool_calls: 1, input_tokens: 8192, output_tokens: 256, wall_seconds: 120 },
  }] };
  const confirm = tools => request('PUT', profile + '/capabilities', { revision_id: provider.revision_id, tools });
  const enabled = async () => (await agents.options()).models.find(m => m.id === provider.id)?.tools;
  assert.equal(await enabled(), false);
  await assert.rejects(agents.start(graph), { code: 'tools_capability_required' });
  const confirmation = await confirm(true);
  assert.equal(confirmation.source, 'manual');
  assert.equal(confirmation.revision_id, provider.revision_id);
  assert.equal(confirmation.tools, true);
  assert.equal(await enabled(), true);
  assert.equal(server.calls.length, 0);
  assert.deepEqual(await server.counters(), { prompt: 0, generated: 0 });
  const requestId = randomUUID();
  const start = await agents.start(graph, requestId);
  const events = [];
  for await (const event of agents.watch(start.id, '0', AbortSignal.timeout(120_000))) events.push(event);
  const done = await agents.show(start.id);
  const [task] = done.tasks;
  const { items } = await agents.steps(done.id, task.run_id);
  privateDataCheck([events, done, items]);
  const metrics = await server.counters();
  const turns = server.calls.map(call => {
    const request = JSON.parse(Buffer.concat(call.request).toString('utf8'));
    const response = JSON.parse(Buffer.concat(call.response).toString('utf8'));
    privateDataCheck([request, response]);
    assert.ok(!JSON.stringify(request).includes(other.id));
    assert.equal(request.model, server.model);
    assert.equal(response.model, server.model);
    const { prompt_n, predicted_n, cache_n } = response.timings;
    assert.equal(cache_n, 0);
    assert.equal(prompt_n, response.usage.prompt_tokens);
    assert.equal(predicted_n, response.usage.completion_tokens);
    return { request, choice: response.choices[0], input_tokens: prompt_n, output_tokens: predicted_n };
  });
  t.diagnostic(JSON.stringify({ model: server.model, gguf: server.sha256, parameters: server.parameters, metrics,
    status: task.status, error: task.error_code, steps: items.map(s => s.tool),
    turns: turns.map(({ choice, input_tokens, output_tokens }) => ({
      input_tokens, output_tokens, reason: choice.finish_reason, calls: choice.message.tool_calls?.map(c => c.function.name),
    })) }));
  assert.equal(done.status, 'succeeded', task.error_code ?? task.status);
  assert.equal(task.attempts, 1);
  assert.equal(task.provider_revision_id, provider.revision_id);
  assert.deepEqual(task.model_tools, ['csv.stats']);
  assert.equal(turns.length, 2);
  const receipt = verifyExchange(turns, csv);
  assert.deepEqual(items.map(s => s.tool), ['model.agent', server.model, 'csv.stats', server.model]);
  assert.ok(items.every(s => s.status === 'succeeded'));
  assert.ok(events.some(e => e.stage === 'csv.stats'));
  assert.deepEqual(items[2].pins.input_version_ids, [csv.id]);
  assert.deepEqual(items[2].output, receipt);
  assert.equal(items[1].output.requested_calls, 1);
  assert.equal(items[3].output.requested_calls, 0);
  assert.ok(server.calls[0].end <= server.calls[1].start);
  const { rows } = await db.query(`SELECT input_tokens,output_tokens,latency_ms,status FROM model_usage
    WHERE job_id=$1 AND grant_id=$2 AND provider_id=$3 AND project_id=$4 AND revision_id=$5 AND model=$6 AND user_id=$7
    ORDER BY created_at`, [task.run_id, grant.id, provider.id, project_id, provider.revision_id, server.model, user.id]);
  assert.equal(rows.length, 2);
  for (const [i, turn] of turns.entries()) {
    const step = items[i === 0 ? 1 : 3];
    assert.equal(rows[i].status, 'success');
    assert.equal(step.pins.provider_revision_id, provider.revision_id);
    for (const field of ['input_tokens', 'output_tokens']) {
      assert.ok(turn[field] > 0);
      assert.equal(turn[field], rows[i][field]);
      assert.equal(turn[field], step.usage[field]);
    }
  }
  const totals = { model_calls: 2, tool_calls: 1, input_tokens: metrics.prompt, output_tokens: metrics.generated };
  for (const [field, total] of Object.entries(totals)) {
    assert.equal(task.usage[field], total);
    assert.equal(done.charged[field], total);
    assert.equal(items.reduce((n, s) => n + (s.usage[field] ?? 0), 0), total);
  }
  const file = await sdk.version(task.result.version_id);
  assert.deepEqual(file.input_version_ids, [csv.id]);
  const bytes = Buffer.from(await sdk.download(file.id));
  const text = bytes.toString('utf8');
  assert.equal(text, turns[1].choice.message.content);
  assert.equal(text, task.result.text);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
  t.diagnostic(JSON.stringify({ text, mean, latency_ms: rows.map(row => row.latency_ms), output_sha256: file.sha256 }));
  const numbers = text.match(/[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?/gi) ?? [];
  assert.ok(numbers.map(Number).includes(mean), 'The model did not report the measured mean');
  await assert.rejects(connectReading({ api, project_id, headers: member }).agents.steps(done.id, task.run_id), { status: 404 });
  const replay = await agents.start(graph, requestId);
  assert.equal(replay.id, done.id);
  assert.equal(replay.tasks[0].run_id, task.run_id);
  assert.equal(replay.tasks[0].result.version_id, file.id);
  await confirm(false);
  await assert.rejects(agents.start(graph), { code: 'tools_capability_required' });
  await request('DELETE', '/grants/' + grant.id);
  await assert.rejects(agents.start(graph), { code: 'authorization_required' });
  assert.equal(server.calls.length, 2);
  assert.deepEqual((await agents.steps(done.id, task.run_id)).items, items);
  assert.deepEqual(await server.counters(), metrics);
  assert.equal((await db.query('SELECT id FROM model_usage WHERE project_id=$1', [project_id])).rowCount, 2);
  const versions = await db.query('SELECT id FROM work_versions WHERE run_id=$1 AND sealed_at IS NOT NULL', [task.run_id]);
  assert.deepEqual(versions.rows, [{ id: file.id }]);
});
