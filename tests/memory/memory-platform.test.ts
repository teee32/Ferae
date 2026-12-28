import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { parseGroup, parseSpec } from '../../server/platform/orchestration/policy.js';
import type { AgentGroup, TaskSpec } from '../../server/platform/orchestration/types.js';
import { fixture } from '../domain/database.js';
import { until } from '../agents/platform-client.js';

test('agent memory is a strict, per-node capability and cannot travel over a result edge', () => {
  const memory = { mode: 'selected', agent_id: randomUUID(), items: [{ id: randomUUID(), version: 1 }] };
  const model = { key: 'one', goal: 'Read', kind: 'model', provider_id: randomUUID() };
  const selected = { ...model, memory };
  const next = { ...model, key: 'two', depends_on: ['one'] };
  assert.deepEqual(parseGroup({ goal: 'Test', tasks: [selected, next] }).tasks[0].memory, memory);
  for (const invalid of [
    { ...memory, items: [] }, { ...memory, items: [...memory.items, ...memory.items] },
    { ...memory, mode: 'off' }, { ...memory, mode: 'auto' }, { ...memory, text: 'not accepted' },
    { mode: 'off', agent_id: randomUUID() }, { mode: 'selected' },
  ]) assert.throws(() => parseSpec({ ...model, memory: invalid }), { code: 'invalid_agent_request' });

  const conflict = { code: 'context_forbidden' };
  const edit = randomUUID();
  for (const unsafe of [
    { kind: 'plan' }, { kind: 'summary', share_from: ['two'] }, { output_kind: 'txt' },
    { edit_version_id: edit, input_version_ids: [edit] },
    { model_tools: ['library.search'], document_ids: [randomUUID()] },
    { approval: true, skill: { installation_id: randomUUID(), package_id: randomUUID(), grant_revision: 1,
      name: 'assist', sha256: 'a'.repeat(64) } },
  ]) assert.throws(() => parseSpec({ ...selected, ...unsafe }), conflict);
  assert.throws(() => parseSpec({ kind: 'tool', key: 'run', goal: 'Run', tool: 'csv.stats', memory }), conflict);
  assert.throws(() => parseGroup({ goal: 'Test', tasks: [selected, { ...next, share_from: ['one'] }] }), conflict);
  assert.throws(() => parseGroup({ mode: 'dynamic', goal: 'Test', tasks: [{ ...model, kind: 'plan' }],
    agents: [{ ...next, memory }] }), conflict);
  // Turning it off never disables the existing explicit transfer protocol.
  parseGroup({ goal: 'Test', tasks: [{ ...model, memory: { mode: 'off' } }, { ...next, share_from: ['one'] }] });
});

type Wire = { messages: { role: string; content: string }[]; max_tokens: number };
type Entry = { id: string; version: number };
const selected = ({ id, version }: Entry, agent_id?: string) =>
  ({ mode: 'selected' as const, items: [{ id, version }], agent_id });

test('private agent recall, graph edits, cancellation and revocation over HTTP', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90_000,
}, async t => {
  // Only the model is a protocol fixture. Keep an exact wire record and
  // deliberately echo private data so visibility cannot rely on the model.
  const calls: Wire[] = [];
  let rejectNext = false;
  let gate: ReturnType<typeof pauseModel> | undefined;
  function pauseModel() {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    return { entered, resume };
  }
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body: Wire = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    const current = gate;
    if (current) {
      current.entered.resolve();
      await current.resume.promise;
    }
    if (rejectNext) {
      rejectNext = false;
      res.writeHead(400, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    const data = JSON.parse(body.messages.find(message => message.role === 'user')!.content);
    const content = data.agents ? JSON.stringify([{ key: data.agents[0].key, goal: data.agents[0].goal,
      depends_on: [], share_from: [] }]) : data.memory ?? 'ordinary response';
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: randomUUID(), model: 'memory-wire', object: 'chat.completion', created: 1,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 99, completion_tokens: 17, total_tokens: 116 },
    }));
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    gate?.resume.resolve();
    http.closeAllConnections();
    return new Promise<void>(resolve => http.close(() => resolve()));
  });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  process.env.MODEL_ALLOWED_ORIGINS = origin;
  const { app, db, owner, member } = await fixture(t, { agentWorker: false });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1/';
  const { readingHost } = await import('../../server/platform/reading.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const host = readingHost([]);
  async function request(method: string, path: string, payload?: object, status = 200,
    headers: Record<string, string> = {}, session = member) {
    const response = await fetch(api + path, {
      method, headers: { ...session, ...headers, ...(payload && { 'content-type': 'application/json' }) },
      body: payload && JSON.stringify(payload),
    });
    assert.match(response.headers.get('cache-control') ?? '', /no-store/u);
    assert.equal(response.headers.get('cdn-cache-control'), 'no-store');
    const result = await response.json();
    assert.equal(response.status, status,
      [method, path, response.status, result.error?.code, result.error?.message].join(' '));
    return result;
  }
  const { user } = await request('GET', 'auth/me');
  const { id: project_id } = await request('POST', 'projects', { title: 'Shared project', visibility: 'workspace' }, 201);
  const key = randomKey();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
  const binding = { protocol: 'openai', base_url: origin + '/v1', model: 'memory-wire', purpose: 'chat' };
  const api_key = randomUUID();
  const secret = await encryptProviderSecret(key, api_key, binding);
  const { id: provider_id } = await request('POST', 'providers', {
    vault_id: vault.id, name: 'Protocol', scope: 'personal', ...binding, secret,
  }, 201);
  const grant = await request('POST', 'providers/' + provider_id + '/grants', { mode: 'temporary', api_key }, 201);
  const prefix = 'projects/' + project_id;
  const revision = (await request('GET', prefix + '/agent-options')).models[0].revision_id;
  const model: TaskSpec = { key: 'writer', goal: 'Write a short summary', kind: 'model', provider_id };
  const group = (tasks: TaskSpec[], token = randomUUID()): Promise<AgentGroup> =>
    request('POST', prefix + '/agent-groups', { goal: 'Assist', tasks }, 202, { 'idempotency-key': token });
  const view = (id: string): Promise<AgentGroup> => request('GET', 'agent-groups/' + id);
  const act = (g: AgentGroup, action: object, status = 200) =>
    request('POST', 'agent-groups/' + g.id + '/actions', { revision: g.revision, ...action }, status);
  // The scheduler uses SKIP LOCKED. An in-flight heartbeat from the previous
  // turn may still hold the group briefly after settlement.
  const step = () => until(() => processAgentTask(host), claimed => claimed, 5_000);
  const wire = (call = calls.at(-1)!) => JSON.parse(call.messages.find(message => message.role === 'user')!.content);
  const uses = (id: string) => request('GET', 'memory/uses/agent_job/' + id);
  const entry = (content: string, scope: object = {}): Promise<Entry> => request('POST', 'memory/items', {
    category: 'preference', content, importance: 4, confirmed: true, policy: 'auto', ...scope,
  }, 201);
  const forget = (item: Entry) => request('DELETE', 'memory/items/' + item.id, { expected_version: item.version });
  const follow = { ...model, key: 'second', depends_on: ['writer'] };
  const share = { ...follow, share_from: ['writer'] };
  const global = 'Private marker LIME. Please answer in Chinese.';
  const privateA = 'Private marker OPAL. Use short paragraphs.';
  const privateB = 'Private marker JADE. Use numbered lists.';

  const legacy = await group([model]);
  await step();
  assert.equal((await view(legacy.id)).status, 'succeeded');
  assert.equal(wire().memory, undefined);
  await request('PATCH', 'memory/settings', {
    expected_version: 0, enabled: true, across_projects: true, provider_revision_ids: [revision],
  });
  const preference = await entry(global, { slot: 'language' });
  const persona = (name: string) => request('POST', 'memory/agents', {
    name, role: 'writer', template_key: 'same-template', template_version: '1',
  }, 201);
  const a = await persona('A'), b = await persona('B');
  const first = await entry(privateA, { slot: 'format', agent_id: a.id, project_id });
  const second = await entry(privateB, { slot: 'format', agent_id: b.id, project_id });

  await t.test('a valid model grant cannot replace consent to send memory to that revision', async () => {
    const queued = await group([{ ...model, memory: selected(first, a.id) }]);
    const count = calls.length;
    await request('PATCH', 'memory/settings', { expected_version: 1, provider_revision_ids: [] });
    try {
      await step();
      const refused = (await view(queued.id)).tasks[0];
      assert.equal(refused.error_code, 'memory_unavailable');
      assert.equal(refused.charged.model_calls, 0);
      assert.equal(calls.length, count);
      const ordinary = await group([model]);
      await step();
      assert.equal((await view(ordinary.id)).status, 'succeeded');
      assert.equal(wire().memory, undefined);
    } finally {
      await request('PATCH', 'memory/settings', { expected_version: 2, provider_revision_ids: [revision] });
    }
  });

  await t.test('a dynamic planner and its selected role receive neither private data nor memory bindings', async () => {
    const dynamic = { goal: 'Choose a role', mode: 'dynamic', tasks: [{ ...model, key: 'plan', kind: 'plan' }] };
    const denied = await request('POST', prefix + '/agent-groups',
      { ...dynamic, agents: [{ ...model, memory: selected(second, b.id) }] }, 400, { 'idempotency-key': randomUUID() });
    assert.equal(denied.error.code, 'context_forbidden');
    const graph = await request('POST', prefix + '/agent-groups',
      { ...dynamic, agents: [model] }, 202, { 'idempotency-key': randomUUID() });
    await step();
    assert.deepEqual(wire().agents, [{ key: 'writer', goal: model.goal }]);
    assert.equal(wire().memory, undefined);
    await step();
    assert.equal((await view(graph.id)).status, 'succeeded');
    assert.equal(wire().memory, undefined);
    assert.deepEqual(wire().upstream, []);
    assert.doesNotMatch(JSON.stringify(calls.slice(-2)), /LIME|OPAL|JADE/u);
  });

  await t.test('a stable agent ID selects its own preferences and an empty peer option grants nothing', async () => {
    const graph = await group([{ ...model, memory: { agent_id: b.id } }, { ...follow, memory: {} }]);
    await step();
    assert.ok(wire().memory.includes(privateB));
    assert.doesNotMatch(wire().memory, /OPAL/u);
    await step();
    assert.equal(wire().memory, undefined);
    assert.equal((await view(graph.id)).status, 'succeeded');
    const outside = await request('POST', 'projects', { title: 'Separate', visibility: 'private' }, 201);
    const denied = await request('POST', 'projects/' + outside.id + '/agent-groups',
      { goal: 'Denied', tasks: [{ ...model, memory: selected(second, b.id) }] },
      409, { 'idempotency-key': randomUUID() });
    assert.equal(denied.error.code, 'memory_unavailable');
  });

  await t.test('personalization is opt-in, per node and never delegated by ordering', async () => {
    const off = await group([{ ...model, memory: { mode: 'off' } }]);
    await step();
    assert.equal((await view(off.id)).status, 'succeeded');
    assert.equal(wire().memory, undefined);
    const graph = await group([{ ...model, memory: selected(first, a.id) }, follow,
      { ...model, key: 'last', depends_on: ['second'], memory: selected(second, b.id) }]);
    await step();
    assert.ok(wire().memory.includes(privateA));
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /LIME|JADE/u);
    assert.ok(!JSON.stringify(calls.at(-1)).includes(first.id));
    assert.doesNotMatch(calls.at(-1)!.messages[0].content, /OPAL/u);
    await step();
    assert.deepEqual(wire().upstream, []);
    assert.equal(wire().memory, undefined);
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /LIME|OPAL|JADE/u);
    await step();
    assert.ok(wire().memory.includes(privateB));
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /LIME|OPAL/u);
    const current = await view(graph.id);
    assert.equal(current.status, 'succeeded');
    assert.ok(graph.tasks.every(task => !('memory' in task)));
    assert.ok(current.tasks.every(task => !('memory' in task)));
    const detail = 'agent-groups/' + graph.id + '?include_memory=';
    const plain: AgentGroup = await request('GET', detail + 'false');
    assert.deepEqual(plain, current);
    const full: AgentGroup = await request('GET', detail + 'true');
    assert.equal(full.tasks[0].memory?.agent_id, a.id);
    assert.equal(full.tasks[1].memory, undefined);
    assert.equal(full.tasks[2].memory?.agent_id, b.id);
    await request('GET', detail + 'true', undefined, 404, {}, owner);
    assert.equal((await uses(current.tasks[0].run_id)).items[0].id, first.id);
    assert.equal((await uses(current.tasks[2].run_id)).items[0].id, second.id);
    await request('GET', 'agent-groups/' + graph.id, undefined, 404, {}, owner);
    await request('GET', 'agent-runs/' + current.tasks[0].run_id + '/steps', undefined, 404, {}, owner);
    await request('GET', 'jobs/' + current.tasks[0].run_id, undefined, 404);
    const otherAgent = { ...model, memory: selected(first, b.id) };
    const denied = await request('POST', prefix + '/agent-groups', { goal: 'Denied', tasks: [otherAgent] },
      409, { 'idempotency-key': randomUUID() });
    assert.equal(denied.error.code, 'memory_unavailable');
    await forget(first);
    const removed = await view(graph.id);
    assert.equal(removed.tasks[0].result, null);
    assert.ok(removed.tasks[2].result?.text?.includes(privateB));
    assert.equal((await db.query('SELECT result FROM research_jobs WHERE id=$1', [removed.tasks[0].run_id])).rows[0].result, null);
  });

  await t.test('existing transfers still work, exports and newly added siblings receive no defaults', async () => {
    await act(legacy, { action: 'add', task: share });
    await step();
    assert.equal(wire().memory, undefined);
    assert.equal(wire().upstream[0].result.text, 'ordinary response');
    const exported = await group([{ ...model, output_kind: 'txt' }]);
    await step();
    assert.ok((await view(exported.id)).tasks[0].result?.version_id);
    assert.equal(wire().memory, undefined);
    const amended = await group([model]);
    await act(amended, { action: 'add', task: share });
    await step();
    assert.equal(wire().memory, undefined);
    await step();
    assert.equal(wire().memory, undefined);
    assert.equal(wire().upstream[0].result.text, 'ordinary response');
    const graph = await group([model, share]);
    await step();
    assert.equal(wire().memory, undefined);
    await step();
    assert.equal((await view(graph.id)).status, 'succeeded');
    assert.equal(wire().memory, undefined);
  });

  await t.test('a concurrent share_from added before the send fence prevents disclosure and costs no turn', async () => {
    const g = await group([model]);
    const count = calls.length;
    let added = false;
    const ran = await processAgentTask({
      ...host,
      async execute(request) {
        const reserve = request.beforeMemorySend!;
        return host.execute({ ...request, async beforeMemorySend(memory) {
          await act(g, { action: 'add', task: share });
          added = true;
          await reserve(memory);
        } });
      },
    });
    assert.ok(ran && added);
    assert.equal(calls.length, count);
    const failed = await view(g.id);
    assert.equal(failed.tasks[0].error_code, 'context_forbidden');
    assert.equal(failed.tasks[0].charged.model_calls, 0);
    assert.equal(failed.tasks[1].status, 'blocked');
    await act(failed, { action: 'retry', task_key: 'writer' });
    await step();
    assert.equal(wire().memory, undefined);
    await step();
    assert.equal((await view(g.id)).status, 'succeeded');
    assert.deepEqual(wire().upstream, [{ key: 'writer', result: { text: 'ordinary response' } }]);
  });

  await t.test('only a confirmed owner default can label the reply language and never displace a selected item', async () => {
    const { estimateTokens } = await import('../../server/research/threads-context.js');
    const content = 'I prefer answers in German.';
    const choice = await entry(content, { project_id, slot: 'language' });
    const memory = selected(choice);
    const draft = { ...model, memory };
    const submit = async (task: TaskSpec) => {
      const created = await group([task]);
      await step();
      const current = (await view(created.id)).tasks[0];
      assert.equal(current.status, 'succeeded', current.error_code);
      return (await uses(current.run_id)).items;
    };
    try {
      const [pin] = await submit(draft);
      const sent = calls.at(-1)!;
      const background = JSON.parse(wire().memory);
      assert.equal(background.response_language, 'Deutsch');
      assert.equal(pin.id, choice.id);
      assert.equal(pin.tokens, estimateTokens([{ content: wire().memory }]));
      assert.match(sent.messages[0].content, /memory\.response_language/u);
      assert.doesNotMatch(sent.messages[0].content, /German|Deutsch/u);
      const preview = { project_id, items: memory.items, q: model.goal };
      const show = (token_budget?: number) => request('POST', 'memory/recall', { ...preview, token_budget });
      assert.equal((await show()).tokens, pin.tokens);
      const plain = JSON.stringify({ description: background.description, memories: background.memories });
      const cost = estimateTokens([{ content: plain }]);
      assert.ok(cost < pin.tokens);
      assert.equal((await show(cost)).tokens, cost);
      // A byte envelope one byte below the enhanced message can still
      // accommodate the complete user-selected data without a hint.
      const bytes = sent.messages.reduce((sum, m) => sum + Buffer.byteLength(m.content), 128);
      const [tight] = await submit({ ...draft, budget: { input_tokens: bytes - 1 } });
      assert.equal(tight.tokens, cost);
      assert.equal(wire().memory, plain);
      assert.doesNotMatch(calls.at(-1)!.messages[0].content, /response_language/u);
      const [chosen] = await submit({ ...draft, goal: 'Respond in English.' });
      assert.equal(chosen.id, choice.id);
      assert.equal(wire().memory, plain);
      assert.deepEqual(await submit({ ...model, goal: 'Respond in English.' }), []);
      assert.equal(wire().memory, undefined);
    } finally {
      await forget(choice);
    }
  });

  await t.test('low input budgets preserve the original context and never truncate selected preferences', async () => {
    const prompt = calls[0].messages;
    const budget = { input_tokens: prompt.reduce((sum, message) => sum + Buffer.byteLength(message.content), 128) };
    const ordinary = await group([{ ...model, budget }]);
    await step();
    assert.equal((await view(ordinary.id)).status, 'succeeded');
    assert.deepEqual(calls.at(-1)!.messages, prompt);
    const count = calls.length;
    const strict = await group([{ ...model, budget, memory: selected(preference) }]);
    await step();
    const stopped = (await view(strict.id)).tasks[0];
    assert.equal(stopped.status, 'failed');
    assert.equal(stopped.charged.model_calls, 0);
    assert.equal(calls.length, count);
  });

  await t.test('private context fits the exact model revision and its output reserve even with a large task budget', async () => {
    const { estimateTokens } = await import('../../server/research/threads-context.js');
    const capabilities = 'providers/' + provider_id + '/capabilities';
    await request('PUT', capabilities, { revision_id: revision, context_window: 1024, max_output_tokens: 200 });
    try {
      const small = await group([model]);
      await step();
      assert.equal((await view(small.id)).status, 'succeeded');
      assert.ok(wire().memory.includes(global));
      const sent = calls.at(-1)!;
      assert.equal(sent.max_tokens, 200);
      assert.ok(estimateTokens(sent.messages, sent.max_tokens) <= 1024);
      const tight = { ...model, context: 'note '.repeat(660), budget: { output_tokens: 200 } };
      const ordinary = await group([tight]);
      await step();
      assert.equal((await view(ordinary.id)).status, 'succeeded');
      assert.equal(wire().memory, undefined);
      assert.equal(wire().context, tight.context);
      assert.ok(estimateTokens(calls.at(-1)!.messages, 200) <= 1024);
      const count = calls.length;
      const required = await group([{ ...tight, memory: selected(preference) }]);
      await step();
      const stopped = (await view(required.id)).tasks[0];
      assert.equal(stopped.status, 'failed');
      assert.equal(stopped.charged.model_calls, 0);
      assert.equal(calls.length, count);
    } finally {
      await request('PUT', capabilities, { revision_id: revision, context_window: null, max_output_tokens: null });
    }
    const long = await group([{ ...model, context: 'a '.repeat(3950) }]);
    await step();
    assert.equal((await view(long.id)).status, 'succeeded');
    assert.equal(wire().memory, undefined);
  });

  async function inFlight(g: AgentGroup, run: () => Promise<void>, stop?: AbortController) {
    gate = pauseModel();
    const work = processAgentTask(host, stop?.signal);
    try {
      const received = await Promise.race([gate.entered.promise.then(() => true), work.then(() => false)]);
      if (!received) assert.fail('Expected a model call for group in state ' + (await view(g.id)).status);
      await run();
    } finally {
      gate.resume.resolve();
      gate = undefined;
      await work;
    }
  }

  await t.test('automatic private output is fenced against concurrent and later sharing, and against stale reads', async () => {
    const token = randomUUID();
    const g = await group([model], token);
    const id = g.tasks[0].run_id;
    const add = { action: 'add', task: share };
    await inFlight(g, async () => {
      assert.ok(wire().memory.includes(global));
      assert.doesNotMatch(wire().memory, /JADE|OPAL/u);
      assert.equal((await act(g, add, 400)).error.code, 'context_forbidden');
    });
    const done = await view(g.id);
    assert.equal(done.status, 'succeeded');
    assert.ok(done.tasks[0].result?.text?.includes(global));
    assert.equal((await act(done, add, 400)).error.code, 'context_forbidden');
    const history = await request('GET', 'agent-groups/' + g.id + '/history');
    const steps = await request('GET', 'agent-runs/' + id + '/steps');
    const execution = await request('GET', 'agent-runs/' + id + '/execution');
    const trace = await uses(id);
    assert.equal(trace.items[0].id, preference.id);
    assert.equal(trace.items[0].relation, 'direct');
    assert.equal(steps.items[0].output, null);
    assert.equal(steps.items[0].usage.model_calls, 1);
    assert.equal(steps.items[0].pins.provider_revision_id, revision);
    assert.deepEqual(execution, { items: [], outputs: [] });
    const stored = await db.query(`SELECT t.spec,t.pin,j.payload,j.progress,s.input,s.output,s.pins
      FROM agent_tasks t JOIN research_jobs j ON j.id=t.job_id JOIN task_steps s ON s.job_id=j.id
      WHERE j.id=$1`, [id]);
    assert.equal(stored.rowCount, 1);
    assert.doesNotMatch(JSON.stringify([history, steps, execution, trace, stored.rows]), /LIME/u);
    await act(done, { action: 'add', task: follow });
    await step();
    assert.deepEqual(wire().upstream, []);
    assert.equal(wire().memory, undefined);
    await request('PATCH', 'memory/items/' + preference.id, {
      expected_version: preference.version, content: 'New marker ROSE. Please answer in French.',
    });
    assert.equal((await view(g.id)).tasks[0].result, null);
    assert.equal((await group([model], token)).tasks[0].result, null);
    assert.doesNotMatch(JSON.stringify(await request('GET', 'agent-runs/' + id + '/steps')), /LIME/u);
  });

  await t.test('provider refusal cannot create usage lineage and a stale selection cannot be retried', async () => {
    const item = await entry('Use marker CORAL for this project.', { project_id });
    const g = await group([{ ...model, memory: selected(item) }]);
    rejectNext = true;
    await step();
    assert.match(wire().memory, /CORAL/u);
    const failed = await view(g.id);
    assert.equal(failed.tasks[0].error_code, 'model_request_rejected');
    const sent = calls.length;
    await forget(item);
    assert.equal((await act(failed, { action: 'retry', task_key: 'writer' }, 404)).error.code, 'memory_not_found');
    assert.equal(calls.length, sent);
    assert.equal((await db.query('SELECT 1 FROM memory_uses WHERE target_id=$1', [g.tasks[0].run_id])).rowCount, 0);
  });

  await t.test('memory revocation and cancellation both prevent publishing late replies', async () => {
    for (const action of ['forget', 'cancel']) {
      const item = await entry('Private marker AZURE ' + action, { project_id });
      const g = await group([{ ...model, memory: selected(item) }]);
      await inFlight(g, async () => {
        assert.match(wire().memory, /AZURE/u);
        if (action === 'forget') await forget(item);
        else await act(g, { action: 'cancel' });
      });
      const stopped = (await view(g.id)).tasks[0];
      assert.equal(stopped.status, action === 'forget' ? 'failed' : 'cancelled');
      assert.equal(stopped.result, null);
      assert.equal((await db.query('SELECT 1 FROM memory_uses WHERE target_id=$1', [stopped.run_id])).rowCount, 0);
      const stored = await db.query(`SELECT s.output,j.result FROM research_jobs j JOIN task_steps s ON s.job_id=j.id
        WHERE j.id=$1`, [stopped.run_id]);
      assert.deepEqual(stored.rows, [{ output: null, result: null }]);
    }
  });

  await t.test('expiry while waiting on the final usage counter rolls back the reply and every dependency', async () => {
    const item = await entry('Temporary marker SILVER.', {
      project_id, expires_at: new Date(Date.now() + 5_000).toISOString(),
    });
    const g = await group([{ ...model, memory: selected(item) }]);
    const blocker = await db.connect();
    let work: Promise<boolean> | undefined;
    try {
      await blocker.query('BEGIN');
      const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
      // An uncommitted unique key holds only the frequency update, after the
      // response and its lineage have both been written by the worker.
      await blocker.query('INSERT INTO memory_frequency(user_id,item_id) VALUES ($1,$2)', [user.id, item.id]);
      work = step();
      await until(async () => (await db.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`, [pid])).rowCount, rows => !!rows, 5_000);
      assert.match(wire().memory, /SILVER/u);
      await until(async () => (await db.query(`SELECT expires_at<=clock_timestamp() AS expired
        FROM memory_items WHERE id=$1`, [item.id])).rows[0].expired, Boolean, 6_000);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await work;
    }
    const stopped = (await view(g.id)).tasks[0];
    assert.equal(stopped.status, 'failed');
    assert.equal(stopped.error_code, 'memory_unavailable');
    assert.equal(stopped.result, null);
    assert.equal(stopped.usage.model_calls, 1);
    assert.equal((await db.query('SELECT 1 FROM memory_uses WHERE target_id=$1', [stopped.run_id])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM memory_frequency WHERE item_id=$1', [item.id])).rowCount, 0);
    assert.equal((await db.query('SELECT result FROM research_jobs WHERE id=$1', [stopped.run_id])).rows[0].result, null);
  });

  await t.test('a restarted worker never blindly resends a private non-idempotent request', async () => {
    const stop = new AbortController();
    const g = await group([{ ...model, memory: selected(second, b.id) }]);
    const count = calls.length;
    await inFlight(g, async () => { stop.abort(); }, stop);
    await step();
    const unknown = await view(g.id);
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.tasks[0].result, null);
    assert.equal(calls.length, count + 1);
    assert.equal((await act(unknown, { action: 'retry', task_key: 'writer' }, 409)).error.code, 'reconciliation_unavailable');
    await act(unknown, { action: 'cancel' });
    assert.equal(calls.length, count + 1);
  });

  await t.test('revoking the exact model grant at the send boundary stops the request and the retry', async () => {
    const g = await group([{ ...model, memory: selected(second, b.id) }]);
    const count = calls.length;
    const ran = await processAgentTask({
      ...host,
      async execute(requestToHost) {
        const reserve = requestToHost.beforeMemorySend!;
        return host.execute({ ...requestToHost, async beforeMemorySend(memory) {
          await request('DELETE', 'grants/' + grant.id);
          // Deliberately let a renewal observe the revoked grant first.
          // Bounded execution stops waiting before the adapter can return
          // a normal preflight rejection. No call may be sent or charged.
          const signal = requestToHost.signal;
          if (!signal.aborted) {
            const wake = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
            await new Promise<void>(resolve => wake.addEventListener('abort', () => resolve(), { once: true }));
          }
          await reserve(memory);
        } });
      },
    });
    assert.equal(ran, true);
    const failed = await view(g.id);
    assert.equal(failed.tasks[0].error_code, 'authorization_required');
    assert.equal(failed.tasks[0].charged.model_calls, 0);
    assert.equal(failed.tasks[0].result, null);
    assert.equal(calls.length, count);
    await request('POST', 'providers/' + provider_id + '/grants', { mode: 'temporary', api_key }, 201);
    assert.equal((await act(failed, { action: 'retry', task_key: 'writer' }, 409)).error.code, 'authorization_required');
    assert.equal(calls.length, count);
  });
});
