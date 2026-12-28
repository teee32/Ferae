import assert from 'node:assert/strict';
import { change, finish, itemPath, nonce, pin, retain, review, selected, until, upload } from './memory-acceptance-lab.mjs';

const off = { mode: 'off' };
const uses = async (api, type, id) => (await api.get('/memory/uses/' + type + '/' + id)).items;
const preview = async (api, q, options = {}) =>
  (await api.post('/memory/recall', { q, ...options })).items.map(hit => hit.item.id);
const forget = (api, item) => api.send('DELETE', itemPath(item), { expected_version: item.version });
const asBackground = rows => rows.map(item => ({ type: item.category, text: item.content }));

async function ask(lab, actor, options, expected, capture = false) {
  const { calls, question, db } = lab;
  const start = calls.length;
  const turn = await actor.api.post('/conversations', { ...question, ...options });
  assert.equal(calls.length, start + 1);
  const { messages, model } = calls[start];
  const provider = options.provider_id === lab.other.id ? lab.other : lab.chat;
  assert.equal(model, provider.model);
  assert.deepEqual(messages.map(m => m.role), expected.length ? ['system', 'user', 'user'] : ['system', 'user']);
  if (expected.length) {
    const section = JSON.parse(messages[1].content);
    assert.match(section.description, /背景/u);
    assert.deepEqual(section.memories, asBackground(expected));
  }
  assert.equal(turn.citations[0].source_block_id, lab.block.id);
  assert.equal(turn.citations[0].revision_id, lab.document.revision_id);
  assert.deepEqual(turn.citations[0].locator, lab.block.locator);
  const receipts = await uses(actor.api, 'conversation', turn.id);
  assert.deepEqual(receipts.filter(r => r.relation === 'direct').map(pin), expected.map(pin));
  assert.equal(receipts.filter(r => r.relation === 'capture').length, Number(capture));
  const saved = await db.query(`SELECT item_id AS id, version, relation, reason, tokens, position FROM memory_uses
    WHERE target_id=$1 AND target_kind='conversation' AND user_id=$2 AND project_id=$3 AND provider_revision_id=$4
    ORDER BY position`, [turn.id, actor.id, lab.project_id, provider.revision_id]);
  assert.deepEqual(receipts, saved.rows);
  return turn;
}

async function nodes(lab, actor) {
  const { chat, calls, path, db } = lab;
  const { api, preference, agent } = actor;
  const start = calls.length;
  const tasks = [ { ...selected(preference), agent_id: agent.id }, off ].map((memory, i) => ({
    kind: 'model', key: 'unit' + i, goal: 'Chart review ' + i, memory, provider_id: chat.id,
    expected_provider_revision_id: chat.revision_id, budget: { output_tokens: 256 },
  }));
  const group = await api.post(path + '/agent-groups', { goal: 'Review trial', tasks }, nonce());
  const result = await finish(api, '/agent-groups/' + group.id);
  assert.equal(result.status, 'succeeded');
  assert.ok(group.tasks.every(t => !('memory' in t)));
  assert.ok(result.tasks.every(t => !('memory' in t)));
  const detailed = await api.get('/agent-groups/' + group.id + '?include_memory=true');
  for (const t of tasks) assert.deepEqual(detailed.tasks.find(r => r.key === t.key).memory, t.memory);
  await actor.readGroup(result, detailed);
  assert.equal(calls.length, start + 2);
  const requests = calls.slice(start).map(c => JSON.parse(c.messages.at(-1).content));
  for (const row of result.tasks) {
    const context = requests.find(request => request.goal === row.goal);
    assert.ok(context);
    const expected = row.key === 'unit0' ? [preference] : [];
    const section = context.memory ? JSON.parse(context.memory).memories : [];
    assert.deepEqual(section, asBackground(expected));
    const pins = (await uses(api, 'agent_job', row.run_id)).map(pin);
    assert.deepEqual(pins, expected.map(pin));
    const saved = await db.query(`SELECT item_id AS id,version FROM memory_uses
      WHERE user_id=$1 AND target_kind='agent_job' AND target_id=$2`, [actor.id, row.run_id]);
    assert.deepEqual(saved.rows, pins);
    assert.equal(row.charged.model_calls, 1);
  }
}

// Check a working project delegation independently from the browser session.
// Only synthetic project and memory data live in this disposable instance.
async function projectDelegation(lab, note) {
  const { path, port, project_id, a: { api }, calls } = lab;
  const before = calls.length;
  const clients = path + '/external-clients';
  const { token, client } = await api.post(clients, {
    label: 'Scoped project reader', scopes: ['project.read', 'knowledge.search'],
    expires_at: new Date(Date.now() + 120_000).toISOString(),
  });
  const base = 'http://127.0.0.1:' + port + '/api/v1';
  const options = { redirect: 'error', headers: { authorization: 'Bearer ' + token } };
  const external = async (name, args, status = 200) => {
    const response = await fetch(base + '/external/call', { ...options, method: 'POST',
      signal: AbortSignal.timeout(10_000), headers: { ...options.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ name, arguments: args }) });
    assert.equal(response.status, status);
    const body = await response.json();
    assert.ok(!JSON.stringify(body).includes(note.content));
    return body.result;
  };
  assert.equal((await external('project_info', {})).id, project_id);
  assert.deepEqual((await external('search_knowledge', { q: 'optical thickness' })).items, []);
  for (const endpoint of ['/memory/settings', itemPath(note), itemPath(note) + '/versions']) {
    const response = await fetch(base + endpoint, { ...options, signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 401);
    const payload = await response.text();
    assert.ok(!payload.includes(note.content));
  }
  assert.equal((await api.get(itemPath(note))).content, note.content);
  await api.send('DELETE', clients + '/' + client.id);
  await external('project_info', {}, 401);
  assert.equal(calls.length, before);
  console.log('Project delegation can read the project but neither private records nor personal settings');
}

export async function isolation(lab) {
  const { a, b, project_id, second, db, other, chat, embed } = lab;
  for (const actor of [a, b]) {
    assert.equal((await actor.api.get('/auth/me')).user.id, actor.id);
    await actor.api.post('/auth/logout');
    await actor.signIn();
    const memory = { agent_id: actor.agent.id };
    const current = actor.preference;
    assert.deepEqual(await preview(actor.api, 'Prepare plots', { project_id, ...memory }), [current.id]);
    await ask(lab, actor, { question: 'Prepare plots on gas turbine efficiency', memory }, [current]);
    await nodes(lab, actor);
  }
  const grants = (await b.api.get('/grants')).items;
  assert.ok(grants.find(r => r.id === chat.grant.id && r.active && !r.expires_at));
  assert.ok(grants.find(r => r.id === embed.grant.id && !r.active));
  await b.api.denied(itemPath(a.preference));
  await a.api.denied(itemPath(b.preference));
  assert.equal((await db.query("SELECT FROM memory_items WHERE origin<>'manual'")).rowCount, 0);
  const sibling = await a.api.post('/memory/agents', { name: 'Editor', copy_from: pin(a.agent) });
  assert.deepEqual(await preview(a.api, 'Prepare plots', { project_id, agent_id: sibling.id }), []);
  const parallel = await retain(a.api, 'Prepare plots with matplotlib.', { agent_id: sibling.id, slot: 'charts' });
  assert.deepEqual(await preview(a.api, 'Prepare plots', { project_id, agent_id: sibling.id }), [parallel.id]);
  const global = await retain(a.api, 'Report optical thickness in micrometers.', { slot: 'units' });
  const note = await retain(a.api, 'Report optical thickness in millimeters.', { project_id, slot: 'units' });
  assert.deepEqual(await preview(a.api, 'optical thickness', { project_id }), [note.id]);
  await projectDelegation(lab, note);
  assert.deepEqual(await preview(a.api, 'optical thickness', { project_id: second }), [global.id]);
  await ask(lab, a, { memory: selected(global), provider_id: other.id }, [global]);
  const revised = await retain(a.api, 'Report optical thickness in centimeters.', { slot: 'units' });
  assert.equal(revised.status, 'pending');
  assert.deepEqual(revised.conflict, pin(global));
  await a.api.send('POST', itemPath(revised) + '/review', { action: 'confirm', expected_version: revised.version }, {}, 409);
  const accepted = await review(a.api, revised, pin(global));
  assert.equal(accepted.replaces, global.id);
  assert.equal((await a.api.get(itemPath(global))).status, 'superseded');
  assert.deepEqual(await preview(a.api, 'optical thickness', { project_id: second }), [accepted.id]);
  await ask(lab, a, { memory: selected(accepted) }, [accepted]);
  console.log('Sessions renewed, same model and template, per-node delivery, cross-project and replacement checks passed');
}

async function checkpoint(lab) {
  const { a: { api }, db, project_id, chat, question, calls } = lab;
  const note = await retain(api, 'Prefer amethyst chart borders.', { project_id, slot: 'borders' });
  const thread = await api.post('/threads', { project_id });
  const path = '/threads/' + thread.id;
  await api.patch(path, { version: thread.version, document_ids: question.document_ids,
    provider_id: chat.id, auto_compact: false });
  async function submit(action, body) {
    const receipt = await api.post(path + '/' + action, body, nonce());
    const result = await until(async () => {
      const row = (await api.get(path)).messages.find(r => r.id === receipt.id);
      return row && !['queued', 'running'].includes(row.status) && row;
    });
    assert.equal(result.status, 'succeeded');
    return receipt.id;
  }
  assert.equal(note.use_count, 0);
  assert.equal(note.last_used_at, null);
  await preview(api, 'amethyst', { project_id });
  assert.equal((await api.get(itemPath(note))).use_count, 0);
  let firstUse;
  async function checkFrequency() {
    const current = await api.get(itemPath(note));
    assert.equal(current.use_count, 1);
    assert.ok(Date.parse(current.last_used_at));
    firstUse ??= current.last_used_at;
    assert.equal(current.last_used_at, firstUse);
    assert.equal(current.version, note.version);
  }
  for (const relation of ['direct', 'inherited', 'inherited']) {
    const id = await submit('messages', { question: question.question, memory: relation === 'direct' ? selected(note) : undefined });
    const [use] = await uses(api, 'message', id);
    assert.deepEqual([use.relation, pin(use)], [relation, pin(note)]);
    await checkFrequency();
  }
  await submit('compact', {});
  const [latest] = (await api.get(path)).checkpoints;
  const [use] = await uses(api, 'checkpoint', latest.id);
  assert.deepEqual([use.relation, pin(use)], ['inherited', pin(note)]);
  assert.ok(latest.summary.length);
  await checkFrequency();
  await forget(api, note);
  const after = await api.get(path);
  assert.deepEqual(after.checkpoints, []);
  assert.ok(after.messages.every(m => m.unavailable && !m.content));
  assert.equal((await db.query('SELECT summary FROM thread_context_checkpoints WHERE id=$1', [latest.id])).rows[0].summary, '');
  assert.equal((await db.query('SELECT FROM memory_versions WHERE item_id=$1', [note.id])).rowCount, 0);
  await submit('messages', { question: question.question });
  assert.ok(!JSON.stringify(calls.at(-1)).includes(latest.summary));
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /amethyst/u);
  lab.erased = note;
}

async function accessChanges(lab) {
  const { a, b, project_id, path, chat, calls } = lab;
  const peer = await retain(a.api, 'Copper trial, inspect bearing alignment.', { category: 'method', project_id });
  await b.api.denied(itemPath(peer));
  const share = itemPath(peer) + '/share';
  await a.api.post(share, { action: 'share', expected_version: peer.version,
    provider_revision_ids: [chat.revision_id] });
  assert.equal((await b.api.get(itemPath(peer))).scope, 'shared');
  const read = await ask(lab, b, { memory: selected(peer) }, [peer]);
  const detail = path + '/science/questions/' + read.id;
  assert.equal((await b.api.get(detail)).answer, read.answer);
  await a.api.post(share, { action: 'withdraw', expected_version: peer.version });
  await b.api.denied(itemPath(peer));
  await b.api.denied(detail);
  await a.api.post(share, { action: 'share', expected_version: peer.version,
    expected_sharing_version: 1, provider_revision_ids: [chat.revision_id] });
  await b.api.denied(detail);
  await b.api.send('DELETE', path + '/members/' + a.id);
  await b.api.denied(itemPath(peer));
  await a.api.denied(itemPath(peer));
  await b.api.post(path + '/members', { user_id: a.id, role: 'editor' });
  await forget(a.api, peer);
  const source = await upload(b.api, project_id, 'calibration.md', 'Check the calibration table on the blue page.');
  const [block] = (await a.api.get('/documents/' + source.id + '/blocks')).items;
  const proposal = await retain(a.api, 'Use the blue calibration table.', {
    project_id, category: 'method', source: {
      kind: 'block', document_id: source.id, revision_id: source.revision_id, source_block_id: block.id,
    },
  });
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.policy, 'selected');
  const item = await review(a.api, proposal);
  const turn = await ask(lab, a, { memory: selected(item) }, [item]);
  const count = calls.length;
  await b.api.send('DELETE', path + '/documents/' + source.id);
  await a.api.get('/documents/' + lab.document.id);
  await a.api.denied(itemPath(item));
  await a.api.denied(path + '/science/questions/' + turn.id);
  await a.api.send('POST', '/conversations', { ...lab.question, memory: selected(item) }, {}, 404);
  assert.equal(calls.length, count);
  await forget(a.api, item);
}

export async function conversations(lab) {
  const { a, db, question, failure } = lab;
  const cue = '请记住我偏好分点回答。Gas turbine efficiency';
  const captured = async () => (await db.query("SELECT FROM memory_items WHERE origin IN ('explicit','inferred')")).rowCount;
  await ask(lab, a, { question: cue, memory: off }, []);
  await ask(lab, a, { question: '这次请用简短回答。Gas turbine efficiency' }, []);
  const result = await a.api.send('POST', '/conversations', { ...question, question: cue, provider_id: failure.id }, {}, 502);
  assert.equal(result.error.code, 'model_request_rejected');
  assert.equal(await captured(), 0);
  const turn = await ask(lab, a, { question: cue }, [], true);
  assert.equal(await captured(), 1);
  const [entry] = await uses(a.api, 'conversation', turn.id);
  const pending = await a.api.get(itemPath(entry));
  assert.equal(pending.status, 'pending');
  assert.equal(pending.content, '我偏好分点回答');
  assert.equal(pending.source.id, turn.id);
  await forget(a.api, pending);
  await checkpoint(lab);
  await accessChanges(lab);
  console.log('Explicit, temporary, failed and erased turns, checkpoint, provenance, sharing and membership checked');
}

export async function experience(lab) {
  const { a: { api }, project_id, path, calls, db, erased } = lab;
  const before = calls.length;
  const config = await change(api, { background: true, learn_from_tasks: true });
  const doc = await upload(api, project_id, 'readings.csv', 'time,pressure\n1,10\n2,20\n', 'text/csv');
  const file = { document_id: doc.id, revision_id: doc.revision_id };
  const input = { file, x: 'time', y: 'pressure', style: 'line', limit: 20 };
  const run = async body => {
    const job = await api.post(path + '/workflows/runs', body, nonce());
    return finish(api, '/jobs/' + job.id);
  };
  const results = [await run(input), await run(input), await run({ ...input, y: 'missingHeader' })];
  assert.deepEqual(results.map(r => r.status), ['succeeded', 'succeeded', 'failed']);
  assert.equal(results[2].error_code, 'missing_column');
  const entries = await until(async () => {
    const { items } = await api.post('/memory/search', { project_id, status: 'pending' });
    const outcomes = items.filter(r => r.origin === 'outcome');
    return outcomes.length === 2 && outcomes.some(r => r.occurrences === 2) && outcomes;
  });
  const method = await review(api, entries.find(r => r.category === 'method'));
  const lesson = await review(api, entries.find(r => r.category === 'lesson'));
  assert.deepEqual(method.source.job_ids.sort(), results.slice(0, 2).map(r => r.id).sort());
  assert.deepEqual(lesson.source.job_ids, [results[2].id]);
  assert.match(lesson.content, /找不到列/u);
  assert.doesNotMatch(JSON.stringify(entries), /missingHeader|pressure|readings/u);
  assert.ok((await preview(api, '列名', { project_id })).includes(lesson.id));
  const proposal = await api.post(itemPath(method) + '/proposal', { expected_version: method.version });
  assert.equal(proposal.workflow.steps.length, 3);
  assert.equal((await api.get(path + '/workflows')).items.length, 0);
  const saved = await api.post(path + '/workflows/templates', proposal.workflow);
  const applied = await run({ template_id: saved.id, version: saved.version, parameters: {
    s1_file: file, s2_x: 'time', s2_y: 'pressure', s3_style: 'bar', s3_limit: 8,
  } });
  assert.equal(applied.status, 'succeeded');
  await until(async () => (await db.query('SELECT FROM memory_activity WHERE job_id=$1', [applied.id])).rowCount === 0);
  const original = await api.get(itemPath(method));
  assert.equal(original.version, method.version);
  assert.equal(original.occurrences, 2);
  assert.deepEqual(original.source.job_ids.slice().sort(), method.source.job_ids);
  assert.deepEqual((await api.get(path + '/workflow-memory')).items, []);

  // A user can opt in to a single real result independently of the worker.
  await change(api, { background: false, learn_from_tasks: false });
  const event = await run({ ...input, x: 'unavailableColumn' });
  assert.equal(event.error_code, 'missing_column');
  assert.equal((await db.query('SELECT FROM memory_activity WHERE job_id=$1', [event.id])).rowCount, 0);
  const agent_id = lab.a.agent.id;
  const once = { project_id, agent_id, job_id: event.id, event_cursor: event.event_cursor };
  const draft = await api.post('/memory/experience', once);
  assert.equal(draft.status, 'pending');
  assert.equal(draft.agent_id, agent_id);
  assert.deepEqual(draft.source.job_ids, [event.id]);
  assert.doesNotMatch(JSON.stringify(draft), /unavailableColumn|readings/u);
  const duplicate = await api.send('POST', '/memory/experience', once, {}, 409);
  assert.equal(duplicate.error.code, 'memory_outcome_unavailable');
  const approved = await review(api, draft);
  assert.ok((await preview(api, '列名', { project_id, agent_id })).includes(approved.id));
  await forget(api, approved);
  await api.send('POST', '/memory/experience', once, {}, 409);
  assert.equal(calls.length, before);
  assert.ok((await api.get('/memory/jobs')).items.some(r => r.settings_version === config.version && r.automatic && r.status === 'succeeded'));
  await api.denied(itemPath(erased));
  assert.deepEqual(await preview(api, 'amethyst', { project_id }), []);
  assert.equal((await db.query('SELECT FROM memory_items WHERE deleted_at IS NOT NULL AND content<>$1', [''])).rowCount, 0);
  assert.equal((await db.query("SELECT FROM memory_items WHERE content LIKE '%圆形图%'")).rowCount, 0);
  console.log('Two CSV successes and one missing column, reviewed rerun, second failure and manual learning passed');
}
