import assert from 'node:assert/strict';

async function probe(db, word, ids, inspect = false) {
  for (const [name, condition] of [
    ['memory_fts', "search_vector @@ plainto_tsquery('simple',$1)"],
    ['memory_substring', "normalized_text LIKE '%' || $1 || '%'"],
  ]) {
    const query = 'SELECT id FROM memory_items WHERE deleted_at IS NULL AND ' + condition;
    if (inspect) {
      const result = await db.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + query, [word]);
      assert.ok(JSON.stringify(result.rows).includes(name), 'Did not use ' + name);
    }
    assert.deepEqual((await db.query(query, [word])).rows.map(row => row.id), ids);
  }
}

// Give the planner enough rows to use GIN without changing cost settings.
// Rebuild in the disposable restored copy only. Roll back all generated rows.
async function rebuild(db, id) {
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    await conn.query(`INSERT INTO memory_items
      (user_id,workspace_id,category,origin,status,policy,content,content_hash,normalized_text,search_vector,source,importance,confidence)
      SELECT user_id,workspace_id,'method','manual','pending','local','sample'||n,n::text,'sample'||n,
        to_tsvector('simple','sample'||n),'{"kind":"manual"}',1,100
      FROM memory_items CROSS JOIN generate_series(1,5000) n WHERE id=$1`, [id]);
    await conn.query('REINDEX INDEX memory_fts');
    await conn.query('REINDEX INDEX memory_substring');
    await conn.query('ANALYZE memory_items');
    await probe(conn, 'millimeters', [id], true);
    await probe(conn, 'centimeters', [], true);
    await probe(conn, 'nanometers', [], true);
  } finally {
    try { await conn.query('ROLLBACK'); }
    finally { conn.release(); }
  }
}

export async function verifyMemory(db, api, state, phase, fixture) {
  const items = '/memory/items';
  const search = async q => (await api.post('/memory/search', { q })).items.map(item => item.id);
  const destinations = [state.revision, state.embedding];
  if (phase === 'upgrade') {
    await api.patch('/memory/settings', { expected_version: 0, enabled: true, auto_capture: true,
      background: true, learn_from_tasks: true, provider_revision_ids: destinations });
    // Consent alone must not import existing private conversations or procedures.
    assert.deepEqual((await api.post('/memory/search', {})).items, []);
    assert.deepEqual((await db.query(`SELECT (SELECT count(*)::int FROM memory_jobs) AS jobs,
      (SELECT count(*)::int FROM memory_activity) AS activity,
      (SELECT count(*)::int FROM memory_items) AS items`)).rows, [{ jobs: 0, activity: 0, items: 0 }]);
    console.log('Opt-in to capture, background and task learning: zero historical items, events or jobs');
    // Freeze maintenance for an exact snapshot comparison across processes.
    // Public opt-in above ran with the real consumer and no historical import.
    const optedIn = await api.get('/memory/settings');
    assert.equal(optedIn.background, true);
    await api.patch('/memory/settings', { expected_version: optedIn.version, background: false });
    const first = { category: 'preference', slot: 'units', content: 'Use centimeters', confirmed: true };
    const item = await api.post(items, first);
    assert.equal(item.status, 'confirmed');
    await probe(db, 'centimeters', [item.id]);
    assert.equal((await api.send('POST', items, first, {}, 409)).error.code, 'memory_duplicate');
    state.item = await api.patch(items + '/' + item.id, { expected_version: item.version, content: 'Use millimeters' });
    assert.equal(state.item.version, 2);
    const stale = await api.send('PATCH', items + '/' + item.id, { expected_version: 1, content: 'Stale value' }, {}, 409);
    assert.equal(stale.error.code, 'memory_conflict');
    fixture.permit('embedding');
    state.vector = await api.post(items + '/' + item.id + '/index', {
      expected_version: state.item.version, provider_revision_id: state.embedding,
    });
    fixture.permit(false);
    state.item = await api.get(items + '/' + item.id);
    assert.equal(state.item.indexed, true);
    assert.equal(state.vector.dimensions, 3);
    const retired = await api.post(items, { category: 'method', content: 'Use nanometers', confirmed: true });
    await probe(db, 'nanometers', [retired.id]);
    await api.send('DELETE', items + '/' + retired.id, { expected_version: retired.version });
    state.retired = retired.id;
    const { document_id, revision_id, source_block_id } = state.answer.citations[0];
    state.linked = await api.post(items, { project_id: state.project_id, category: 'observation',
      content: 'Cooling evidence', source: { kind: 'block', document_id, revision_id, source_block_id } });
    assert.equal(state.linked.status, 'pending');
    state.agent = await api.post('/memory/agents', { name: 'Reviewer', role: 'reader' });
    state.privateNote = await api.post(items, { agent_id: state.agent.id, project_id: state.project_id,
      category: 'method', content: 'Compare calibrated samples', confirmed: true });
    const lesson = await api.post(items, { category: 'lesson', project_id: state.project_id,
      content: 'Report only validated readings', confirmed: true });
    state.shared = await api.post(items + '/' + lesson.id + '/share', { expected_version: lesson.version, action: 'share' });
  }
  const settings = await api.get('/memory/settings');
  assert.equal(settings.background, false);
  for (const key of ['enabled', 'auto_capture', 'learn_from_tasks']) assert.equal(settings[key], true, key);
  assert.deepEqual(settings.provider_revision_ids, destinations);
  const vectors = await db.query(`SELECT item_id, version, space_id, provider_revision_id, embedding::text AS content
    FROM memory_embeddings`);
  assert.deepEqual(vectors.rows, [{ item_id: state.item.id, version: 2, space_id: state.vector.space_id,
    provider_revision_id: state.embedding, content: '[0.125,0.25,0.5]' }]);
  assert.deepEqual(await api.get(items + '/' + state.item.id), state.item);
  assert.deepEqual(await api.get(items + '/' + state.linked.id), state.linked);
  assert.deepEqual((await api.get('/memory/agents')).items, [state.agent]);
  assert.deepEqual(await api.get(items + '/' + state.privateNote.id), state.privateNote);
  assert.deepEqual(await api.get(items + '/' + state.shared.id), state.shared);
  const versions = await api.get(items + '/' + state.item.id + '/versions');
  assert.deepEqual(versions.items.map(row => row.content), ['Use millimeters', 'Use centimeters']);
  await api.denied(items + '/' + state.retired);
  assert.deepEqual(await search('millimeters'), [state.item.id]);
  assert.deepEqual(await search('centimeters'), []);
  assert.deepEqual(await search('nanometers'), []);
  const recall = await api.post('/memory/recall', { q: 'millimeters', mode: 'fulltext' });
  assert.deepEqual(recall.items.map(hit => hit.item.id), [state.item.id]);
  assert.equal((await db.query(`SELECT 1 FROM memory_items WHERE id=$1 AND status='forgotten'
    AND deleted_at IS NOT NULL AND content='' AND search_vector=''::tsvector`, [state.retired])).rowCount, 1);
  assert.equal((await db.query('SELECT 1 FROM memory_versions WHERE item_id=$1', [state.retired])).rowCount, 0);
  if (phase === 'memory_restore') {
    await rebuild(db, state.item.id);
    console.log('Verified both GIN query plans after REINDEX with 5,000 temporary rows');
  }
  await probe(db, 'millimeters', [state.item.id]);
  await probe(db, 'centimeters', []);
  await probe(db, 'nanometers', []);
}
