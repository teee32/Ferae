// Client-level checks for the data a reader needs to reopen a book or a
// project note. All documents and note contents are synthetic.
import assert from 'node:assert/strict';
import { epubFixture, pdfFixture } from '../support/fixtures.mjs';
import { browserAPI } from './platform-browser-fixture.mjs';
import { until } from '../agents/platform-client.js';

export async function checkBooks({ page, peer }, project) {
  const owner = browserAPI(page);
  const reopen = browserAPI(peer);
  for (const [format, mime, bytes] of [
    ['pdf', 'application/pdf', pdfFixture()],
    ['epub', 'application/epub+zip', epubFixture()],
  ]) {
    const file = new FormData();
    file.set('project_id', project);
    file.set('file', new Blob([bytes], { type: mime }), 'Turbine.' + format);
    const doc = await owner('documents', 'POST', file, 201);
    const job = await until(() => owner('jobs/' + doc.job_id), j => ['succeeded', 'failed'].includes(j.status), 60_000);
    assert.equal(job.status, 'succeeded', format + ' import');
    const base = 'documents/' + doc.id;
    const results = await owner('search?mode=fulltext&project_id=' + project + '&q=turbine');
    const hit = results.items.find(row => row.document_id === doc.id && row.source === 'document');
    assert.ok(hit, format + ' hit');
    assert.equal(hit.revision_id, doc.revision_id);
    assert.equal(hit.locator.type, format);
    assert.match(hit.text, /turbine/i);
    if (format === 'pdf') assert.equal(hit.locator.page, 1);
    else assert.match(hit.locator.cfi, /^epubcfi\(/);
    const blocks = await owner(base + '/blocks?revision_id=' + doc.revision_id + '&block_id=' + hit.id);
    assert.equal(blocks.items.length, 1);
    assert.partialDeepStrictEqual(blocks.items[0], {
      id: hit.id, document_id: doc.id, revision_id: doc.revision_id, text: hit.text, locator: hit.locator,
    });
    const position = { revision_id: doc.revision_id, locator: hit.locator, version: 0, progress: 0.6 };
    assert.equal(await owner(base + '/position'), null);
    const saved = await owner(base + '/position', 'PUT', position);
    assert.equal(saved.version, 1);
    assert.deepEqual(await reopen(base + '/position'), saved);
    assert.deepEqual(saved.locator, hit.locator);
    const stale = await reopen(base + '/position', 'PUT', { ...position, progress: 0.9 }, 409);
    assert.equal(stale.error.code, 'VERSION_CONFLICT');
    const backwards = { ...position, progress: 0.2, version: saved.version };
    const unseen = await reopen(base + '/position', 'PUT', backwards, 409);
    assert.equal(unseen.error.code, 'READING_CONFLICTS_CHANGED');
    const competing = await owner(base + '/position');
    assert.equal(competing.conflicts.length, 1);
    assert.equal(competing.conflicts[0].progress, 0.9);
    assert.deepEqual(competing.conflicts[0].locator, hit.locator);
    const moved = await reopen(base + '/position', 'PUT', {
      ...backwards, resolve_conflicts: competing.conflicts.map(row => row.id),
    });
    assert.deepEqual(moved.conflicts, []);
    assert.equal(moved.progress, 0.2);
    assert.deepEqual(await owner(base + '/position'), moved);
    const original = await peer.evaluate(async path => {
      const response = await window.ferae.request(path);
      return Array.from(new Uint8Array(await response.arrayBuffer()));
    }, '/api/v1/' + base + '/file?revision_id=' + doc.revision_id);
    assert.ok(Buffer.from(original).equals(bytes), 'The selected original must match the uploaded bytes');
  }
}

export async function checkNote({ page, peer }, project, member, userId) {
  const owner = browserAPI(page);
  const other = browserAPI(peer);
  const reader = browserAPI(member);
  const notes = 'projects/' + project + '/notes';
  const first = await owner(notes, 'POST', { title: '叶片温度初稿', body: '测量记录 **baseline**' }, 201);
  assert.equal(first.version, 1);
  const path = notes + '/' + first.id;
  const draft = Object.freeze({ title: '叶片温度复核', body: '校准后的测量记录 **calibrated**', version: first.version });
  const changed = await other(path, 'PATCH', { body: '另一窗口补充了 baseline 的校准时间。', version: first.version });
  assert.equal(changed.version, 2);
  await owner(path, 'PATCH', draft, 409);
  assert.equal((await owner(notes)).items.find(n => n.id === first.id).body, changed.body);
  assert.equal(draft.version, first.version);
  const revised = await owner(path, 'PATCH', { ...draft, version: changed.version });
  assert.partialDeepStrictEqual(revised, { id: first.id, title: draft.title, body: draft.body, version: 3 });
  const search = async (api, query, scope = '') =>
    (await api('search?mode=fulltext&q=' + query + scope)).items.filter(n => n.id === first.id);
  const scoped = '&project_id=' + project;
  assert.deepEqual(await search(other, 'baseline', scoped), []);
  const hits = await search(other, 'calibrated', scoped);
  assert.equal(hits.length, 1);
  assert.partialDeepStrictEqual(hits[0], {
    source: 'project_note', project_id: project, title: draft.title, text: draft.body,
  });

  await owner('projects/' + project + '/members', 'POST', { user_id: userId, role: 'viewer' });
  assert.equal((await reader(notes)).items.find(n => n.id === first.id).body, draft.body);
  assert.equal((await search(reader, 'calibrated')).length, 1);
  await reader(path, 'PATCH', { body: 'Viewer cannot edit', version: revised.version }, 403);
  return async function afterRevocation() {
    assert.deepEqual(await search(reader, 'calibrated'), []);
    await reader(notes, 'GET', undefined, 404);
    await owner(path + '?version=' + changed.version, 'DELETE', undefined, 409);
    assert.equal((await other(notes)).items.find(n => n.id === first.id).body, draft.body);
    assert.equal((await owner(path + '?version=' + revised.version, 'DELETE')).deleted, true);
    assert.deepEqual(await search(other, 'calibrated', scoped), []);
    assert.equal((await other(notes)).items.some(n => n.id === first.id), false);
  };
}
