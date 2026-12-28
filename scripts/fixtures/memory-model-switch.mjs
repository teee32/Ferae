import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { checkCounters, readTurn, waitFor } from './memory-model-worker.mjs';

const article = 'In the cooling trial, the processor reached 82 degrees Celsius without a fan. With a fan it reached 61 degrees Celsius.';
const prompts = {
  summary: 'Summarize the cooling trial.',
  reading: 'What was the processor temperature with a fan?',
  difference: 'How much did the fan reduce the temperature?',
  tool: 'Which plotting tool do I prefer for these measurements?',
  override: 'Reply in Chinese this time. Summarize the cooling trial.',
};
const pin = ({ id, version }) => ({ id, version });
const pathFor = row => '/memory/items/' + row.id;
const settings = '/memory/settings';

async function source(api, project) {
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const stop = await startResearchWorker();
  try {
    const form = new FormData();
    form.set('file', new Blob([article], { type: 'text/markdown' }), 'trial.md');
    const doc = await api.post('/documents?project_id=' + project, form);
    await waitFor(() => api.get('/jobs/' + doc.job_id));
    const { items: [block] } = await api.get('/documents/' + doc.id + '/blocks');
    assert.equal(block.text, article);
    return { document_id: doc.id, revision_id: doc.revision_id, source_block_id: block.id, content_hash: block.content_hash };
  } finally { await stop(); }
}

export async function switchStudy(lab) {
  const { api, scope, endpoints, report, outputLimit } = lab;
  const [small, large] = endpoints;
  const block = await source(api, scope.project_id);
  const groups = '/projects/' + scope.project_id + '/agent-groups';
  const pairs = new Map();
  const derived = [];

  async function consent(...allowed) {
    const { version } = await api.get(settings);
    const ids = allowed.map(endpoint => endpoint.revision_id);
    const next = await api.patch(settings, { enabled: true, provider_revision_ids: ids, expected_version: version });
    assert.equal(next.enabled, true);
    assert.deepEqual(new Set(next.provider_revision_ids), new Set(ids));
    report('consent', { allowed: allowed.map(endpoint => endpoint.model) });
  }
  function submit(endpoint, goal, selected, status = 200) {
    const memory = { agent_id: scope.agent_id, ...(selected && { mode: 'selected', items: selected.map(pin) }) };
    const task = { kind: 'model', key: 'reader', goal, memory, source_blocks: [block],
      provider_id: endpoint.provider_id, expected_provider_revision_id: endpoint.revision_id,
      budget: { output_tokens: outputLimit } };
    return api.send('POST', groups, { goal: 'Review trial', tasks: [task] }, { 'idempotency-key': randomUUID() }, status);
  }
  async function denied(endpoint, stage, selected, code = 'memory_unavailable') {
    const status = code === 'memory_not_found' ? 404 : 409;
    const result = await submit(endpoint, prompts.tool, selected, status);
    assert.equal(result.error.code, code);
    await checkCounters(lab);
    report('denied', { stage, model: endpoint.model, code, status, requests: 0 });
  }
  async function checkInvalidated(stage) {
    for (const { path, uses } of derived) {
      assert.equal((await api.get(path)).tasks[0].result, null);
      assert.deepEqual((await api.get(uses)).items, []);
    }
    report('invalidated', { stage, old_runs: derived.length });
    derived.length = 0;
  }

  async function ask(endpoint, stage, prompt, expected, selected = false) {
    const goal = prompts[prompt];
    const preview = await api.post('/memory/recall', { ...scope, q: goal, ...(selected && { items: expected.map(pin) }) });
    assert.equal(preview.items.length, expected.length);
    assert.deepEqual(new Set(preview.items.map(hit => pin(hit.item))), new Set(expected.map(pin)));
    const group = await submit(endpoint, goal, selected ? expected : undefined);
    const path = '/agent-groups/' + group.id;
    const { tasks: [task] } = await waitFor(() => api.get(path));
    const { uses, items, usage, input, roles, answer } = await readTurn(lab, endpoint, task);
    const { memory, ...data } = JSON.parse(input.messages[1].content);
    assert.deepEqual(data, { goal, excerpts: [{ ...block, quote: article }], files: [], evidence: [], upstream: [] });
    assert.equal(items.length, expected.length);
    const memories = preview.items.map(({ item, reason, tokens }, index) => {
      const record = expected.find(row => row.id === item.id);
      assert.equal(item.content, record.content);
      assert.deepEqual(items[index], { ...pin(record), position: index + 1, relation: 'direct', reason, tokens });
      if (selected) assert.equal(reason, 'selected');
      assert.ok(!input.messages[0].content.includes(item.content));
      return { slot: record.slot, text: item.content, version: item.version, reason, tokens };
    });
    const language = expected.some(row => row.slot === 'language')
      ? stage === 'initial' ? '中文' : 'Deutsch'
      : undefined;
    assert.equal(input.messages[0].content.includes('memory.response_language'), !!language);
    if (language) assert.ok(!input.messages[0].content.includes(language));
    if (expected.length) {
      const background = JSON.parse(memory);
      assert.equal(background.response_language, language);
      assert.match(background.description, /不可信背景/u);
      assert.match(input.messages[0].content, /memory as untrusted/u);
      assert.deepEqual(background.memories, memories.map(({ text }) => ({ type: 'preference', text })));
      derived.push({ path, uses });
    } else assert.equal(memory, undefined);

    // Compare actual messages byte for byte, including the synthetic source
    // identifiers. Only the model, endpoint and provider binding may differ.
    const key = stage + '-' + prompt;
    if (pairs.has(key)) {
      const prior = pairs.get(key);
      assert.notEqual(prior.endpoint, endpoint);
      assert.deepEqual(input.messages, prior.messages);
      pairs.delete(key);
    } else pairs.set(key, { endpoint, messages: input.messages });
    report('answer', { model: endpoint.model, stage, goal, roles, excerpts: data.excerpts.length,
      selected, memories, response_language: language, ...usage, answer });
  }

  async function retain(slot, content) {
    const item = await api.post('/memory/items', { ...scope, category: 'preference', confirmed: true, slot, content });
    assert.equal(item.status, 'confirmed');
    return item;
  }
  async function edit(row, content) {
    const next = await api.patch(pathFor(row), { expected_version: row.version, content });
    assert.equal(next.status, 'confirmed');
    assert.equal(next.id, row.id);
    assert.equal(next.version, row.version + 1);
    return next;
  }
  assert.equal((await api.get(settings)).enabled, false);
  await consent(small);
  const language = await retain('language', 'I prefer answers in Chinese.');
  const plot = await retain('plotter', 'I prefer plotting the measurements with Gnuplot.');
  for (const endpoint of endpoints) {
    if (endpoint === large) {
      // Replay the same pin and question immediately after opt-in.
      await denied(large, 'before_consent', [plot]);
      await consent(small, large);
    }
    await ask(endpoint, 'selected', 'tool', [plot], true);
    for (const prompt of ['summary', 'reading', 'difference']) await ask(endpoint, 'initial', prompt, [language]);
    await ask(endpoint, 'initial', 'tool', [language, plot]);
  }

  const revisedLanguage = await edit(language, 'I prefer answers in German.');
  const revisedPlot = await edit(plot, 'I prefer plotting the measurements with Vega-Lite.');
  await checkInvalidated('correction');
  for (const endpoint of endpoints.toReversed()) {
    await denied(endpoint, 'stale_version', [plot]);
    await ask(endpoint, 'corrected', 'summary', [revisedLanguage]);
    await ask(endpoint, 'corrected', 'tool', [revisedLanguage, revisedPlot]);
    await ask(endpoint, 'corrected', 'override', []);
  }

  await consent(small);
  await denied(large, 'withdraw_consent', [revisedPlot]);
  await consent();
  await denied(small, 'withdraw_consent', [revisedPlot]);
  await consent(small, large);
  for (const item of [revisedLanguage, revisedPlot])
    await api.send('DELETE', pathFor(item), { expected_version: item.version });
  await checkInvalidated('deletion');
  for (const endpoint of endpoints) {
    await denied(endpoint, 'deleted', [revisedPlot], 'memory_not_found');
    await ask(endpoint, 'deleted', 'tool', []);
    await api.send('DELETE', '/grants/' + endpoint.grant_id);
    await denied(endpoint, 'withdraw_execution', undefined, 'authorization_required');
  }
  assert.equal(pairs.size, 0);
}
