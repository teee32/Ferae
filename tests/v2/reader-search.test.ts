import test from 'node:test';
import assert from 'node:assert/strict';
import { hitLocator, searchDocument } from '../../sdk/client/src/protocol/reader/reader-search.js';
import { matchesSavedCitation } from '../../sdk/client/src/protocol/reader/citation-location.js';
import { latexSourceRevision } from '../../sdk/client/src/protocol/reader/resume.js';

const form = { query: '  β & 热耗  ', searchMode: 'hybrid', queryMode: 'question' };

test('reader search preserves document scope, query modes and degraded results', async () => {
  const controller = new AbortController();
  const response = { items: [], retrieval: { degraded: true } };
  const result = await searchDocument('d/1', form, controller.signal, async (path, options) => {
    const url = new URL(path, 'https://example.invalid');
    assert.equal(url.pathname, '/search');
    assert.deepEqual(Object.fromEntries(url.searchParams), { document_id: 'd/1', mode: 'hybrid', query_mode: 'question', q: 'β & 热耗' });
    assert.equal(options.signal, controller.signal);
    return response;
  });
  assert.equal(result, response);
});

test('a late search response from a previous revision cannot publish results or notices', async () => {
  const controller = new AbortController();
  const previous = Promise.withResolvers<{ items: []; retrieval: { degraded: boolean } }>();
  const request = searchDocument('old', form, controller.signal, () => previous.promise);
  controller.abort();
  previous.resolve({ items: [], retrieval: { degraded: true } });
  await assert.rejects(request, { name: 'AbortError' });
});

test('search hits preserve native coordinates, block identity and separate source and display revisions', () => {
  const locations = [
    { type: 'pdf', page: 4, rects: [[0.2, 0.4, 0.1, 0.2]] },
    { type: 'epub', cfi: 'epubcfi(/6/2!/4/2:13)', href: 'chapter.xhtml#section' },
    { type: 'markdown', start_line: 31, end_line: 34, start: 100, end: 160 },
    { type: 'tex', path: 'src/main.tex', start_line: 42 },
    { type: 'pdf', page: 7, revision_id: 'compiled' },
  ];
  for (const locator of locations) {
    const hit = { document_id: 'doc', source_block_id: 'block', revision_id: 'source', locator };
    const target = hitLocator(hit);
    assert.deepEqual(target, { ...locator, source_block_id: 'block', source_revision_id: 'source', revision_id: locator.revision_id ?? 'source' });
    assert.ok(matchesSavedCitation(target, { id: 'block', revision_id: 'source', locator, ordinal: 1, text: 'text', heading: null }));
    if (locator.revision_id === 'compiled') {
      const source = { id: 'source', filename: 'main.tex', mime: 'text/x-tex', parse_status: 'ready', error: null, created_at: '', byte_size: 12 };
      assert.equal(latexSourceRevision({ id: 'doc', format: 'tex', title: 'Paper', current_revision_id: 'source', revisions: [source] }, target), 'source');
    }
  }
});

test('annotation hits never treat an annotation or a stale block ID as indexed evidence', () => {
  const locator = { type: 'markdown', start_line: 18, source_block_id: 'stale' };
  const result = hitLocator({ document_id: 'doc', source: 'annotation', revision_id: 'r1', source_block_id: 'annotation', locator });
  assert.equal(result.source_block_id, undefined);
  assert.equal(result.start_line, 18);
  assert.equal(locator.source_block_id, 'stale');
});
