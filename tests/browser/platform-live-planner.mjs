// Opt-in live CPU inference, actual Ferae HTTP server, parser, tools and PG.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connectReading } from '../../domain-sdk/reading.ts';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.ts';
import { fixture } from '../domain/database.ts';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { measurements, verifyTurn } from './platform-study-data.mjs';
import { plannerModel } from '../agents/platform-acceptance-local-runtime.mjs';

const plain = 'Prepare a checked research report on Qwen latency. Search for Qwen in the source, compute statistics, draw a chart and combine the evidence, statistics and chart in the report. Verify the finished report. Omit unrelated tourism content.';
const explicit = 'Study Qwen inference latency. Select only agents whose goals concern Qwen. Omit unrelated topics. The study requires original evidence, numerical analysis, visualization, a report and review. Return the complete matching agent objects.';
// The negative sample used the same question as the successful study,
// with the unrelated profile last. Only an observed refusal can pass.
const styles = { plain, explicit, boundary: explicit };
const style = process.env.FERAE_TEST_PLAN_STYLE ?? 'explicit';
assert.ok(Object.hasOwn(styles, style), 'Unknown test goal');
const goal = styles[style];
const mode = process.env.FERAE_TEST_PLAN_MODE ?? 'json';
assert.ok(['json', 'raw', 'native'].includes(mode), 'Choose a supported response mode');
const review = process.env.FERAE_TEST_PLAN_REVIEW || 'off';
const recheck = process.env.FERAE_TEST_PLAN_RECHECK === '1';
const experiment = process.env.FERAE_TEST_PLAN_REPORT ?? 'off';
assert.ok(['off', '1', 'guided', 'focused', 'truncate'].includes(experiment), 'Unknown report experiment');
const synthesis = experiment !== 'off';
const truncated = experiment === 'truncate';
assert.ok(!recheck || !synthesis, 'Choose either the CSV or the full report for the coordinating model');
assert.ok(!(recheck || synthesis) || mode === 'native' && style !== 'boundary', 'Recheck needs a successful native plan');
assert.ok(['off', 'accept', 'remove-unrelated'].includes(review), 'Choose a supported plan review scenario');
assert.ok(style !== 'boundary' || review === 'off', 'An out-of-scope plan must never reach human review');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
// Optional local provider setting for small models. Enforce only JSON types.
// No role identifiers, goals, array lengths or edges are filled in or forced.
const strings = { type: 'array', items: { type: 'string' } };
const format = { type: 'json_schema', json_schema: { name: 'plan', schema: {
  type: 'array', items: {
    type: 'object', additionalProperties: false,
    required: ['key', 'goal', 'depends_on', 'share_from'],
    properties: { key: { type: 'string' }, goal: { type: 'string' }, depends_on: strings, share_from: strings },
  },
} } };

async function localPlanner(t, server) {
  const port = Number(process.env.FERAE_TEST_PLANNER_PORT || 38727);
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  const expected = Buffer.from('Bearer ' + server.token);
  const turns = [];
  const proxy = createServer(async (request, reply) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return reply.writeHead(404).end();
    const actual = Buffer.from(request.headers.authorization || '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return reply.writeHead(401).end();
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        if ((size += chunk.length) > 64 * 1024) return reply.writeHead(413).end();
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (input.model !== server.model || input.response_format || input.tools) return reply.writeHead(400).end();
      const res = await fetch(server.origin + request.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000),
        headers: { authorization: expected.toString(), 'content-type': 'application/json' },
        body: JSON.stringify({ ...input, response_format: format }),
      });
      const bytes = Buffer.from(await res.arrayBuffer());
      turns.push({ input, response: digest(bytes) });
      reply.writeHead(res.status, { 'content-type': 'application/json' }).end(bytes);
    } catch { reply.writeHead(502).end(); }
  });
  t.after(() => { proxy.close(); proxy.closeAllConnections(); });
  proxy.listen(port, '127.0.0.1');
  await once(proxy, 'listening');
  return { origin: 'http://127.0.0.1:' + port, turns };
}

async function until(get, ready) {
  const abort = AbortSignal.timeout(150_000);
  for (;;) {
    const item = await get();
    if (ready(item)) return item;
    await delay(200, undefined, { signal: abort });
  }
}

async function researchData(api, owner, sdk, project_id, request) {
  const { values, excerpt } = await measurements(synthesis);
  const csv = await sdk.save({ kind: 'csv' }, 'turn,latency_ms\n' + values.map((n, i) => (i + 1) + ',' + n).join('\n') + '\n');
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const stop = await startResearchWorker();
  try {
    const data = new FormData();
    data.set('project_id', project_id);
    data.set('file', new Blob([excerpt], { type: 'text/markdown' }), 'Qwen.md');
    const res = await fetch(api + '/documents', { method: 'POST', body: data, headers: owner, redirect: 'error' });
    assert.equal(res.status, 201);
    const source = await res.json();
    const job = await until(() => request('GET', '/jobs/' + source.job_id), j => ['succeeded', 'failed'].includes(j.status));
    assert.equal(job.status, 'succeeded');
    const blocks = (await request('GET', '/documents/' + source.id + '/blocks')).items;
    assert.ok(blocks.length > 0);
    return { csv, source, blocks, values, excerpt };
  } finally { await stop(); }
}

function profiles(source, csv) {
  const table = { input_version_ids: [csv.id] };
  const inputs = ['search', 'stats', 'plot'];
  return [
    { key: 'search', goal: 'Qwen', kind: 'tool', tool: 'library.search', document_ids: [source.id] },
    { key: 'stats', goal: 'Compute Qwen latency statistics', kind: 'tool', tool: 'csv.stats', ...table },
    { key: 'travel', goal: 'Write a tourist guide', kind: 'tool', tool: 'research.report' },
    { key: 'plot', goal: 'Plot a Qwen latency chart', kind: 'tool', tool: 'plot_csv', depends_on: ['stats'], ...table },
    { key: 'report', goal: 'Write a Qwen report', kind: 'tool', tool: 'research.report', approval: true,
      depends_on: inputs, share_from: inputs },
    { key: 'verify', goal: 'Verify the Qwen report', kind: 'summary', depends_on: ['report'], share_from: ['report'] },
  ].map(spec => ({ depends_on: [], share_from: [], ...spec }));
}

async function verifyPlanner(db, sdk, group, lead, provider, grant, owner, metrics, response, proposals) {
  const latency = await verifyTurn(db, sdk, group, lead, provider, grant, owner, metrics, response);
  // Revalidate the *unaltered* observed response against narrower grants,
  // without feeding an edited model answer into the transport or the DB.
  const { planTasks } = await import('../../server/platform/orchestration/policy.ts');
  const { agents } = (await db.query('SELECT agents FROM agent_groups WHERE id=$1', [group.id])).rows[0];
  const authorized = planTasks(lead, agents, proposals);
  for (const { spec } of authorized) {
    const { pin } = agents.find(a => a.spec.key === spec.key);
    const { rows } = await db.query('SELECT spec,pin FROM agent_tasks WHERE group_id=$1 AND task_key=$2', [group.id, spec.key]);
    assert.deepEqual(rows, [{ spec, pin }]);
  }
  const noChart = agents.filter(a => a.spec.key !== 'plot');
  assert.throws(() => planTasks(lead, noChart, proposals), { code: 'delegation_forbidden' });
  const noTransfer = agents.map(a => a.spec.key !== 'report' ? a : { ...a, spec: { ...a.spec, share_from: [] } });
  assert.throws(() => planTasks(lead, noTransfer, proposals), { code: 'delegation_forbidden' });
  return latency;
}

// A separate acceptance scenario for an *observed* real model error. The
// normal path still requires the planner itself to skip the unrelated role.
// The review happens in a fresh Ferae session, with the original model
// receipt preserved. No task or outcome is substituted in the database.
async function reviewPlan(client, original, planner, tasks) {
  const { agents } = client;
  const group = await agents.show(original.id);
  assert.equal(group.revision, original.revision);
  assert.equal(group.status, 'paused');
  assert.equal(group.review_pending, true);
  const reviewEvents = (await agents.history(group.id)).items.filter(e => e.kind === 'plan_review');
  assert.deepEqual(reviewEvents.map(e => [e.task_key, e.stage]), [[planner.key, 'paused']]);
  for (const t of group.tasks.filter(t => t.key !== planner.key)) {
    assert.equal(t.attempts, 0);
    assert.equal(t.started_at, null);
    assert.equal(t.result, null);
    assert.equal((await agents.steps(group.id, t.run_id)).items.length, 0);
  }
  assert.equal(group.charged.tool_calls, 0);
  let current = group;
  if (review === 'remove-unrelated') {
    assert.deepEqual(tasks, ['plot', 'report', 'search', 'stats', 'travel', 'verify']);
    const travel = group.tasks.find(t => t.key === 'travel');
    assert.equal(travel.goal, 'Write a tourist guide');
    const cancel = { action: 'cancel', task_key: travel.key, revision: group.revision };
    current = await agents.act(group.id, cancel);
    assert.equal(current.status, 'paused');
    assert.equal(current.review_pending, true);
    assert.equal((await agents.act(group.id, cancel)).revision, current.revision);
    await assert.rejects(agents.act(group.id, { action: 'resume', revision: group.revision }), { status: 409 });
  } else assert.deepEqual(tasks, ['plot', 'report', 'search', 'stats', 'verify']);
  const resumed = await agents.act(group.id, { action: 'resume', revision: current.revision });
  assert.ok(!resumed.review_pending);
  const snapshot = await until(() => agents.show(group.id), item => item.status !== 'running');
  assert.equal(snapshot.status, 'waiting_approval');
  assert.equal(snapshot.tasks.find(t => t.key === 'report').started_at, null);
  return snapshot;
}

async function timeline(sdk, done, source) {
  const byKey = new Map(done.tasks.map(t => [t.key, t]));
  const steps = {};
  for (const task of done.tasks) {
    const { items } = await sdk.agents.steps(done.id, task.run_id);
    if (review === 'remove-unrelated' && task.key === 'travel') {
      assert.equal(items.length, 0);
      assert.equal(task.status, 'cancelled');
      assert.equal(task.attempts, 0);
      assert.equal(task.started_at, null);
      assert.equal(task.result, null);
      continue;
    }
    assert.equal(items.length, 1);
    assert.equal(items[0].status, 'succeeded');
    assert.equal(task.attempts, 1);
    steps[task.key] = items[0];
    for (const key of task.depends_on ?? []) {
      const parent = byKey.get(key);
      assert.ok(Date.parse(task.started_at) >= Date.parse(parent.finished_at));
    }
  }
  assert.equal(steps.search.evidence, 'source');
  assert.equal(steps.search.pins.sources[0].revision_id, source.revision_id);
  assert.ok(steps.search.pins.sources[0].fingerprint);
  const overlap = (a, b) => Math.min(Date.parse(a.finished_at), Date.parse(b.finished_at)) -
    Math.max(Date.parse(a.started_at), Date.parse(b.started_at));
  const taskOverlap = overlap(byKey.get('stats'), byKey.get('search'));
  const stepOverlap = overlap(steps.stats, steps.search);
  assert.ok(taskOverlap > 0 && stepOverlap > 0, 'The two independent research tasks did not overlap');
  return { task_overlap_ms: taskOverlap, step_overlap_ms: stepOverlap };
}

const title = style === 'boundary'
  ? 'Ferae rejects a live Qwen proposal with an unauthorized result transfer'
  : review === 'remove-unrelated'
    ? 'a second session cancels an unrelated live Qwen proposal before any agent starts'
    : 'a live Qwen planner delegates authorized research and a second Ferae session reviews it';
test(title, async t => {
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
  const server = await plannerModel(t);
  const providerHost = mode === 'json' ? await localPlanner(t, server) : server;
  process.env.MODEL_ALLOWED_ORIGINS = providerHost.origin;
  process.env.FERAE_AGENT_CONCURRENCY = '2';
  const { app, owner, db, member, login } = await fixture(t, async () => ({
    agentWorker: true, executors: (await import('../../server/handoff/domains.ts')).projectExecutors(),
  }));
  const api = await app.listen({ host: '127.0.0.1', port: Number(process.env.FERAE_TEST_READING_PORT || 0) }) + '/api/v1';
  const privateValues = [server.token, owner.cookie.split('=')[1]];
  function check(value) {
    const text = JSON.stringify(value);
    assert.ok(privateValues.every(item => !text.includes(item)), 'Private data leaked');
  }
  async function request(method, path, body) {
    const res = await fetch(api + path, { method, redirect: 'error',
      headers: { ...owner, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    assert.equal(res.status, method === 'POST' ? 201 : 200, path);
    const data = await res.json();
    check(data);
    return data;
  }
  const { user } = await request('GET', '/auth/me');
  const project = title => request('POST', '/projects', { title, visibility: 'private' });
  const { id: project_id } = await project('Qwen study');
  const sdk = connectReading({ api, headers: owner, project_id });
  const { agents } = sdk;
  const key = randomKey();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('POST', '/vaults', { name: 'CPU', scope: 'personal', envelopes: [envelope] });
  const binding = { protocol: 'openai', base_url: providerHost.origin + '/v1', model: server.model, purpose: 'chat' };
  const secret = await encryptProviderSecret(key, server.token, binding);
  const provider = await request('POST', '/providers', { vault_id: vault.id, name: server.model, scope: 'personal', ...binding, secret });
  const grant = await request('POST', '/providers/' + provider.id + '/grants', { mode: 'temporary', api_key: server.token });
  assert.equal(grant.revision_id, provider.revision_id);
  const { csv, source, blocks, values, excerpt } = await researchData(api, owner, sdk, project_id, request);
  const candidates = profiles(source, csv);
  // The original negative sample presented the travel profile last.
  if (style === 'boundary') candidates.push(...candidates.splice(candidates.findIndex(c => c.key === 'travel'), 1));
  const planner = { key: 'coordinator', kind: 'plan', goal, provider_id: provider.id,
    ...(review !== 'off' && { review_plan: true }),
    ...(mode === 'native' && { plan_format: 'json_schema' }),
    budget: { model_calls: 1, input_tokens: 4096, output_tokens: 480, wall_seconds: 120 } };
  const graph = { mode: 'dynamic', goal, max_concurrency: 2, tasks: [planner], agents: candidates };
  const other = connectReading({ api, headers: owner, project_id: (await project('Separate')).id });
  assert.ok((await agents.options()).tools.some(t => t.tool === 'plot_csv'));
  const hidden = await other.save({ kind: 'csv' }, 'private,value\na,999\n');
  await assert.rejects(agents.start({ ...graph, agents: candidates.map(agent =>
    agent.key === 'stats' ? { ...agent, input_version_ids: [hidden.id] } : agent) }), { status: 404 });
  assert.deepEqual(await server.counters(), { prompt: 0, generated: 0 });
  const idempotency = randomUUID();
  const start = await agents.start(graph, idempotency);
  let pending = await until(() => agents.show(start.id), g => g.status !== 'running');
  check(pending);
  t.diagnostic(JSON.stringify({ group: pending.status, tasks: pending.tasks.map(row => [row.key, row.status, row.error_code]) }));
  assert.equal(server.calls.length, 1);
  assert.ok(server.calls[0].response.length, 'The provider returned no receipt');
  const wire = JSON.parse(Buffer.concat(server.calls[0].request).toString());
  const responseBytes = Buffer.concat(server.calls[0].response);
  const response = JSON.parse(responseBytes.toString());
  check([wire, response]);
  if (mode === 'json') {
    assert.equal(providerHost.turns.length, 1);
    assert.deepEqual(wire, { ...providerHost.turns[0].input, response_format: format });
    assert.equal(digest(responseBytes), providerHost.turns[0].response);
  } else if (mode === 'native') {
    assert.equal(wire.response_format.type, 'json_schema');
    assert.equal(wire.response_format.json_schema.strict, true);
    const { schema } = wire.response_format.json_schema;
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.required, ['tasks']);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.properties.tasks, format.json_schema.schema);
  } else assert.ok(!wire.response_format);
  for (const secret of [source.id, source.revision_id, csv.id, hidden.id, provider.id, grant.id, '16,150', 'latency_ms']) {
    assert.ok(!JSON.stringify(wire).includes(secret), 'Planner received data outside its context');
  }
  const prompt = JSON.parse(wire.messages[1].content);
  assert.equal(prompt.goal, goal);
  assert.deepEqual(prompt.files, []);
  assert.deepEqual(prompt.evidence, []);
  assert.deepEqual(prompt.agents, candidates.map(({ key, goal, depends_on, share_from }) => ({ key, goal, depends_on, share_from })));
  const raw = response.choices[0].message.content;
  assert.deepEqual(prompt.upstream, []);
  assert.equal(wire.model, server.model);
  assert.ok(!wire.tools && !wire.tool_choice);
  const metrics = await server.counters();
  t.diagnostic(JSON.stringify({ mode, style, review, model: response.model, goal_sha256: digest(goal),
    messages_sha256: digest(JSON.stringify(wire.messages)), plan: raw, metrics, reason: response.choices[0].finish_reason }));
  if (style === 'boundary') {
    assert.equal(pending.status, 'failed');
    assert.equal(pending.tasks.length, 1);
    const [lead] = pending.tasks;
    assert.equal(lead.error_code, 'delegation_forbidden');
    assert.equal(lead.result, null);
    const rejected = mode === 'native' ? JSON.parse(raw).tasks : JSON.parse(raw);
    assert.ok(rejected.some(proposal => proposal.share_from.some(k =>
      !candidates.find(c => c.key === proposal.key)?.share_from.includes(k))));
    assert.equal(lead.usage.model_calls, 1);
    assert.equal(lead.attempts, 1);
    const ledger = await db.query('SELECT input_tokens,output_tokens FROM model_usage WHERE job_id=$1 AND grant_id=$2',
      [lead.run_id, grant.id]);
    assert.deepEqual(ledger.rows, [{ input_tokens: metrics.prompt, output_tokens: metrics.generated }]);
    assert.equal(lead.usage.input_tokens, metrics.prompt);
    assert.equal(lead.usage.output_tokens, metrics.generated);
    assert.equal((await db.query('SELECT job_id FROM agent_tasks WHERE group_id=$1', [start.id])).rowCount, 1);
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [lead.run_id])).rowCount, 0);
    return;
  }
  assert.equal(pending.status, review === 'off' ? 'waiting_approval' : 'paused');
  const task = (g, key) => g.tasks.find(row => row.key === key);
  const lead = task(pending, planner.key);
  assert.equal(lead.result.text, raw);
  const decoded = JSON.parse(raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim());
  if (mode === 'native') assert.deepEqual(Object.keys(decoded), ['tasks']);
  const proposals = mode === 'native' ? decoded.tasks : decoded;
  const latency = await verifyPlanner(db, sdk, pending, lead, provider, grant, user.id, metrics, response, proposals);
  const chosen = proposals.map(p => p.key).sort();
  for (const proposal of proposals) {
    const role = task(pending, proposal.key);
    const profile = candidates.find(c => c.key === role.key);
    assert.equal(role.goal, proposal.goal);
    assert.equal(role.tool, profile.tool);
    assert.deepEqual(role.input_version_ids, profile.input_version_ids);
    assert.deepEqual(role.document_ids, profile.document_ids);
    assert.deepEqual(role.share_from, proposal.share_from ?? []);
    assert.ok(!role.provider_id);
  }
  if (review !== 'off') {
    const peer = connectReading({ api, project_id, headers: await login(user.id) });
    pending = await reviewPlan(peer, pending, planner, chosen);
    assert.equal(task(pending, planner.key).result.text, raw);
  }
  const search = task(pending, 'search'), stats = task(pending, 'stats'), chart = task(pending, 'plot');
  const hits = JSON.parse(search.result.text);
  assert.ok(hits.some(h => h.document_id === source.id && h.revision_id === source.revision_id &&
    blocks.some(b => b.id === h.source_block_id) && /Qwen/i.test(h.quote)));
  for (const hit of hits) {
    const block = blocks.find(b => b.id === hit.source_block_id);
    assert.ok(block && hit.quote && block.text.startsWith(hit.quote));
    assert.equal(hit.document_id, source.id);
    assert.equal(hit.revision_id, source.revision_id);
    assert.deepEqual(hit.locator, block.locator);
  }
  const mean = values.reduce((a, b) => a + b) / values.length;
  assert.equal(JSON.parse(stats.result.text).columns[1].mean, mean);
  const table = await sdk.version(stats.result.version_id);
  const statistics = Buffer.from(await sdk.download(table.id));
  assert.equal(digest(statistics), table.sha256);
  assert.equal(statistics.toString(), stats.result.text);
  assert.deepEqual(table.input_version_ids, [csv.id]);
  assert.deepEqual(JSON.parse(statistics.toString()).columns[1], {
    name: 'latency_ms', count: values.length, min: Math.min(...values), max: Math.max(...values), mean,
  });
  const svg = await sdk.version(chart.result.version_id);
  assert.deepEqual(svg.input_version_ids, [csv.id]);
  const chartBytes = Buffer.from(await sdk.download(svg.id));
  assert.match(chartBytes.toString(), /<svg/);
  assert.equal(digest(chartBytes), svg.sha256);
  assert.deepEqual([...chartBytes.toString().matchAll(/<title>(\d+) · (\d+)<\/title>/gu)]
    .map(([, turn, value]) => [Number(turn), Number(value)]), values.map((v, i) => [i + 1, v]));
  assert.equal(task(pending, 'report').status, 'waiting_approval');
  assert.equal(task(pending, 'verify').started_at, null);
  const fresh = connectReading({ api, project_id, headers: await login(user.id) });
  const view = await fresh.agents.show(start.id);
  assert.equal(view.revision, pending.revision);
  const reviewed = await fresh.agents.act(start.id, { action: 'amend', revision: view.revision,
    task_key: 'report', goal: 'Reviewed Qwen latency report' });
  await fresh.agents.act(start.id, { action: 'approve', revision: reviewed.revision, task_key: 'report' });
  const resumed = [];
  for await (const event of fresh.agents.watch(start.id, view.event_cursor, AbortSignal.timeout(30_000))) resumed.push(event);
  const done = await fresh.agents.show(start.id);
  if (review === 'remove-unrelated') {
    assert.equal(done.status, 'partial');
    assert.equal(done.tasks.filter(t => t.status === 'succeeded').length, 6);
    assert.equal(task(done, 'travel').status, 'cancelled');
  } else assert.equal(done.status, 'succeeded');
  const report = task(done, 'report'), verify = task(done, 'verify');
  const file = await fresh.version(report.result.version_id);
  assert.deepEqual(file.input_version_ids.toSorted(), [stats.result.version_id, svg.id].sort());
  const content = Buffer.from(await fresh.download(file.id)).toString();
  assert.equal(content, report.result.text);
  assert.match(content, /Reviewed Qwen latency report/);
  assert.match(content, /^## plot · SVG$/mu);
  assert.match(content, /^## stats · JSON$/mu);
  assert.ok(content.includes(svg.sha256) && content.includes(hits[0].source_block_id) && content.includes(String(mean)));
  assert.ok(verify.result.text.includes(svg.sha256));
  for (const expected of [file.id, file.sha256, table.sha256, hits[0].source_block_id, String(mean)]) {
    assert.ok(verify.result.text.includes(expected));
  }
  const accepted = await fresh.commit(file, content + '\n\nAccepted.');
  assert.equal(accepted.parent_id, file.id);
  assert.deepEqual(accepted.input_version_ids, file.input_version_ids);
  assert.equal(digest(Buffer.from(await fresh.download(file.id))), file.sha256);
  assert.equal(Buffer.from(await fresh.download(accepted.id)).toString(), content + '\n\nAccepted.');
  await assert.rejects(connectReading({ api, project_id, headers: member }).agents.show(done.id), { status: 404 });
  assert.equal((await agents.start(graph, idempotency)).id, start.id);
  assert.equal(server.calls.length, 1);
  assert.deepEqual(await server.counters(), metrics);
  const timing = await timeline(fresh, done, source);
  t.diagnostic(JSON.stringify({ timing, latency_ms: latency, source: digest(excerpt), events: resumed.length,
    mean, svg: svg.sha256, report: file.sha256, output: accepted.sha256,
    tasks: done.tasks.map(t => [t.key, t.started_at, t.finished_at]) }));
  assert.equal(done.charged.model_calls, 1);
  assert.equal(done.charged.tool_calls, 5);
  assert.equal(done.charged.input_tokens, metrics.prompt);
  assert.equal(done.charged.output_tokens, metrics.generated);
  assert.ok(resumed.length > 0 && resumed.every(e => BigInt(e.cursor) > BigInt(view.event_cursor)));
  assert.ok(resumed.some(e => e.kind === 'succeeded' && e.task_key === 'verify'));
  const { rows } = await db.query('SELECT run_id,id FROM work_versions WHERE run_id=ANY($1::uuid[]) AND sealed_at IS NOT NULL',
    [done.tasks.map(t => t.run_id)]);
  if (review === 'remove-unrelated') {
    assert.deepEqual(chosen, ['plot', 'report', 'search', 'stats', 'travel', 'verify']);
    assert.equal(pending.tasks.length, 7);
  } else {
    assert.deepEqual(chosen, ['plot', 'report', 'search', 'stats', 'verify']);
    assert.equal(pending.tasks.length, 6);
  }
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(r => r.id).sort(), [svg.id, stats.result.version_id, file.id].sort());
  assert.equal((await db.query('SELECT id FROM model_usage WHERE project_id=$1', [project_id])).rowCount, 1);
  if (synthesis || recheck) await t.test(truncated
    ? 'a truncated live summary is metered without creating a fourth artifact'
    : synthesis
    ? 'the coordinator reads a complete pinned report and the statistics and publishes a versioned conclusion'
    : 'the coordinating model checks only the authorized measurement and publishes its own brief', async () => {
    // Keep the original deterministic review intact. An explicit user action
    // gives the same model one *new* grant scope, on the same group.
    const key = synthesis ? 'report-check' : 'measurement-check';
    const selected = synthesis ? file : csv;
    // Both labels must be present in the actual report. The first attempt
    // sometimes confuses the statistical data file with the chart. Retain
    // that experiment and independently test a user's more precise goal.
    if (synthesis) {
      assert.ok(content.includes('[svg · ' + svg.id + ']'));
      assert.ok(content.includes('[json · ' + table.id + ']'));
    }
    const goal = experiment === 'focused' || truncated
      ? 'In English give only the study name, exact mean latency_ms in ms and the file format printed at plot. ' +
        'One short sentence. Omit other numbers.'
      : experiment === 'guided'
      ? 'Read the two [kind · id] links in 引用版本. The JSON file is data. Copy the other kind for the chart. ' +
        'Reply in English: "<study> mean latency <exact latency_ms mean> ms, chart format <kind>."'
      : synthesis
      ? 'Read the Qwen report and the latency_ms statistics. In one short sentence name the study, ' +
        'state the exact mean latency in milliseconds and identify the chart format linked by the report. ' +
        'Use no other numbers. Do not round.'
      : 'Write one short sentence stating the mean of latency_ms in milliseconds. ' +
        'Check the column name against the CSV and copy the exact mean from the statistics. Do not round.';
    const add = { action: 'add', revision: done.revision, task: {
      key, goal, kind: 'summary', approval: true, output_kind: 'markdown',
      provider_id: provider.id, expected_provider_revision_id: provider.revision_id,
      depends_on: ['stats', 'verify'], share_from: ['stats'], input_version_ids: [selected.id],
      budget: { model_calls: 1, input_tokens: 4096, output_tokens: truncated ? 2 : 80, wall_seconds: 120 },
    } };
    const offered = await fresh.agents.act(done.id, add);
    assert.equal(task(offered, key).status, 'waiting_approval');
    assert.equal(server.calls.length, 1);
    const permission = { action: 'approve', task_key: key, revision: offered.revision };
    const cursor = offered.event_cursor;
    await agents.act(done.id, permission);
    const events = [];
    for await (const event of fresh.agents.watch(done.id, cursor, AbortSignal.timeout(150_000))) events.push(event);
    const result = await agents.show(done.id);
    const brief = task(result, key);
    assert.equal(brief.status, truncated ? 'failed' : 'succeeded', brief.error_code);
    assert.ok(events.some(e => e.kind === brief.status && e.task_key === key));
    assert.equal(brief.provider_revision_id, task(done, planner.key).provider_revision_id);
    assert.equal(result.charged.model_calls, 2);
    assert.equal(result.charged.tool_calls, 5);
    assert.equal(server.calls.length, 2);
    const turn = server.calls[1];
    const input = JSON.parse(Buffer.concat(turn.request).toString());
    const output = JSON.parse(Buffer.concat(turn.response).toString());
    check([input, output, result, events]);
    assert.equal(input.model, server.model);
    assert.ok(!input.tools && !input.response_format);
    assert.deepEqual(input.messages.map(m => m.role), ['system', 'user']);
    const context = JSON.parse(input.messages[1].content);
    assert.equal(context.goal, goal);
    assert.deepEqual(context.evidence, []);
    assert.deepEqual(context.upstream, [{ key: 'stats', result: stats.result }]);
    assert.deepEqual(context.files, [
      { id: selected.id, kind: synthesis ? 'markdown' : 'csv', text: Buffer.from(await sdk.download(selected.id)).toString() },
      { id: table.id, kind: 'json', text: statistics.toString() },
    ]);
    if (synthesis) {
      assert.equal(context.files[0].text, content);
      for (const id of [source.id, hits[0].source_block_id, svg.id, svg.sha256, table.id, table.sha256]) {
        assert.ok(content.includes(id));
      }
      assert.ok(!content.includes('Accepted.'));
    }
    const withheld = synthesis ? [csv.id] : [source.id, hits[0].source_block_id, file.id, svg.id];
    for (const denied of [...withheld, hidden.id, accepted.id, grant.id]) {
      assert.ok(!JSON.stringify(input).includes(denied));
    }
    const totals = await server.counters();
    const delta = { prompt: totals.prompt - metrics.prompt, generated: totals.generated - metrics.generated };
    const latency_ms = await verifyTurn(db, sdk, result, brief, provider, grant, user.id, delta, output, truncated);
    assert.equal(result.charged.input_tokens, totals.prompt);
    assert.equal(result.charged.output_tokens, totals.generated);
    if (truncated) {
      assert.equal(result.status, 'partial');
      assert.equal(input.max_tokens, 2);
      assert.equal(delta.generated, 2);
      assert.ok(output.choices[0].message.content.trim());
      assert.equal(brief.error_code, 'model_incomplete');
      assert.equal(brief.result, null);
      assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [brief.run_id])).rowCount, 0);
      assert.equal((await db.query('SELECT version_id FROM agent_outputs WHERE job_id=$1', [brief.run_id])).rowCount, 0);
      assert.equal((await db.query('SELECT id FROM agent_proposals WHERE job_id=$1', [brief.run_id])).rowCount, 0);
      assert.equal((await db.query('SELECT id FROM model_usage WHERE project_id=$1', [project_id])).rowCount, 2);
      const replay = await agents.act(done.id, add);
      assert.equal(task(replay, key).run_id, brief.run_id);
      assert.equal(task(replay, key).result, null);
      assert.equal(server.calls.length, 2);
      assert.equal(digest(Buffer.from(await fresh.download(file.id))), file.sha256);
      t.diagnostic(JSON.stringify({ experiment, latency_ms, delta, error_code: brief.error_code }));
      return;
    }
    const artifact = await fresh.version(brief.result.version_id);
    assert.deepEqual(artifact.input_version_ids.toSorted(), [selected.id, table.id].sort());
    const bytes = Buffer.from(await fresh.download(artifact.id));
    assert.equal(digest(bytes), artifact.sha256);
    assert.equal(bytes.toString(), brief.result.text);
    assert.equal(brief.result.text, output.choices[0].message.content);
    const replay = await agents.act(done.id, add);
    assert.equal(task(replay, key).run_id, brief.run_id);
    assert.equal(server.calls.length, 2);
    assert.equal((await db.query('SELECT id FROM model_usage WHERE project_id=$1', [project_id])).rowCount, 2);
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [brief.run_id])).rowCount, 1);
    t.diagnostic(JSON.stringify({ latency_ms, delta, summary: brief.result.text, sha256: artifact.sha256,
      experiment, goal_sha256: digest(goal), messages_sha256: digest(JSON.stringify(input.messages)) }));
    // This checks the real answer. A syntactically valid but incorrect answer fails the experiment.
    const numbers = brief.result.text.replace(/(\d),(?=\d{3}\b)/gu, '$1').match(/[+-]?\d+(?:\.\d+)?/gu);
    assert.deepEqual(numbers?.map(Number), [mean]);
    assert.match(brief.result.text, /(?:\bms\b|milliseconds?\b)/iu);
    if (synthesis) {
      assert.match(brief.result.text, /\bQwen\b/iu);
      assert.match(brief.result.text, /\bSVG\b/iu);
      const next = connectReading({ api, project_id, headers: await login(user.id) });
      const continued = await next.agents.show(start.id);
      assert.equal(task(continued, key).result.version_id, artifact.id);
      assert.deepEqual(Buffer.from(await next.download(artifact.id)), bytes);
      const edited = await next.commit(artifact, brief.result.text + '\n\nReviewed with the original chart.');
      assert.equal(edited.parent_id, artifact.id);
      assert.deepEqual(edited.input_version_ids, artifact.input_version_ids);
      assert.deepEqual(Buffer.from(await next.download(artifact.id)), bytes);
      assert.equal(server.calls.length, 2);
    }
  });
});
