// Real browser and Ferae service. The default requires verified local Qwen
// artifacts. Only an explicit fixture flag selects the synthetic protocol peer.
import { availablePort, browserAPI, browserProject, configureCatalog, protocolPeer, startSource } from './platform-browser-fixture.mjs';
import { clientOrigin } from '../agents/platform-participant.js';
import { checkPublicExamples } from './platform-quickstart-checks.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { plannerModel } from '../agents/platform-acceptance-local-runtime.mjs';
import { until } from '../agents/platform-client.js';
import { reviewReport, runPlanner } from '../agents/platform-planner-interaction.mjs';
import { plannerLogin } from '../agents/platform-planner-login.mjs';
import { inspect, isolate, start } from '../database/platform-release-fixture.mjs';
import { measurements, verifyTurn } from './platform-study-data.mjs';
import { studyRecord } from './platform-study-record.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const fixture = process.env.FERAE_TEST_BROWSER_FIXTURE;
if (fixture !== undefined) assert.ok(['graph', 'roles', 'correct', 'append'].includes(fixture));
const selectRoles = fixture ? fixture !== 'graph' : process.env.FERAE_TEST_ROLE_SELECTION === '1';
const correct = fixture ? ['correct', 'append'].includes(fixture) : process.env.FERAE_TEST_ROLE_CORRECTION === '1';
const comprehensive = !fixture && process.env.FERAE_TEST_ROLE_STUDY === '1';
const cancelTour = server => fixture ? fixture === 'correct' : server.model.includes('0.5b');
assert.ok(!(correct || comprehensive) || selectRoles);
assert.ok(!correct || !comprehensive, 'The correction run uses the original goal');
const goal = selectRoles
  ? comprehensive
    ? 'Study Qwen inference latency. Select all roles with Qwen in their goals, including evidence, statistics, chart, report and final verification. Omit unrelated topics.'
    : 'Choose the final role that verifies the Qwen latency report. Its prerequisites run automatically. Exclude tourism.'
  : 'Study Qwen inference latency. Include all five Qwen roles. Preserve every listed dependency and share_from exactly. Return the complete matching agent objects.';

// Report only a digest and differences from the proposed role allow-list.
// Never print provider bodies, user data, login cookies or raw model output.
function inspectPlan(call) {
  if (!call?.response.length) return {};
  const bytes = Buffer.concat(call.response);
  try {
    const wire = JSON.parse(Buffer.concat(call.request));
    const { agents } = JSON.parse(wire.messages[1].content);
    const choice = JSON.parse(bytes).choices[0];
    const { tasks, roles } = JSON.parse(choice.message.content);
    if (selectRoles) return { finish: choice.finish_reason, selected: roles.map(key =>
      agents.find(a => a.key === key)?.key ?? 'unknown') };
    const comparisons = tasks.map(item => {
      const role = agents.find(a => a.key === item.key);
      if (!role) return { unknown: true };
      const known = keys => (keys ?? []).map(key => agents.find(a => a.key === key)?.key ?? 'unknown');
      return { key: role.key, same_goal: item.goal === role.goal, depends_on: known(item.depends_on),
        share_from: known(item.share_from), extra_shares: known(item.share_from).filter(k => !role.share_from?.includes(k)) };
    });
    return { finish: choice.finish_reason, comparisons };
  } catch { return { response_sha256: digest(bytes) }; }
}

async function prepare(api, sdk, project) {
  const { values, excerpt } = await measurements(false);
  const csv = await sdk.save({ kind: 'csv' }, 'turn,latency_ms\n' + values.map((n, i) => (i + 1) + ',' + n).join('\n') + '\n');
  const excluded = await sdk.save({ kind: 'csv' }, 'excluded,latency_ms\nprivate,787878\n');
  const form = new FormData();
  form.set('project_id', project);
  form.set('file', new Blob([excerpt], { type: 'text/markdown' }), 'Qwen.md');
  const source = await api('documents', 'POST', form, 201);
  const job = await until(() => api('jobs/' + source.job_id), j => ['succeeded', 'failed'].includes(j.status), 60_000);
  assert.equal(job.status, 'succeeded');
  const blocks = (await api('documents/' + source.id + '/blocks')).items;
  assert.ok(blocks.length > 0);
  return { values, excerpt, csv, excluded, source, blocks };
}

async function checkModel(server, db, sdk, group, account, inputs) {
  const { provider, grant, user } = account;
  const { source, csv, excluded } = inputs;
  const planner = group.tasks.find(task => task.key === 'planner');
  assert.equal(server.calls.length, 1);
  const [{ request, response }] = server.calls;
  const wire = JSON.parse(Buffer.concat(request));
  const recorded = JSON.parse(Buffer.concat(response));
  for (const value of [server.token, user.id, grant.id, provider.id, csv.id, excluded.id, source.id,
    source.revision_id, 'latency_ms', '16,150', '787878']) {
    assert.ok(!JSON.stringify(wire).includes(value), 'The planner received information outside the selected roles');
  }
  assert.equal(wire.model, server.model);
  assert.equal(wire.response_format.type, 'json_schema');
  assert.equal(wire.response_format.json_schema.strict, true);
  const prompt = JSON.parse(wire.messages[1].content);
  assert.equal(prompt.goal, goal);
  for (const field of ['files', 'evidence', 'upstream']) assert.deepEqual(prompt[field], []);
  const raw = recorded.choices[0].message.content;
  assert.equal(planner.result.text, raw);
  const selection = JSON.parse(raw);
  let tasks = selection.tasks;
  if (selectRoles) {
    assert.equal(wire.response_format.json_schema.name, 'agent_roles');
    assert.deepEqual(Object.keys(selection), ['roles']);
    assert.deepEqual(prompt.agents.map(a => a.key), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
    assert.equal(prompt.agents[5].goal, 'Write a tourist guide');
    if (correct) {
      assert.deepEqual(selection.roles, cancelTour(server) ? ['a2', 'a4', 'a6'] : ['a4']);
      assert.equal(!!group.tasks.find(t => t.key === 'a6'), selection.roles.includes('a6'));
    } else assert.ok(selection.roles.includes('a5') && !selection.roles.includes('a6'));
    // Compare with the pinned role graph. The model response contains keys only.
    tasks = prompt.agents.slice(0, 5);
    assert.equal(planner.plan_format, 'select_roles');
  }
  assert.deepEqual(tasks.map(t => t.key).sort(), ['a1', 'a2', 'a3', 'a4', 'a5']);
  for (const proposal of tasks) {
    const candidate = prompt.agents.find(item => item.key === proposal.key);
    const role = group.tasks.find(t => t.key === proposal.key);
    assert.equal(proposal.goal, candidate.goal);
    assert.equal(role.goal, proposal.key === 'a4' ? 'Reviewed Qwen latency report' : proposal.goal);
    for (const field of ['depends_on', 'share_from']) {
      assert.deepEqual(proposal[field] ?? [], candidate[field] ?? []);
      assert.deepEqual(role[field].filter(key => key !== 'planner'), proposal[field] ?? []);
    }
    if (correct && role.key === 'a5') {
      assert.equal(role.kind, 'summary');
      assert.deepEqual(role.depends_on, ['a2', 'a4']);
    } else assert.ok(role.depends_on.includes('planner') && !role.share_from.includes('planner'));
    assert.ok(!role.provider_id);
  }
  const metrics = await server.counters();
  const latency_ms = await verifyTurn(db, sdk, group, planner, provider, grant, user.id, metrics, recorded);
  assert.equal(group.charged.model_calls, 1);
  assert.equal(group.charged.input_tokens, metrics.prompt);
  assert.equal(group.charged.output_tokens, metrics.generated);
  return { ...metrics, latency_ms, proposal_sha256: digest(raw) };
}

async function checkTimeline(sdk, group, inputs) {
  const tasks = Object.fromEntries(group.tasks.map(t => [t.key, t]));
  const steps = {};
  const { items: events } = await sdk.agents.history(group.id);
  assert.deepEqual(events.filter(e => e.kind === 'plan_review').map(e => [e.task_key, e.stage]), [['planner', 'paused']]);
  if (correct) {
    assert.deepEqual(events.filter(e => e.kind === 'add').map(e => e.task_key), ['a5']);
    assert.deepEqual(events.filter(e => e.kind === 'cancel').map(e => e.task_key), tasks.a6 ? ['a6'] : []);
  }
  for (const task of group.tasks) {
    if (correct && task.key === 'a6') {
      assert.equal(task.status, 'cancelled');
      assert.equal(task.started_at, null);
      assert.equal(task.attempts, 0);
      assert.equal(task.result, null);
      assert.deepEqual((await sdk.agents.steps(group.id, task.run_id)).items, []);
      continue;
    }
    assert.equal(task.status, 'succeeded');
    assert.equal(task.attempts, 1);
    const { items } = await sdk.agents.steps(group.id, task.run_id);
    assert.equal(items.length, 1);
    assert.equal(items[0].status, 'succeeded');
    steps[task.key] = items[0];
    for (const key of task.depends_on ?? []) {
      assert.ok(Date.parse(task.started_at) >= Date.parse(tasks[key].finished_at));
    }
  }
  assert.equal(steps.a1.evidence, 'source');
  assert.equal(steps.a1.pins.sources[0].revision_id, inputs.source.revision_id);
  assert.ok(steps.a1.pins.sources[0].fingerprint);
  const overlap = (a, b) => Math.min(Date.parse(a.finished_at), Date.parse(b.finished_at)) -
    Math.max(Date.parse(a.started_at), Date.parse(b.started_at));
  const task_overlap_ms = overlap(tasks.a1, tasks.a2);
  const step_overlap_ms = overlap(steps.a1, steps.a2);
  assert.ok(task_overlap_ms > 0 && step_overlap_ms > 0, 'Search and statistics did not overlap');
  return { task_overlap_ms, step_overlap_ms, events: events.length };
}

async function checkReport(sdk, group, { source, csv, excluded, blocks, values }) {
  const { a1, a2, a3, a4, a5 } = Object.fromEntries(group.tasks.map(t => [t.key, t]));
  assert.ok(!JSON.stringify(group).includes(excluded.id));
  assert.deepEqual(a1.document_ids, [source.id]);
  const hits = JSON.parse(a1.result.text);
  assert.ok(hits.some(hit => /Qwen/.test(hit.quote)));
  for (const hit of hits) {
    const block = blocks.find(b => b.id === hit.source_block_id);
    assert.ok(block && hit.quote && block.text.startsWith(hit.quote));
    assert.equal(hit.document_id, source.id);
    assert.equal(hit.revision_id, source.revision_id);
    assert.deepEqual(hit.locator, block.locator);
  }
  const read = async (task, ids) => {
    const version = await sdk.version(task.result.version_id);
    const bytes = Buffer.from(await sdk.download(version.id));
    assert.equal(digest(bytes), version.sha256);
    assert.deepEqual(version.input_version_ids.toSorted(), ids.toSorted());
    return { ...version, text: bytes.toString() };
  };
  const table = await read(a2, [csv.id]);
  assert.equal(table.text, a2.result.text);
  assert.deepEqual(JSON.parse(table.text).columns[1], {
    name: 'latency_ms', count: 4, min: 10149, max: 16509, mean: 13440.5,
  });
  const chart = await read(a3, [csv.id]);
  assert.match(chart.text, /<svg/);
  assert.deepEqual([...chart.text.matchAll(/<title>(\d+) · (\d+)<\/title>/gu)]
    .map(([, turn, value]) => [Number(turn), Number(value)]), values.map((v, i) => [i + 1, v]));
  const report = await read(a4, [chart.id, table.id]);
  assert.equal(report.text, a4.result.text);
  assert.match(report.text, /Reviewed Qwen latency report/);
  assert.match(report.text, /^## a3 · SVG$/mu);
  assert.match(report.text, /^## a2 · JSON$/mu);
  for (const ref of [chart.sha256, hits[0].source_block_id, '13440.5']) assert.ok(report.text.includes(ref));
  for (const ref of [report.id, table.id, chart.sha256]) assert.ok(a5.result.text.includes(ref));
  return { hits: hits.length, mean_ms: 13440.5, report_sha256: report.sha256, svg_sha256: chart.sha256 };
}

async function checkReportEdit(api, sdk, second, group, { page, peer, user }, record) {
  const { a2, a3, a4 } = Object.fromEntries(group.tasks.map(t => [t.key, t]));
  const original = await sdk.version(a4.result.version_id);
  const head = () => api('artifacts/' + original.artifact_id);
  assert.deepEqual(await head(), original);
  assert.equal(original.run_id, a4.run_id);
  const steps = await sdk.agents.steps(group.id, a4.run_id);
  const history = await sdk.agents.history(group.id);
  const { version, revised } = await reviewReport({
    page, peer, original, text: a4.result.text, chartId: a3.result.version_id, record,
  });

  // Neither the stale save nor recovery of its draft can move the project head.
  assert.notEqual(version.id, original.id);
  assert.equal(version.project_id, group.project_id);
  assert.equal(version.artifact_id, original.artifact_id);
  assert.equal(version.parent_id, original.id);
  assert.equal(version.kind, 'markdown');
  assert.equal(version.author_id, user.id);
  assert.equal(version.run_id, null);
  assert.ok(version.sealed_at);
  assert.deepEqual(version.input_version_ids, original.input_version_ids);
  assert.deepEqual(version.input_version_ids.toSorted(), [a2.result.version_id, a3.result.version_id].sort());
  assert.equal(version.byte_size, Buffer.byteLength(revised));
  assert.equal(version.sha256, digest(revised));
  assert.deepEqual(await head(), version);
  assert.deepEqual(await second.version(version.id), version);
  assert.equal(digest(Buffer.from(await second.download(version.id))), version.sha256);
  assert.deepEqual(await second.version(original.id), original);
  assert.equal(digest(Buffer.from(await second.download(original.id))), original.sha256);
  // Avoid printing model output and report bodies on a history mismatch.
  assert.ok(isDeepStrictEqual(await second.agents.show(group.id), group), 'Report editing rewrote the task group');
  assert.ok(isDeepStrictEqual(await second.agents.steps(group.id, a4.run_id), steps), 'Report editing changed the report run');
  assert.ok(isDeepStrictEqual(await second.agents.history(group.id), history), 'Report editing changed agent history');
  return version.sha256;
}

const title = fixture ? 'Ferae browser protocol / ' + fixture : 'Ferae browser study with verified local Qwen';
test(title + ' / independent passkey sessions', { timeout: 300_000 }, async t => {
  const release = fixture ? { fixture } : await inspect(process.cwd());
  t.diagnostic(JSON.stringify(release));
  const port = fixture ? await availablePort() : Number(process.env.FERAE_TEST_READING_PORT);
  assert.ok(Number.isInteger(port) && port > 1023 && port < 65536);
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { database, data, db } = await isolate(cleanup);
  const server = fixture ? await protocolPeer(cleanup, fixture) : await plannerModel(t);
  const origin = 'http://localhost:' + port;
  const client = await clientOrigin(cleanup);
  const bootstrap = randomBytes(32).toString('base64url');
  const env = {
    PATH: process.env.PATH, NODE_ENV: 'production', PUBLIC_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port),
    FERAE_CLIENT_ORIGINS: client, WEBAUTHN_RP_ID: 'localhost', DATABASE_URL: database.href, DATA_DIR: data, TMPDIR: data,
    MASTER_KEY: randomBytes(32).toString('base64'), BOOTSTRAP_TOKEN: bootstrap, RUN_WORKER: 'true',
    PLUGINS_ENABLED: fixture && fixture !== 'graph' ? 'true' : 'false', FERAE_AGENT_CONCURRENCY: '2', MODEL_ALLOWED_ORIGINS: server.origin,
  };
  if (fixture) {
    if (env.PLUGINS_ENABLED === 'true') env.FERAE_PLUGIN_CATALOG_FILE = await configureCatalog(data);
    await startSource(env, cleanup);
  } else await start(process.cwd(), env, cleanup);
  const account = await plannerLogin(cleanup, { origin, client, bootstrap, server });
  const { page, peer, provider } = account;
  const record = studyRecord();
  if (record.enabled) for (const view of [page, peer]) await view.setViewportSize({ width: 1440, height: 1320 });
  const api = browserAPI(page);
  const { id: project } = await api('projects', 'POST', { title: 'Ferae study', visibility: 'private' }, 201);
  const sdk = browserProject(page, project);
  const second = browserProject(peer, project);
  const inputs = await prepare(api, sdk, project);
  assert.deepEqual(await server.counters(), { prompt: 0, generated: 0 });
  try {
    const id = await runPlanner({
      page, peer, project, provider: provider.id, csv: inputs.csv.id, documentId: inputs.source.id, goal, selectRoles, correct, record,
    });
    const group = await second.agents.show(id);
    assert.equal(group.status, correct && cancelTour(server) ? 'partial' : 'succeeded');
    assert.deepEqual(await sdk.agents.show(id), group);
    const model = await checkModel(server, db, second, group, account, inputs);
    const timing = await checkTimeline(second, group, inputs);
    const report = await checkReport(sdk, group, inputs);
    const edited_report_sha256 = await checkReportEdit(api, sdk, second, group, account, record);
    assert.equal(server.calls.length, 1);
    if (fixture) {
      await checkPublicExamples({ account, project, group, api, plugins: env.PLUGINS_ENABLED === 'true' });
      assert.equal(server.calls.length, 1);
    }
    const result = { ...model, ...timing, ...report, edited_report_sha256, source_sha256: digest(inputs.excerpt) };
    t.diagnostic(JSON.stringify(result));
    await record.save(t, { ...release, model: server.model, weights: server.sha256, corrected: correct,
      selection: group.tasks.find(t => t.kind === 'plan').result.role_selection, status: group.status, result });
  } finally {
    t.diagnostic(JSON.stringify({ model: server.model, weights: server.sha256,
      calls: server.calls.length, metrics: await server.counters(), ...inspectPlan(server.calls[0]) }));
  }
});
