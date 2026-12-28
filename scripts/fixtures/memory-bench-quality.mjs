import assert from 'node:assert/strict';
import { report } from './memory-bench-metrics.mjs';
import { chatMeasure } from './memory-bench-load.mjs';

const key = item => item.id + '/' + item.version;
const pin = ({ id, version }) => ({ id, version });
const selected = item => ({ mode: 'selected', items: [pin(item)] });
function audience(lab, { scope }) {
  return { query: 'cooling', projectId: scope.project_id, providerRevisionId: lab.chat.id,
    selection: { agent_id: scope.agent_id }, budget: 512 };
}

export async function quality(lab) {
  const { prepareMemory, verifyMemory } = await import('../../server/memory/bridge.ts');
  const { estimateTokens } = await import('../../server/research/threads-context.ts');
  const example = lab.cases[0];
  const { actor, scope, target } = example;
  const { user, language, success, failure, request } = actor;
  const input = audience(lab, example);
  const tasks = [
    ['cooling', [target, language]],
    ['请用英文分析 cooling', [target]],
    ['流量计', [language, success]],
    ['温度漂移', [language, failure]],
    ['xylophone', [language]],
    ['Please reply in English about xylophones', []],
    ['冷却', [language]],
  ];
  let exact = 0, found = 0;
  for (const [q, expected] of tasks) {
    const response = await request('POST', 'memory/recall', { ...scope, q });
    assert.deepEqual(response.items.map(x => key(x.item)).sort(), expected.map(key).sort());
    found += response.items.length;
    exact++;
  }
  const budgets = [];
  for (const budget of [0, 64, 96, 128, 512, 2048]) {
    const context = await prepareMemory(user, { ...input, budget });
    const pins = context.state?.pins ?? [];
    const tokens = context.text ? estimateTokens([{ content: context.text }]) : 0;
    assert.equal(pins.reduce((n, p) => n + p.tokens, 0), tokens);
    assert.ok(tokens <= Math.min(actor.settings.token_budget, budget));
    const contents = context.text ? JSON.parse(context.text).memories.map(row => row.text) : [];
    assert.equal(contents.length, pins.length);
    for (const p of pins) {
      const expected = [language, target].find(item => key(item) === key(p));
      assert.equal(contents[p.position - 1], expected.content);
    }
    if (budget >= 128) assert.equal(pins.length, 2);
    await verifyMemory(user, context);
    budgets.push({ budget, tokens, kept: pins.length });
  }
  await assert.rejects(prepareMemory(user, { ...input, budget: 64,
    selection: { ...input.selection, ...selected(target) } }), { code: 'memory_budget' });
  assert.deepEqual(await prepareMemory(user, { ...input, selection: { mode: 'off' } }), {});
  // A deliberately negative control for a two-class embedding fixture. Other
  // unrelated queries hit the same e0 as the distractors. Report collisions.
  const negative = await request('POST', 'memory/recall', { ...scope, q: 'xylophone', mode: 'semantic',
    provider_revision_id: lab.embedding.id });
  const known = new Set([language, success, failure].map(key));
  for (const { item } of negative.items) {
    if (known.has(key(item))) continue;
    assert.ok(item.content.startsWith('Thermal benchmark'));
    assert.equal(item.project_id, scope.project_id ?? null);
    assert.equal(item.agent_id, scope.agent_id ?? null);
  }
  report('quality', { size: lab.size, exact, found, budgets, semantic_negative_hits: negative.items.length,
    semantic_unrelated: negative.items.filter(row => row.item.id !== language.id).length });
}

export async function invalidate(lab) {
  const { prepareMemory, verifyMemory } = await import('../../server/memory/bridge.ts');
  const example = lab.cases[0];
  const { actor, scope, target } = example;
  const { user, language, request } = actor;
  const input = { ...audience(lab, example), projectId: lab.projects[0] };
  const replay = async () => prepareMemory(user, input);
  const original = await replay();
  assert.deepEqual((await replay()).text, original.text);
  const patched = await request('PATCH', 'memory/items/' + language.id,
    { expected_version: language.version, content: '我偏好日语回答' });
  await assert.rejects(verifyMemory(user, original), { code: 'memory_unavailable' });
  const fresh = await replay();
  assert.ok(fresh.text.includes(patched.content) && !fresh.text.includes(language.content));
  await request('DELETE', 'memory/items/' + patched.id, { expected_version: patched.version });
  await assert.rejects(verifyMemory(user, fresh), { code: 'memory_not_found' });
  const clean = await replay();
  assert.deepEqual(clean.state.pins.map(key), [key(target)]);
  for (const table of ['memory_versions', 'memory_embeddings', 'memory_frequency'])
    assert.equal((await lab.db.query('SELECT FROM ' + table + ' WHERE item_id=$1', [patched.id])).rowCount, 0);
  const membership = 'projects/' + lab.projects[0] + '/members';
  await lab.b('DELETE', membership + '/' + user.id);
  await assert.rejects(verifyMemory(user, clean), { code: 'PROJECT_NOT_FOUND' });
  const denied = await request('POST', 'memory/recall', { ...scope, project_id: lab.projects[0], q: 'cooling' }, 404);
  assert.equal(denied.error.code, 'PROJECT_NOT_FOUND');
  await lab.b('POST', membership, { user_id: user.id, role: 'editor' });
  assert.deepEqual((await replay()).state.pins.map(key), [key(target)]);
  const body = { ...scope, q: '冷却', mode: 'semantic', provider_revision_id: lab.embedding.id };
  const before = lab.model.state.embeddingCalls;
  for (let i = 0; i < 2; i++) {
    const hits = (await request('POST', 'memory/recall', body)).items;
    assert.deepEqual(hits.map(x => key(x.item)), [key(target)]);
  }
  const calls = lab.model.state.embeddingCalls;
  assert.equal(calls - before, 2);
  await lab.b('DELETE', 'grants/' + lab.embedding.grant_id);
  assert.equal((await request('POST', 'memory/recall', body, 409)).error.code, 'authorization_required');
  assert.equal(lab.model.state.embeddingCalls, calls);
  report('invalidation', { size: lab.size, repeated: true, edited: true, forgotten: true,
    project_removed: true, project_restored: true, embedding_grant_revoked: true,
    repeated_query_calls: calls - before, revoked_query_calls: lab.model.state.embeddingCalls - calls });
}

// Unlike the selective 'cooling' control, these queries have many near
// matches. A different series number is wrong even when every word matches.
export async function ranking(lab) {
  for (const present of [true, false]) {
    let top = 0, found = 0, unrelated = 0, language = 0;
    for (let i = 68; i < 100; i++) {
      const { actor, scope } = lab.cases[i % lab.cases.length];
      const serial = present ? i : 100_000 + i;
      const { items } = await actor.request('POST', 'memory/recall',
        { ...scope, q: 'Thermal benchmark series ' + serial });
      for (const [pos, { item }] of items.entries()) {
        if (item.id === actor.language.id) { language++; continue; }
        const actual = Number(item.content.match(/^Thermal benchmark series (\d+) /u)?.[1]);
        assert.ok(Number.isInteger(actual));
        assert.equal(actual % lab.cases.length, i % lab.cases.length);
        assert.equal(item.project_id, scope.project_id ?? null);
        assert.equal(item.agent_id, scope.agent_id ?? null);
        if (actual === serial) { found++; top += Number(pos === 0); }
        else unrelated++;
      }
    }
    report('ranking', { size: lab.size, present, queries: 32, top, found, unrelated, language });
  }
}

// The preview and the automatically inserted background serve different
// purposes. Check the transmitted messages and durable pins independently.
export async function prompts(lab, samples) {
  const example = lab.cases[0];
  const { actor: { request, user, language }, target } = example;
  for (const specific of [false, true]) {
    const q = specific ? 'Thermal benchmark series 64' : 'thermal';
    const preview = await request('POST', 'memory/recall', { q });
    assert.ok(preview.items.some(hit => hit.item.content.startsWith('Thermal benchmark series ')));
    // Heavily tied candidates may change on repeated requests. Match the
    // exact versions pinned to each answer, not a separate preliminary run.
    const calls = [];
    async function stored(id) {
      const { rows } = await lab.db.query(`SELECT u.item_id AS id,v.content,u.tokens FROM memory_uses u
        JOIN memory_versions v ON v.item_id=u.item_id AND v.version=u.version
        WHERE u.user_id=$1 AND u.target_kind='conversation' AND u.target_id=$2`, [user.id, id]);
      const notes = rows.filter(row => row.id !== language.id);
      const preference = rows.some(row => row.id === language.id);
      assert.ok(notes.every(row => row.content.startsWith('Thermal benchmark series ')));
      if (specific) {
        assert.deepEqual(notes.map(r => r.content), [q + ' archival stress measurement']);
        assert.ok(preference);
      }
      calls.push({ preference, notes: notes.length, tokens: rows.reduce((n, r) => n + r.tokens, 0) });
      return rows;
    }
    const ids = await chatMeasure(lab, 'automatic/' + (specific ? 'specific' : 'broad'), 1,
      samples, example, stored, q);
    report('automatic', { size: lab.size, specific, preview: preview.items.length, checked: ids.length, calls });
  }
  // A literal match also has an exact vector. Record the attributed reason
  // so that the historical semantic/hybrid discrepancy remains reproducible.
  for (const mode of ['fulltext', 'semantic', 'hybrid']) {
    const before = lab.model.state.embeddingCalls;
    const response = await request('POST', 'memory/recall', { q: 'cooling', mode,
      provider_revision_id: mode === 'fulltext' ? undefined : lab.embedding.id });
    const expected = mode === 'semantic' ? [target] : [target, language];
    assert.deepEqual(response.items.map(hit => key(hit.item)).sort(), expected.map(key).sort());
    const reason = response.items.find(hit => hit.item.id === target.id).reason;
    const embeddings = lab.model.state.embeddingCalls - before;
    assert.equal(embeddings, mode === 'fulltext' ? 0 : 1);
    report('attribution', { mode, reason, embeddings });
  }
}
