import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../../sdk/client/src/api.js';
import { annotationWriter, deletedDraftAction, editDraft, filteredAnnotations, remainingDraft, selectDraft } from '../../sdk/client/src/protocol/reader/reader-annotations.js';
import type { Annotation, Selection } from '../../sdk/client/src/protocol/reader/types.js';

const annotation: Annotation = {
  id: 'a/1', revision_id: 'r1', kind: 'note', note: 'First note', color: '#777777', quote: 'Evidence',
  locator: { type: 'epub', revision_id: 'r1', href: 'part.xhtml', cfi: 'chapter' },
  version: 7, created_at: '', updated_at: '',
};
const selection: Selection = { quote: annotation.quote, locator: annotation.locator, prefix: 'before', suffix: 'after' };

test('selection reflow moves the anchor without discarding the draft, while a different source clears it', () => {
  const draft = { ...selectDraft(editDraft(annotation), selection), note: 'Unsent' };
  const moved = { ...selection, anchor: { left: 100, top: 50, bottom: 60 } };
  assert.deepEqual(selectDraft(draft, moved), { ...draft, selection: moved });
  assert.equal(draft.editing, null);
  for (const changed of [
    { ...selection, prefix: 'other' },
    { ...selection, locator: { ...selection.locator, cfi: 'different' } },
    { ...selection, locator: { ...selection.locator, revision_id: 'r2' } },
  ]) assert.equal(selectDraft(draft, changed).note, '');
});

test('a late save closes only the unchanged draft and preserves newer edits at the acknowledged version', () => {
  const draft = { ...selectDraft(editDraft(null), selection), note: 'Sent' };
  const moved = selectDraft(draft, { ...selection, anchor: { left: 1, top: 2, bottom: 3 } });
  assert.equal(remainingDraft(draft, moved, annotation), null);
  const changed = { ...draft, note: 'Still typing' };
  assert.deepEqual(remainingDraft(draft, changed, annotation), { ...changed, editing: annotation, selection: null });
  const next = selectDraft(changed, { ...selection, quote: 'Another passage' });
  assert.equal(remainingDraft(draft, next, annotation), next);
});

test('delayed deletion retires only its unchanged editor and protects input typed in flight', () => {
  const original = editDraft(annotation);
  assert.equal(deletedDraftAction(original, { ...original, selection: null }, annotation.id), 'dismiss');
  assert.equal(deletedDraftAction(original, { ...original, note: 'Typed later' }, annotation.id), 'conflict');
  assert.equal(deletedDraftAction(original, { ...original, color: '#111111' }, annotation.id), 'conflict');
  assert.equal(deletedDraftAction(original, editDraft({ ...annotation, id: 'other' }), annotation.id), 'ignore');
  assert.equal(deletedDraftAction(original, editDraft(null), annotation.id), 'ignore');
});

test('a failed edit preserves its version, note, and color and never replaces the immutable source', async () => {
  const draft = { ...editDraft(annotation), note: 'Local edit' };
  const save = annotationWriter('/documents/doc', async (path, request) => {
    assert.equal(path, '/annotations/a%2F1');
    assert.equal(request.method, 'PATCH');
    assert.deepEqual(JSON.parse(String(request.body)), { note: 'Local edit', version: 7, color: annotation.color });
    throw new ApiError(409, 'version_conflict', 'Conflict');
  });
  await assert.rejects(save(draft, 'note', 'other', undefined), { status: 409 });
  assert.equal(draft.note, 'Local edit');
  assert.equal(draft.editing, annotation);
  assert.equal(draft.editing.note, 'First note');
});

test('creating an annotation retries only an identical body with the same key and pins the displayed PDF revision', async () => {
  const locator = { type: 'pdf', page: 3, source_revision_id: 'source', revision_id: 'compiled' };
  const draft = { ...selectDraft(editDraft(annotation), { ...selection, locator }), note: 'Local note' };
  const attempts: string[] = [];
  const save = annotationWriter('/documents/doc', async (path, request) => {
    assert.equal(path, '/documents/doc/annotations');
    assert.equal(request.method, 'POST');
    const key = new Headers(request.headers).get('Idempotency-Key');
    assert.ok(key);
    attempts.push(key);
    const body = JSON.parse(String(request.body));
    assert.deepEqual(body.locator, locator);
    assert.equal(body.revision_id, 'compiled');
    assert.equal(body.note, body.kind === 'bookmark' ? '' : draft.note);
    if (attempts.length === 1) throw new Error('Response lost');
    return annotation;
  });
  await assert.rejects(save(draft, 'note', 'source', {}), /Response lost/u);
  await save(draft, 'bookmark', 'source', {});
  await save(draft, 'note', 'source', {});
  await save(draft, 'note', 'source', {});
  assert.notEqual(attempts[0], attempts[1]);
  assert.equal(attempts[0], attempts[2]);
  assert.notEqual(attempts[0], attempts[3]);
});

test('annotation filtering respects tombstones, revision scope and saved reading actions', () => {
  const other: Annotation = { ...annotation, id: 'b', revision_id: 'r2',
    analysis_snapshot: { action_kind: 'translation', data: { result: 'Turbine' }, model: 'test', action_version: 1,
      selection: { ...selection, revision_id: 'r2', source_fingerprint: 'test' }, evidence: [] } };
  const items = [annotation, other, { ...other, id: 'gone', deleted_at: 'deleted' }];
  assert.deepEqual(filteredAnnotations(items, 'r1', false, '', 'eViDeNcE'), [annotation]);
  assert.deepEqual(filteredAnnotations(items, 'r1', true, 'translation', 'turbine'), [other]);
  assert.deepEqual(filteredAnnotations(items, 'r2', true, 'dictionary', ''), []);
});
