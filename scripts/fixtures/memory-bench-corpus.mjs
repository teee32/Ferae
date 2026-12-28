import assert from 'node:assert/strict';
import { digest, prepareSearchText } from '../../server/research/text.ts';
import { memoryLab } from '../../tests/memory/memory-fixture.mjs';
import { until } from '../../tests/agents/platform-client.ts';

// research-model-fixture maps cooling / 冷却 to e1 and everything else
// to e0. This is a deterministic protocol probe, not a trained model.
export const dimensions = 384;

export async function evidence(lab, project, workload, worker = new URL('../../server/research/worker.ts', import.meta.url)) {
  const { startResearchWorker } = await import(worker);
  const stop = await startResearchWorker();
  try {
    const body = new FormData();
    body.set('project_id', project);
    let text = 'Cooling improves the reference circuit.';
    if (workload === 'sources')
      text = 'Please remember pulsechart ' + Array.from({ length: 128 }, (_, i) => i).join(' ');
    if (workload === 'prompts') text += ' Thermal benchmark series 64 tested the reference circuit.';
    body.set('file', new Blob([text], { type: 'text/markdown' }), 'reference.md');
    const response = await fetch(lab.api + 'documents', { method: 'POST', headers: lab.owner, body });
    assert.equal(response.status, 201);
    const doc = await response.json();
    const job = await until(() => lab.b('GET', 'jobs/' + doc.job_id),
      j => ['succeeded', 'failed'].includes(j.status), 60_000);
    assert.equal(job.status, 'succeeded');
    const { items: [block] } = await lab.a('GET', 'documents/' + doc.id + '/blocks');
    return { doc: doc.id, block };
  } finally { await stop(); }
}

export async function corpus(cleanup, profile, workload) {
  const lab = await memoryLab({ after: fn => cleanup.defer(fn) });
  lab.model.state.dimensions = dimensions;
  const chat = await lab.provider(lab.b, 'chat', 'workspace');
  const embedding = await lab.provider(lab.b, 'embedding', 'workspace');
  const projects = [await lab.project(lab.b), await lab.project(lab.b)];
  const actors = [], cases = [];
  const solo = profile === 'solo';
  let space;
  for (let n = 0; n < (solo ? 1 : 8); n++) {
    const request = n ? (await lab.another()).request : lab.a;
    const { user } = await request('GET', 'auth/me');
    for (const id of projects)
      await lab.b('POST', 'projects/' + id + '/members', { user_id: user.id, role: 'editor' });
    const settings = await lab.enable(request, {
      across_projects: true, provider_revision_ids: [chat.id, embedding.id],
    });
    const actor = { user, request, settings, n };
    actors.push(actor);
    async function anchor(content, fields) {
      const entry = await lab.item(request, content, fields);
      assert.equal(entry.status, 'confirmed');
      const indexed = await request('POST', 'memory/items/' + entry.id + '/index',
        { provider_revision_id: embedding.id, expected_version: entry.version });
      assert.equal(indexed.dimensions, dimensions);
      space ??= indexed.space_id;
      assert.equal(indexed.space_id, space);
      return entry;
    }
    actor.language = await anchor('研究员 ' + n + ' 偏好中文回答', { slot: 'language' });
    actor.success = await anchor('研究员 ' + n + ' 采用独立标定曲线复核流量计', { category: 'method' });
    actor.failure = await anchor('研究员 ' + n + ' 曾因温度漂移导致仪表读数失效', { category: 'lesson' });
    const agents = [await lab.agent(request, 'Analysis'), await lab.agent(request, 'Review')];
    for (let k = 0; k < (solo ? 1 : 4); k++) {
      const scope = solo ? {} : { project_id: projects[k >> 1], agent_id: agents[k % 2].id };
      const target = await anchor('Cooling manifold alignment for researcher ' + n + ' circuit ' + k,
        { category: 'method', ...scope });
      cases.push({ actor, scope, target, k });
    }
  }
  // Adjacent requests belong to distinct accounts at concurrency eight.
  cases.sort((a, b) => a.k - b.k);
  const source = await evidence(lab, projects[0], workload);
  return { ...lab, actors, cases, projects, source, chat, embedding, space };
}

// Populate only the distractors in bulk. Use the production tokenizer, digest,
// tsvector, version table and the same input→vector rule as the HTTP anchors.
export async function populate(lab, size, disk) {
  const { db, workspace, cases, space, embedding } = lab;
  const noise = JSON.stringify(Array.from({ length: dimensions }, (_, k) => Number(k === 0)));
  const { rows: [{ count }] } = await db.query('SELECT count(*)::int FROM memory_items');
  assert.ok(count <= size);
  // The earlier benchmark wrote a cursor into each item. Newer builds keep
  // just the pending changes. Prepare the same already-organized noise.
  const { rows: [schema] } = await db.query("SELECT to_regclass('memory_changes') IS NOT NULL AS queue");
  lab.changeQueue = schema.queue;
  const start = performance.now();
  for (let i = count; i < size; i += 1000) {
    const batch = [];
    for (let j = i; j < Math.min(size, i + 1000); j++) {
      const { actor, scope } = cases[j % cases.length];
      const content = 'Thermal benchmark series ' + j + ' archival stress measurement';
      const { normalized, terms } = prepareSearchText(content);
      batch.push({ owner: actor.user.id, ...scope, content, normalized, terms, hash: digest(normalized) });
    }
    const items = await db.query(`WITH items AS (
      INSERT INTO memory_items(user_id,workspace_id,project_id,agent_id,category,origin,status,policy,
        content,content_hash,normalized_text,search_vector,source,importance,confidence${schema.queue ? '' : ',organized_version'})
      SELECT owner,$1,project_id,agent_id,'observation','manual','confirmed','auto',
        content,hash,normalized,to_tsvector('simple',terms),'{"kind":"manual"}',3,100${schema.queue ? '' : ',1'}
      FROM jsonb_to_recordset($2) AS b(owner uuid,project_id uuid,agent_id uuid,content text,
        hash text,normalized text,terms text)
      RETURNING id,version,content,category,policy,status,importance,updated_at
    )
    INSERT INTO memory_versions(item_id,version,content,category,policy,status,importance,created_at)
      SELECT id,version,content,category,policy,status,importance,updated_at FROM items
      RETURNING item_id`, [workspace, JSON.stringify(batch)]);
    assert.equal(items.rowCount, batch.length);
    if (schema.queue) {
      const done = await db.query('DELETE FROM memory_changes WHERE item_id=ANY($1)', [items.rows.map(r => r.item_id)]);
      assert.equal(done.rowCount, batch.length);
    }
    // A bulk fixture can grow much faster than autoanalyze runs. Refresh
    // after the first 1k on both builds so foreign-key checks do not keep
    // using an empty table estimate for the remaining 99k rows.
    if (i === count && batch.length === 1000) await db.query('ANALYZE memory_items');
    // Let the production trigger bind the projection to a committed item.
    const result = await db.query(`INSERT INTO memory_embeddings(item_id,version,space_id,provider_revision_id,embedding)
      SELECT id,1,$2,$3,$4::vector FROM unnest($1::uuid[]) AS source(id)`,
    [items.rows.map(r => r.item_id), space, embedding.id, noise]);
    assert.equal(result.rowCount, batch.length);
    if ((i - count) % 10_000 === 0) disk();
  }
  const elapsed_ms = performance.now() - start;
  if (schema.queue) await db.query('VACUUM (ANALYZE) memory_changes');
  for (const table of ['memory_items', 'memory_versions', 'memory_embeddings']) {
    await db.query('VACUUM (ANALYZE) ' + table);
    assert.equal((await db.query('SELECT count(*)::int FROM ' + table)).rows[0].count, size);
  }
  return { added: size - count, elapsed_ms };
}
