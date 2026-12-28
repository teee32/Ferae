// Offline, opt-in acceptance. See docs/agent-platform-local-model.md for the
// exact upstream releases. This file is deliberately outside the default glob.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.ts';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.ts';
import { fixture } from '../domain/database.ts';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { localModels } from './platform-acceptance-local-runtime.mjs';

const parallel = process.env.FERAE_TEST_LLAMA_GGUF_2 !== undefined;
const samples = [
  ['France', 'The capital of France is Paris.', 'What is the capital of France? Answer with one word.', /\bParis\b/i],
  ['Planet', 'The largest planet in the solar system is Jupiter.', 'What is the largest planet in the solar system? Answer with one word.', /\bJupiter\b/i],
];

function verifyCall(call, model, task, sample) {
  const request = JSON.parse(Buffer.concat(call.request).toString('utf8'));
  const response = JSON.parse(Buffer.concat(call.response).toString('utf8'));
  assert.equal(request.model, model);
  assert.equal(response.model, model);
  assert.equal(request.max_tokens, task.budget.output_tokens);
  assert.deepEqual(request.messages.map(m => m.role), ['system', 'user']);
  const context = JSON.parse(request.messages[1].content);
  assert.equal(context.goal, sample[2]);
  assert.deepEqual(context.files, [{ id: task.input_version_ids[0], kind: 'txt', text: sample[1] }]);
  assert.deepEqual(context.upstream, []);
  assert.deepEqual(context.evidence, []);
  assert.equal(response.choices[0].message.content, task.result.text);
  assert.equal(response.usage.prompt_tokens, task.usage.input_tokens);
  assert.equal(response.usage.completion_tokens, task.usage.output_tokens);
  const { cache_n, prompt_n, predicted_n, prompt_ms, predicted_ms } = response.timings;
  assert.equal(cache_n, 0);
  assert.equal(prompt_n, task.usage.input_tokens);
  assert.equal(predicted_n, task.usage.output_tokens);
  const duration = prompt_ms + predicted_ms;
  assert.ok(duration > 0 && duration <= call.end - call.start);
  return { start: call.start, end: call.end, duration };
}

function verifyTiming(t, steps, calls) {
  const overlap = pair => Math.min(...pair.map(x => x.end)) - Math.max(...pair.map(x => x.start));
  const stepOverlap = overlap(steps);
  const httpOverlap = overlap(calls);
  if (!parallel) {
    assert.ok(steps[0].end <= steps[1].start && calls[0].end <= calls[1].start);
    return;
  }
  // Both llama.cpp processing intervals must fit inside the same measured
  // envelope. Any excess in their summed durations proves at least that much
  // wall-clock overlap, even if the relays or the host queue requests.
  const envelope = Math.max(...calls.map(c => c.end)) - Math.min(...calls.map(c => c.start));
  const minimumOverlap = calls[0].duration + calls[1].duration - envelope;
  t.diagnostic(JSON.stringify({ step_overlap_ms: stepOverlap, http_overlap_ms: Math.floor(httpOverlap),
    native_overlap_min_ms: Math.floor(minimumOverlap) }));
  assert.ok(stepOverlap > 0 && httpOverlap > 0 && minimumOverlap > 0, 'No demonstrated concurrent inference');
}

const mode = parallel ? 'two concurrent CPU models' : 'one CPU model with serial approval';
test(mode + ' matches Ferae steps, usage ledger and immutable outputs', async t => {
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
  const servers = await localModels(t, parallel);
  process.env.MODEL_ALLOWED_ORIGINS = servers.map(s => s.origin).join(',');
  process.env.FERAE_AGENT_CONCURRENCY = String(servers.length);
  const { app, owner, db } = await fixture(t, { agentWorker: true });
  const origin = await app.listen({ host: '127.0.0.1', port: Number(process.env.FERAE_TEST_READING_PORT || 0) });
  const api = origin + '/api/v1';
  function noCredentials(value) {
    const text = JSON.stringify(value);
    assert.ok(servers.every(s => !text.includes(s.token)) && !text.includes(owner.cookie.split('=')[1]));
  }
  async function request(path, data) {
    const response = await fetch(api + path, {
      method: data ? 'POST' : 'GET', redirect: 'error',
      headers: { ...owner, ...(data ? { 'content-type': 'application/json' } : {}) },
      body: data && JSON.stringify(data),
    });
    assert.equal(response.status, data ? 201 : 200, path);
    const result = await response.json();
    noCredentials(result);
    return result;
  }
  const { user } = await request('/auth/me');
  const { id: project } = await request('/projects', { title: 'Local CPU acceptance', visibility: 'private' });
  const sdk = connectReading({ api, project_id: project, headers: owner });
  const key = randomKey();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('/vaults', { name: 'Local acceptance', scope: 'personal', envelopes: [envelope] });
  const providers = [];
  for (const { model, origin, token } of servers) {
    const binding = { protocol: 'openai', base_url: origin + '/v1', model, purpose: 'chat' };
    const secret = await encryptProviderSecret(key, token, binding);
    providers.push(await request('/providers', { vault_id: vault.id, name: model, scope: 'personal', ...binding, secret }));
  }
  const tasks = [];
  const serverIndex = i => parallel ? i : 0;
  for (const [i, [name, text, goal]] of samples.entries()) {
    const input = await sdk.save({ kind: 'txt' }, text);
    tasks.push({
      key: name, kind: 'model', goal, input_version_ids: [input.id], output_kind: 'markdown',
      provider_id: providers[serverIndex(i)].id,
      budget: { model_calls: 1, input_tokens: 1536, output_tokens: 24, wall_seconds: 90 },
    });
  }
  if (!parallel) {
    tasks[1].approval = true;
    tasks[1].depends_on = [tasks[0].key];
  }
  const group = { goal: 'Read two independent synthetic facts', max_concurrency: servers.length, tasks };
  const grants = [], previous = [];
  for (const [i, server] of servers.entries()) {
    // Before all providers are authorized, even a partially usable graph
    // must fail atomically and leave no billable model calls.
    await assert.rejects(sdk.agents.start(group), { status: 409 });
    assert.ok(!(await sdk.agents.options()).models.some(m => m.id === providers[i].id));
    const grant = await request('/providers/' + providers[i].id + '/grants', { mode: 'temporary', api_key: server.token });
    assert.equal(grant.revision_id, providers[i].revision_id);
    grants.push(grant);
    assert.ok((await sdk.agents.options()).models.some(m => m.id === providers[i].id && m.model === server.model));
    previous.push({ prompt: 0, generated: 0 });
  }
  for (const [i, server] of servers.entries()) assert.deepEqual(await server.counters(), previous[i]);
  const completed = [];
  const requestId = randomUUID();
  const start = await sdk.agents.start(group, requestId);
  assert.equal((await sdk.agents.start(group, requestId)).id, start.id);
  for await (const event of sdk.agents.watch(start.id, '0', AbortSignal.timeout(120_000))) {
    noCredentials(event);
    if (event.kind !== 'succeeded' || !event.task_key) continue;
    const snapshot = await sdk.agents.show(start.id);
    const task = snapshot.tasks.find(item => item.key === event.task_key);
    const i = providers.findIndex(p => p.id === task.provider_id);
    const current = await servers[i].counters();
    assert.equal(current.prompt - previous[i].prompt, task.usage.input_tokens);
    assert.equal(current.generated - previous[i].generated, task.usage.output_tokens);
    previous[i] = current;
    completed.push(task.key);
    if (!parallel && task.key === tasks[0].key) {
      assert.equal(snapshot.tasks[1].status, 'waiting_approval');
      await sdk.agents.act(start.id, { action: 'approve', task_key: tasks[1].key, revision: snapshot.revision });
    }
  }
  const done = await sdk.agents.show(start.id);
  noCredentials(done);
  assert.equal(done.status, 'succeeded', JSON.stringify(done.tasks.map(task => [task.status, task.error_code])));
  assert.equal(done.tasks.length, 2);
  assert.deepEqual(parallel ? completed.sort() : completed, ['France', 'Planet']);
  const calls = [], steps = [];
  for (const [i, sample] of samples.entries()) {
    const task = done.tasks.find(item => item.key === sample[0]);
    const index = serverIndex(i);
    const server = servers[index], grant = grants[index];
    assert.equal(task.provider_id, grant.provider_id);
    assert.equal(task.provider_revision_id, grant.revision_id);
    assert.deepEqual(task.input_version_ids, tasks[i].input_version_ids);
    assert.equal(task.status, 'succeeded');
    assert.equal(task.attempts, 1);
    assert.equal(task.usage.model_calls, 1);
    const { input_tokens: prompt, output_tokens: generated } = task.usage;
    assert.ok(prompt > 0 && generated > 0 && generated <= 24);
    const call = server.calls[parallel ? 0 : i];
    const body = Buffer.concat(call.request).toString('utf8');
    noCredentials(body);
    assert.ok(!body.includes(samples[1 - i][1]) && !body.includes(tasks[1 - i].input_version_ids[0]));
    const measured = verifyCall(call, server.model, task, sample);
    calls.push(measured);
    const { items } = await sdk.agents.steps(done.id, task.run_id);
    noCredentials(items);
    assert.equal(items.length, 1);
    const [step] = items;
    assert.equal(step.status, 'succeeded');
    assert.equal(step.pins.provider_revision_id, grant.revision_id);
    assert.deepEqual(step.pins.input_version_ids, task.input_version_ids);
    assert.equal(step.usage.input_tokens, prompt);
    assert.equal(step.usage.output_tokens, generated);
    steps.push({ start: Date.parse(step.started_at), end: Date.parse(step.finished_at) });
    const ledger = await db.query(`SELECT input_tokens,output_tokens,status,latency_ms FROM model_usage
      WHERE job_id=$1 AND grant_id=$2 AND provider_id=$3 AND project_id=$4 AND revision_id=$5 AND model=$6 AND user_id=$7`,
    [task.run_id, grant.id, grant.provider_id, project, grant.revision_id, server.model, user.id]);
    assert.equal(ledger.rowCount, 1);
    const row = ledger.rows[0];
    assert.equal(row.status, 'success');
    assert.equal(row.input_tokens, prompt);
    assert.equal(row.output_tokens, generated);
    const output = await sdk.version(task.result.version_id);
    assert.deepEqual(output.input_version_ids, task.input_version_ids);
    const bytes = Buffer.from(await sdk.download(output.id));
    const text = bytes.toString('utf8');
    noCredentials(text);
    assert.equal(text, task.result.text);
    assert.match(text, sample[3]);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), output.sha256);
    t.diagnostic(JSON.stringify({ key: task.key, model: server.model, parameters: server.parameters, gguf: server.sha256,
      text, output_sha256: output.sha256, prompt, generated, latency_ms: row.latency_ms, native_ms: Math.floor(measured.duration) }));
  }
  verifyTiming(t, steps, calls);
  const replay = await sdk.agents.start(group, requestId);
  assert.equal(replay.id, done.id);
  const ids = group => group.tasks.map(task => [task.run_id, task.result.version_id]);
  assert.deepEqual(ids(replay), ids(done));
  const sealed = await db.query('SELECT run_id,id FROM work_versions WHERE run_id=ANY($1::uuid[]) AND sealed_at IS NOT NULL',
    [done.tasks.map(task => task.run_id)]);
  assert.equal(sealed.rowCount, 2);
  assert.deepEqual(sealed.rows.map(r => [r.run_id, r.id]).sort(), ids(done).sort());
  for (const [i, grant] of grants.entries()) {
    const revoked = await fetch(api + '/grants/' + grant.id, { method: 'DELETE', headers: owner, redirect: 'error' });
    assert.equal(revoked.status, 200);
    await revoked.body?.cancel();
    const enabled = (await sdk.agents.options()).models.map(m => m.id);
    assert.deepEqual(enabled, providers.slice(i + 1).map(p => p.id));
    await assert.rejects(sdk.agents.start({ goal: group.goal, tasks: [tasks[i]] }), { status: 409 });
  }
  await assert.rejects(sdk.agents.start(group), { status: 409 });
  assert.equal((await db.query('SELECT job_id FROM model_usage WHERE project_id=$1', [project])).rowCount, 2);
  for (const [i, server] of servers.entries()) {
    const after = await server.counters();
    assert.deepEqual(after, previous[i]);
    assert.equal(server.calls.length, parallel ? 1 : 2);
    t.diagnostic(JSON.stringify({ model: server.model, llama_metrics: after, calls: server.calls.length }));
  }
});
