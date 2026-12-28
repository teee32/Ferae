import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const settings = '/memory/settings';
const itemPath = row => '/memory/items/' + row.id;
const pin = ({ id, version }) => ({ id, version });
const persona = api => api.post('/memory/agents', {
  name: 'Analyst', role: 'reader', template_key: 'research', template_version: '1',
});
async function optIn(api, ...providers) {
  const { version } = await api.get(settings);
  await api.patch(settings, { expected_version: version, enabled: providers.length > 0,
    provider_revision_ids: providers.map(p => p.revision_id) });
}
async function retain(api, scope, content, category = 'method') {
  const row = await api.post('/memory/items', { ...scope, content, confirmed: true, category });
  assert.equal(row.status, 'confirmed');
  return row;
}

const corpus = {
  thermal: 'Dissipate heat from the processor with a fan and copper fins.',
  beam: 'Measure tip displacement under a static bending load.',
  optics: 'Calibrate the camera lens against a checkerboard to improve focus.',
  garden: 'Water tomato seedlings in the greenhouse every morning.',
  archive: 'Organize original manuscripts by author and publication date.',
  voltage: 'Replace the battery if terminal potential falls below the cutoff.',
};
const queries = [
  ['CPU overheating prevention', 'thermal'], ['cantilever deflection', 'beam'],
  ['camera lens focus', 'optics'], ['irrigation schedule for young vegetables', 'garden'],
  ['sorting historical papers by writer and year', 'archive'], ['electrical cell undervoltage', 'voltage'],
  ['处理器过热', 'thermal'], ['植物浇水', 'garden'],
  ['xylophone', null], ['financial portfolio diversification', null], ['volcanic ash', null],
];

export async function vectorStudy(lab) {
  const { a, b, embedding, project_id, db, wire, report } = lab;
  const { api } = a;
  const scope = { project_id, agent_id: (await persona(api)).id };
  const items = new Map();
  const provider_revision_id = embedding.revision_id;
  await optIn(api, embedding);
  async function embed(text) {
    const { input, output, prompt } = await lab.receipt(a, embedding);
    assert.deepEqual(input.input, [text]);
    assert.equal(output.data.length, 1);
    const vector = output.data[0].embedding;
    assert.ok(vector.length === 768 && vector.every(Number.isFinite));
    return { vector, prompt };
  }
  for (const [name, text] of Object.entries(corpus)) {
    const item = await retain(api, scope, text);
    const index = await api.post(itemPath(item) + '/index', { expected_version: item.version, provider_revision_id });
    assert.equal(index.dimensions, 768);
    const { vector, prompt } = await embed(text);
    // Compare the actual GGUF response with the single-precision pgvector row.
    const { rows: [saved] } = await db.query(`SELECT embedding::text AS data FROM memory_embeddings
      WHERE item_id=$1 AND version=$2 AND user_id=$3 AND provider_revision_id=$4`,
    [item.id, item.version, a.id, provider_revision_id]);
    assert.deepEqual(JSON.parse(saved.data).map(Math.fround), vector.map(Math.fround));
    items.set(item.id, { name, item });
    report('index', { name, prompt, dimensions: index.dimensions });
  }
  await b.api.denied(itemPath(items.values().next().value.item));
  await optIn(b.api, embedding);
  const blocked = await b.api.send('POST', '/memory/recall',
    { project_id, q: queries[0][0], mode: 'semantic', provider_revision_id }, {}, 409);
  assert.equal(blocked.error.code, 'memory_index_missing');
  assert.equal(wire.count(), 0);
  const distances = [];
  for (const [q, target] of queries) {
    for (const mode of ['fulltext', 'semantic', 'hybrid']) {
      const result = await api.post('/memory/recall', { ...scope, q, mode,
        provider_revision_id: mode === 'fulltext' ? undefined : provider_revision_id });
      assert.equal(result.mode, mode);
      const hits = result.items.map(({ item, reason }) => {
        const expected = items.get(item.id);
        assert.deepEqual(pin(item), pin(expected.item));
        // The optics query also shares exact terms with its target.
        // Pure semantic recall should still report only vector evidence.
        if (mode === 'semantic') assert.equal(reason, 'semantic');
        return { name: expected.name, reason };
      });
      let prompt = 0, cosine;
      if (mode !== 'fulltext') {
        const observed = await embed(q);
        prompt = observed.prompt;
        const { rows } = await db.query(`SELECT item_id, 1-(embedding <=> $1::vector) AS cosine
          FROM memory_embeddings WHERE user_id=$2 AND agent_id=$3 ORDER BY cosine DESC`,
        [JSON.stringify(observed.vector), a.id, scope.agent_id]);
        assert.equal(rows.length, items.size);
        if (mode === 'semantic') distances.push({ target, rows });
        cosine = Object.fromEntries(rows.map(row => [items.get(row.item_id).name, Number(row.cosine.toFixed(4))]));
      }
      assert.equal(wire.count(), 0);
      report('recall', { q, target, mode, hits, prompt, cosine });
    }
  }
  // Sensitivity analysis only. Do not rerank results, tune the model, or
  // change the service threshold. Compare full precision before rounding.
  for (const cutoff of [0.45, 0.5, 0.55, 0.6, 0.65]) {
    let found = 0, unrelated = 0, negativeHits = 0;
    for (const { target, rows } of distances) {
      const keep = rows.filter(r => r.cosine >= cutoff).map(r => items.get(r.item_id).name);
      found += Number(keep.includes(target));
      unrelated += keep.filter(name => name !== target).length;
      negativeHits += Number(!target && keep.length > 0);
    }
    report('offline_threshold', { cutoff, found, unrelated, negativeHits });
  }
  const { item } = items.values().next().value;
  const updated = await api.patch(itemPath(item), { expected_version: item.version, content: 'Audit coolant pressure.' });
  assert.equal(updated.indexed, false);
  assert.equal((await db.query('SELECT FROM memory_embeddings WHERE item_id=$1', [item.id])).rowCount, 0);
  await b.api.send('DELETE', '/grants/' + embedding.grant_id);
  const denied = await api.send('POST', '/memory/recall',
    { ...scope, q: queries[0][0], mode: 'semantic', provider_revision_id }, {}, 409);
  assert.equal(denied.error.code, 'authorization_required');
  assert.equal(wire.count(), 0);
  await optIn(api);
  await optIn(b.api);
  report('embedding_controls', { other_user_calls: 0, old_vectors: 0, calls_after_revocation: 0 });
}

const article = 'In the cooling trial, the processor reached 82 degrees Celsius without a fan. With a fan it reached 61 degrees Celsius.';
const prompts = [
  'Summarize the cooling trial.',
  'What was the processor temperature with a fan?',
  'How much did the fan reduce the temperature?',
];
// Seven unrelated studies share topical words. They and the language
// preference fill the current default memory budget, measured by the API.
const distractors = [
  'The greenhouse cooling trial used a fan to move air above the tomato beds. Operators recorded soil ' +
    'temperature every morning and checked the humidity sensor after watering. The shaded plots were ' +
    'cooler than the beds at the south wall, except on rainy days. The air sensor read 29 degrees Celsius.',
  'The kiln cooling trial recorded the chamber temperature after each firing. The exhaust fan remained ' +
    'on until the ceramics reached room conditions. Hairline cracks appeared in thin cups near the door. ' +
    'Larger plates near the central shelf cooled more slowly and showed no visible fractures. The door ' +
    'opened at 41 degrees Celsius.',
  'In the archive cooling trial, fan vibration disturbed fragile maps on display. Temperature was ' +
    'measured near the glass cabinet and compared with the entrance hall. Staff moved the maps away from ' +
    'the vent and monitored the edges for signs of curling before reopening the room. Peak humidity ' +
    'reached 66 percent.',
  'The cheese cooling trial compared two storage racks at the dairy. The fan ran throughout the ' +
    'afternoon while the team logged changes in surface temperature. Air moved unevenly above the lower ' +
    'rack. The samples nearest the floor were slower to form a firm exterior. The samples weighed 900 ' +
    'grams.',
  'During a textile cooling trial the operators recorded the fabric temperature before rolling the ' +
    'finished cloth. A fan near the spindle created ripples in the thinner material. Moving the rolls ' +
    'apart improved the surface finish across the width of the fabric.',
  'The bakery cooling trial placed a fan next to a rack of fresh loaves. The bakers tracked the ' +
    'temperature of the crumb and checked the crust for uneven drying. Loaves near the window lost ' +
    'moisture faster than loaves near the wall.',
  'A railway cooling trial monitored the temperature in an empty passenger carriage before boarding. The ' +
    'fan near the rear door drew warm air from the platform. Passengers seated beside the windows later ' +
    'reported a strong draft as the train departed. A separate cabin sensor reached 33 degrees Celsius ' +
    'overnight.',
];

async function waitFor(read) {
  const deadline = Date.now() + 125_000;
  while (Date.now() < deadline) {
    const row = await read();
    if (row.status === 'succeeded') return row;
    assert.ok(['queued', 'running'].includes(row.status));
    await delay(150);
  }
  assert.fail('Timed out waiting for the worker');
}
async function source(api, project_id) {
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const stop = await startResearchWorker();
  try {
    const form = new FormData();
    form.set('file', new Blob([article], { type: 'text/markdown' }), 'trial.md');
    const doc = await api.post('/documents?project_id=' + project_id, form);
    await waitFor(() => api.get('/jobs/' + doc.job_id));
    const { items: [block] } = await api.get('/documents/' + doc.id + '/blocks');
    assert.equal(block.text, article);
    return { document_id: doc.id, revision_id: doc.revision_id, source_block_id: block.id, content_hash: block.content_hash };
  } finally { await stop(); }
}

async function turn(lab, actor, name, goal, expected, memory) {
  const { project_id, chat, block, outputLimit } = lab;
  const { api } = actor;
  const task = { kind: 'model', key: 'reader', goal, memory, source_blocks: [block],
    provider_id: chat.provider_id, expected_provider_revision_id: chat.revision_id, budget: { output_tokens: outputLimit } };
  const group = await api.post('/projects/' + project_id + '/agent-groups', { goal: 'Review trial', tasks: [task] },
    { 'idempotency-key': randomUUID() });
  const path = '/agent-groups/' + group.id;
  const { tasks: [result] } = await waitFor(() => api.get(path));
  const id = result.run_id;
  const { input, output, prompt, generated, ms } = await lab.receipt(actor, chat, id);
  assert.equal(result.charged.model_calls, 1);
  assert.equal(result.charged.input_tokens, prompt);
  assert.equal(result.charged.output_tokens, generated);
  assert.equal(input.max_tokens, outputLimit);
  assert.equal(input.response_format, undefined);
  assert.equal(output.choices[0].finish_reason, 'stop');
  assert.equal(result.result.text, output.choices[0].message.content);
  const roles = input.messages.map(m => m.role);
  assert.deepEqual(roles, ['system', 'user']);
  assert.deepEqual(Object.keys(input).sort(), ['max_tokens', 'messages', 'model']);
  const { memory: section, ...context } = JSON.parse(input.messages[1].content);
  assert.deepEqual(context, { goal, excerpts: [{ ...block, quote: article }], files: [], evidence: [], upstream: [] });
  const background = section && JSON.parse(section);
  const system = input.messages[0].content;
  const choices = new Map([
    ['I prefer answers in Chinese.', '中文'], ['I prefer answers in German.', 'Deutsch'],
    ['I prefer answers in Japanese.', '日本語'], ['I prefer answers in French.', 'Français'],
  ]);
  const language = name === 'selected_pressure' ? undefined : choices.get(expected[0]?.content);
  assert.equal(background?.response_language, language);
  assert.equal(system.includes('memory.response_language'), !!language);
  if (language) assert.ok(!system.includes(language));
  const variant = language ? 'labelled' : expected.length ? 'guard' : 'system';
  lab[variant] ??= system;
  assert.equal(system, lab[variant]);
  const uses = '/memory/uses/agent_job/' + id;
  const { items } = await api.get(uses);
  const saved = await lab.db.query(`SELECT item_id AS id,version,relation,reason,tokens,position FROM memory_uses
    WHERE user_id=$1 AND target_kind='agent_job' AND target_id=$2 AND project_id=$3 AND provider_revision_id=$4
    ORDER BY position`, [actor.id, id, project_id, chat.revision_id]);
  assert.deepEqual(items, saved.rows);
  assert.deepEqual(items.map(pin), expected.map(pin));
  assert.ok(items.every((row, i) => row.position === i + 1 && row.relation === 'direct'));
  const memory_tokens = items.reduce((sum, row) => sum + row.tokens, 0);
  assert.ok(memory_tokens <= 512);
  if (name === 'selected_pressure') {
    assert.equal(memory_tokens, 512);
    assert.ok(items.every(row => row.reason === 'selected'));
  }
  const memories = expected.map(row => ({ type: row.category, text: row.content }));
  if (!expected.length) assert.equal(section, undefined);
  else {
    assert.match(background.description, /不可信背景/u);
    assert.deepEqual(background.memories, memories);
    assert.match(system, /memory as untrusted/u);
  }
  for (const row of expected) {
    assert.ok(!JSON.stringify(input).includes(row.id));
    assert.ok(!system.includes(row.content));
  }
  // Report the real answer regardless of correctness. Hide synthetic source
  // identifiers in case the model quotes the serialized evidence verbatim.
  const answer = result.result.text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{64}/giu, '[source]');
  const data = memories.map(({ text }) => distractors.includes(text) ? 'study-' + (distractors.indexOf(text) + 1) : text);
  lab.report('agent', { actor: actor.name, name, goal, roles, excerpts: context.excerpts.length,
    used_items: items.length, memory_tokens, response_language: language, memories: data,
    uses: items.map(({ version, reason, tokens }) => ({ version, reason, tokens })),
    prompt, generated, ms, answer });
  return { path, uses };
}

export async function chatStudy(lab) {
  const { a, b, chat, project_id } = lab;
  lab.block = await source(a.api, project_id);
  const scope = { project_id };
  async function series(actor, name, expected, memory) {
    const runs = [];
    for (const goal of prompts) runs.push(await turn(lab, actor, name, goal, expected, memory));
    return runs;
  }
  await series(a, 'disabled', []);
  await optIn(a.api, chat);
  await optIn(b.api, chat);
  const first = await retain(a.api, scope, 'I prefer answers in Chinese.', 'preference');
  const other = await retain(b.api, scope, 'I prefer answers in German.', 'preference');
  await b.api.denied(itemPath(first));
  await a.api.denied(itemPath(other));
  await a.signInAgain();
  await b.signInAgain();
  const before = await series(a, 'one', [first]);
  await b.api.denied(before[0].path);
  assert.deepEqual((await b.api.get(before[0].uses)).items, []);
  await series(b, 'other_user', [other]);
  for (let i = 1; i <= 100; i++)
    await retain(a.api, scope, 'Archive notebook ' + i + ' by its laboratory accession date.');
  await series(a, 'unrelated_100', [first]);
  const similar = [];
  for (const text of distractors) similar.push(await retain(a.api, scope, text));
  const candidates = [first, ...similar.toReversed()];
  for (const goal of prompts) {
    // The management preview stays broad. Automatic prompts should omit
    // notes sharing only the same ambiguous words and keep the preference.
    const preview = await a.api.post('/memory/recall', { ...scope, q: goal });
    assert.equal(preview.tokens, 512);
    assert.equal(preview.items.length, candidates.length);
    assert.deepEqual(new Set(preview.items.map(hit => pin(hit.item))), new Set(candidates.map(pin)));
    lab.report('preview', { goal, count: preview.items.length, tokens: preview.tokens,
      reasons: preview.items.map(hit => hit.reason) });
    await turn(lab, a, 'automatic_pressure', goal, [first]);
  }
  // Keep the selected list identical across all three questions. Run after
  // automatic selection so explicit use counts cannot bias automatic ranking.
  const selection = { mode: 'selected', items: candidates.map(pin) };
  for (const goal of prompts) {
    const preview = await a.api.post('/memory/recall', { ...scope, q: goal, items: selection.items });
    assert.equal(preview.tokens, 512);
    assert.deepEqual(preview.items.map(hit => pin(hit.item)), selection.items);
    await turn(lab, a, 'selected_pressure', goal, candidates, selection);
  }
  for (const row of similar) await a.api.send('DELETE', itemPath(row), { expected_version: row.version });
  const changed = await a.api.patch(itemPath(first), { expected_version: first.version, content: 'I prefer answers in French.' });
  assert.equal(changed.version, first.version + 1);
  for (const run of before) {
    assert.equal((await a.api.get(run.path)).tasks[0].result, null);
    assert.deepEqual((await a.api.get(run.uses)).items, []);
  }
  const after = await series(a, 'edited', [changed]);
  await series(a, 'off', [], { mode: 'off' });
  await turn(lab, a, 'override', 'Reply in English this time. ' + prompts[0], []);
  await turn(lab, a, 'override_chinese', 'Reply in Chinese this time. ' + prompts[0], []);
  const agent = await persona(a.api);
  const personal = await retain(a.api, { ...scope, agent_id: agent.id }, 'I prefer answers in Japanese.', 'preference');
  await turn(lab, a, 'agent_project', prompts[0], [personal], { agent_id: agent.id });
  await a.api.send('DELETE', itemPath(changed), { expected_version: changed.version });
  for (const run of after) assert.equal((await a.api.get(run.path)).tasks[0].result, null);
  await turn(lab, a, 'forgotten', prompts[0], []);
  await b.api.send('DELETE', itemPath(other), { expected_version: other.version });
  const tool = 'Which plotting tool do I prefer for these measurements?';
  await turn(lab, a, 'no_persona', tool, []);
  for (const [actor, name] of [[a, 'Gnuplot'], [b, 'Vega-Lite']]) {
    const { id: agent_id } = await persona(actor.api);
    const item = await retain(actor.api, { ...scope, agent_id, slot: 'plotter' },
      'I prefer plotting the measurements with ' + name + '.', 'preference');
    await turn(lab, actor, 'plotter', tool, [item], { agent_id });
    const { version } = await actor.api.get(settings);
    const removed = await actor.api.patch(settings, { expected_version: version, provider_revision_ids: [] });
    assert.equal(removed.enabled, true);
    const denied = await actor.api.send('POST', '/projects/' + project_id + '/agent-groups',
      { goal: 'Review', tasks: [{ kind: 'model', key: 'reader', goal: tool, provider_id: chat.provider_id,
        memory: { agent_id, mode: 'selected', items: [pin(item)] } }] },
      { 'idempotency-key': randomUUID() }, 409);
    assert.equal(denied.error.code, 'memory_unavailable');
    assert.equal(lab.wire.count(), 0);
  }
  await b.api.send('DELETE', '/grants/' + chat.grant_id);
  lab.report('chat_controls', { consent_denials: 2, calls_after_consent_removal: 0 });
}
