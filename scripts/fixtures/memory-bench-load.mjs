import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { setTimeout as delay } from 'node:timers/promises';
import { measure, report, round, spaceUsed } from './memory-bench-metrics.mjs';

async function organize(actor) {
  const job = await actor.request('POST', 'memory/jobs', { kind: 'organize' }, 202,
    { 'idempotency-key': randomUUID() });
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    const result = await actor.request('GET', 'memory/jobs/' + job.id);
    if (['queued', 'running'].includes(result.status)) { await delay(40); continue; }
    assert.equal(result.status, 'succeeded');
    assert.ok(result.attempts >= 1 && result.attempts <= 3);
    assert.ok(result.progress.processed >= 0 && result.progress.processed <= 32);
    return result;
  }
  throw new Error('Timed out waiting for memory worker');
}

export async function workerLoad(lab, probeLocks, pendingLimit) {
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  if (probeLocks) {
    const { rows: [relation] } = await lab.db.query("SELECT 'memory_links'::regclass::oid AS oid");
    lab.linkTable = relation.oid;
  }
  // Mark a bounded subset of preloaded records as pending maintenance. Both
  // windows see the same corpus and queries. Drivers never claim jobs directly.
  const pending = new Map();
  const remaining = async actor => (await lab.db.query(lab.changeQueue
    ? 'SELECT count(*)::int FROM memory_changes WHERE user_id=$1'
    : 'SELECT count(*)::int FROM memory_items WHERE user_id=$1 AND organized_version<>version',
  [actor.user.id])).rows[0].count;
  for (const actor of lab.actors) {
    const extra = pendingLimit ? pendingLimit - await remaining(actor) : 2048 / lab.actors.length;
    assert.ok(extra >= 0);
    // Both variants perform one actual indexed UPDATE per extra item. This
    // leaves the two GIN lists equally close to the normal cleanup threshold.
    await lab.db.query(lab.changeQueue ? `UPDATE memory_items SET updated_at=updated_at+interval '1 microsecond'
      WHERE id IN (SELECT m.id FROM memory_items m WHERE m.user_id=$1
        AND NOT EXISTS (SELECT FROM memory_changes c WHERE c.item_id=m.id)
        ORDER BY m.updated_at,m.id LIMIT $2)` : `UPDATE memory_items SET organized_version=0 WHERE id IN (
      SELECT id FROM memory_items WHERE user_id=$1 AND organized_version=version
        ORDER BY updated_at,id LIMIT $2)`, [actor.user.id, extra]);
    const count = await remaining(actor);
    if (pendingLimit) assert.equal(count, pendingLimit);
    pending.set(actor, count);
  }
  const foreground = async i => {
    const { scope, actor, target } = lab.cases[i % lab.cases.length];
    const { items, tokens } = await actor.request('POST', 'memory/recall', { ...scope, q: 'cooling' });
    assert.deepEqual(items.map(x => x.item.id).sort(), [actor.language.id, target.id].sort());
    return tokens;
  };
  const n = 512;
  const idle = await measure(lab, 'foreground/idle', 8, n, foreground);
  const boundary = async () => (await lab.db.query(`SELECT pg_current_wal_insert_lsn() AS lsn,
    sum(xmin::text::bigint)::text AS item_writes FROM memory_items`)).rows[0];
  const before = await boundary();
  const stop = await startResearchWorker();
  let running = true, control, problem;
  const jobs = [];
  async function pump() {
    while (running && pending.size) {
      const [actor, count] = pending.entries().next().value;
      const start = performance.now();
      const { progress, attempts } = await organize(actor);
      const elapsed_ms = round(performance.now() - start);
      assert.ok(progress.processed <= count);
      jobs.push({ ...progress, attempts, elapsed_ms, inside: running,
        start_ms: lab.trace ? round(start - lab.trace.origin) : undefined });
      pending.delete(actor);
      if (count > progress.processed) pending.set(actor, count - progress.processed);
    }
  }
  try {
    const busy = await measure(lab, 'foreground/organize', 8, n, async i => {
      if (i === 0) control = pump().catch(error => { problem = error; });
      return foreground(i);
    }, false);
    running = false;
    await control;
    if (problem) throw problem;
    assert.equal(idle.chat + idle.embeddings + busy.chat + busy.embeddings, 0);
    for (const actor of lab.actors) {
      assert.equal(await remaining(actor), pending.get(actor) ?? 0);
    }
    const inside = jobs.filter(job => job.inside);
    const after = await boundary();
    const { rows: [{ bytes }] } = await lab.db.query('SELECT pg_wal_lsn_diff($1,$2)::float8 AS bytes', [after.lsn,before.lsn]);
    const bodies_unchanged = after.item_writes === before.item_writes;
    assert.equal(bodies_unchanged, lab.changeQueue);
    report('maintenance', { size: lab.size, bodies_unchanged, wal_bytes: bytes, pending_per_member: pendingLimit, jobs,
      ...lab.lockErrors(), completed_inside: inside.length,
      processed_inside: inside.reduce((n, j) => n + j.processed, 0) });
    assert.ok(inside.some(job => job.processed > 0), 'No work completed in timed foreground interval');
  } finally {
    running = false;
    await control;
    await stop();
  }
}

export async function answer(lab, example, question) {
  const { actor, scope } = example;
  const result = await actor.request('POST', 'conversations', {
    question, project_id: lab.projects[0], provider_id: lab.chat.provider_id, retrieval_mode: 'fulltext',
    document_ids: [lab.source.doc], memory: scope.agent_id ? { agent_id: scope.agent_id } : undefined,
  });
  assert.deepEqual(result.citations.map(c => c.source_block_id), [lab.source.block.id]);
  return result.id;
}

// Observe only the synthetic chat body headed to this fixture's loopback
// origin. No headers, identifiers or body contents are written to the report.
// Inspect after timing so parsing the second copy does not affect latency.
export async function chatMeasure(lab, name, concurrency, count, example, expected, question = 'cooling') {
  const event = channel('undici:request:bodyChunkSent');
  const requests = new WeakMap(), bodies = [], ids = [];
  function collect({ request, chunk }) {
    if (request.origin !== lab.model.origin || request.path !== '/v1/chat/completions') return;
    if (!requests.has(request)) {
      const chunks = [];
      bodies.push(chunks);
      requests.set(request, chunks);
    }
    requests.get(request).push(chunk);
  }
  event.subscribe(collect);
  try {
    const result = await measure(lab, name, concurrency, count, async () => {
      ids.push(await answer(lab, example, question));
    });
    assert.equal(result.chat, count);
    assert.equal(result.embeddings, 0);
  } finally { event.unsubscribe(collect); }
  assert.equal(new Set(ids).size, count + concurrency);
  assert.equal(bodies.length, ids.length);
  const dynamic = typeof expected === 'function';
  if (dynamic) assert.equal(concurrency, 1);
  for (const [i, chunks] of bodies.entries()) {
    const items = dynamic ? await expected(ids[i]) : expected;
    const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.deepEqual(messages.map(m => m.role), items.length ? ['system', 'user', 'user'] : ['system', 'user']);
    assert.ok(messages.at(-1).content.includes(lab.source.block.id));
    if (!items.length) continue;
    const { memories } = JSON.parse(messages[1].content);
    assert.deepEqual(memories.map(m => m.text).sort(), items.map(item => item.content).sort());
  }
  report('model_input', { size: lab.size, name, concurrency, checked: bodies.length, memories: dynamic ? undefined : expected.length });
  return ids;
}

export async function sources(lab, samples) {
  const example = lab.cases[0];
  const { actor, scope } = example;
  const { request } = actor;
  actor.settings = await lab.enable(request, { auto_capture: true }, actor.settings.version);
  const records = [];
  // Capture and confirm actual turns. No fabricated references or orphaned
  // documents. Measure a common word with 0, 32 and 128 live dependencies.
  for (let i = 0; i < 128; i++) {
    const id = await answer(lab, example, 'Please remember pulsechart ' + i);
    const uses = await request('GET', 'memory/uses/conversation/' + id);
    const capture = uses.items.filter(row => row.relation === 'capture');
    assert.equal(capture.length, 1);
    records.push(capture[0]);
  }
  const allowed = new Set([actor.language.id]);
  const body = { ...scope, project_id: lab.projects[0], q: 'pulsechart' };
  for (const n of [0, 32, 128]) {
    for (const record of records.slice(allowed.size - 1, n)) {
      const confirmed = await request('POST', 'memory/items/' + record.id + '/review',
        { action: 'confirm', expected_version: record.version });
      assert.equal(confirmed.status, 'confirmed');
      allowed.add(record.id);
    }
    assert.equal(allowed.size, n + 1);
    const result = await measure(lab, 'sources/' + n, 1, samples, async () => {
      const { items, tokens } = await request('POST', 'memory/recall', body);
      assert.ok(items.every(row => allowed.has(row.item.id)));
      assert.equal(items.some(row => row.item.source.kind === 'conversation'), n > 0);
      return tokens;
    });
    assert.equal(result.chat + result.embeddings, 0);
  }
  await lab.b('DELETE', 'projects/' + lab.projects[0] + '/documents/' + lab.source.doc);
  const after = await request('POST', 'memory/recall', body);
  assert.deepEqual(after.items.map(row => row.item.id), [actor.language.id]);
  report('source_removed', { confirmed: records.length, visible_after_removal: 0 });
}

export async function soak(lab, minutes) {
  const start = performance.now();
  const { state } = lab.model;
  const { chatCalls, embeddingCalls } = state;
  const initial = lab.size;
  for (let minute = 1; minute <= minutes; minute++) {
    const work = [];
    const result = await measure(lab, 'soak/' + minute, 1, 60, async i => {
      const j = (minute - 1) * 60 + i;
      const example = lab.cases[j % lab.actors.length]; // project with the real source
      const { actor, scope } = example;
      const { request } = actor;
      const q = 'series' + String(j).padStart(6, '0');
      const begin = performance.now();
      const item = await lab.item(request, q + ' provisional', { category: 'method', ...scope });
      const path = 'memory/items/' + item.id;
      const edit = await request('PATCH', path, { expected_version: item.version, content: q + ' revised' });
      const recalled = async () => (await request('POST', 'memory/recall', { ...scope, q })).items
        .filter(r => r.item.id === item.id).map(r => r.item.version);
      assert.deepEqual(await recalled(), [edit.version]);
      await answer(lab, example, 'cooling');
      if (j % 4 !== 0) {
        await request('DELETE', path, { expected_version: edit.version });
        assert.deepEqual(await recalled(), []);
      }
      work.push(round(performance.now() - begin));
      // One closed-loop foreground round per second. No overlap or catch-up
      // bursts if a round takes longer than the target interval.
      const remaining = 1000 - (performance.now() - begin);
      if (remaining > 0) await delay(remaining);
    }, false);
    assert.equal(result.chat, 60);
    assert.equal(result.embeddings, 0);
    const { rows: [counts] } = await lab.db.query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS forgotten,
      (SELECT count(*)::int FROM memory_versions) AS versions,
      (SELECT count(*)::int FROM memory_uses) AS pins FROM memory_items`);
    assert.deepEqual(counts, { total: initial + 60 * minute, forgotten: 45 * minute,
      versions: initial + 30 * minute, pins: 120 * minute });
    report('soak', { minute, elapsed_ms: round(performance.now() - start), ...counts, active_ms: work });
    await spaceUsed(lab, 'minute/' + minute);
  }
  assert.equal(state.chatCalls - chatCalls, 60 * minutes);
  assert.equal(state.embeddingCalls, embeddingCalls);
}
