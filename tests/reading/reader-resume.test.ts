import test from 'node:test';
import assert from 'node:assert/strict';
import { latexSourceRevision } from '../../sdk/client/src/protocol/reader/resume.js';
import { locationLabel } from '../../sdk/client/src/protocol/reader/types.js';
import type { ReaderDocument } from '../../sdk/client/src/protocol/reader/types.js';

const revision = (id: string, filename: string, mime: string) => ({ id, filename, mime, parse_status: 'ready', error: null, created_at: '2026-01-01T00:00:00Z', byte_size: 1 });
const latex: ReaderDocument = { id: 'doc', title: 'Paper', format: 'zip', current_revision_id: 'source',
  revisions: [revision('compiled', 'main.pdf', 'application/pdf'), revision('source', 'paper.zip', 'application/zip')] };

test('a position saved in the compiled-PDF tab reopens its LaTeX source revision', () => {
  const saved = { type: 'pdf', page: 7, page_index: 6, revision_id: 'compiled', source_revision_id: 'source' };
  assert.equal(latexSourceRevision(latex, saved), 'source');
  // A derived PDF opened on its own, a deleted source and non-LaTeX documents keep their own revision.
  assert.equal(latexSourceRevision(latex, { type: 'pdf', page: 7, revision_id: 'compiled' }), undefined);
  assert.equal(latexSourceRevision(latex, { ...saved, source_revision_id: 'removed' }), undefined);
  assert.equal(latexSourceRevision(latex, { ...saved, source_revision_id: 'compiled' }), undefined);
  assert.equal(latexSourceRevision(latex, { type: 'tex', path: 'main.tex', start_line: 3, revision_id: 'source', source_revision_id: 'source' }), undefined);
  assert.equal(latexSourceRevision({ ...latex, format: 'pdf' }, saved), undefined);
  assert.equal(latexSourceRevision({ ...latex, revisions: [revision('compiled', 'main.pdf', 'application/pdf'), revision('source', 'older.pdf', 'application/pdf')] }, saved), undefined);
  assert.equal(latexSourceRevision(latex, undefined), undefined);
  assert.equal(latexSourceRevision(latex, null), undefined);
});

test('location labels tolerate EPUB hrefs that are not valid escape sequences', () => {
  assert.equal(locationLabel({ href: 'chapter%201.xhtml#p3' }), 'chapter 1.xhtml');
  assert.equal(locationLabel({ href: '100%_done.xhtml#top' }), '100%_done.xhtml');
  assert.equal(locationLabel({ href: '%E0%A4%A.xhtml' }), '%E0%A4%A.xhtml');
  assert.equal(locationLabel({ page: 4 }), '第 4 页');
});
