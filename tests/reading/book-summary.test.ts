import assert from 'node:assert/strict';
import test from 'node:test';
import type { Analysis, SourceBlock } from '../../sdk/client/src/protocol/reader/types';
import { latestBookAnalyses, summaryCitation, summaryContent } from '../../sdk/client/src/protocol/workspace/book-summary';

const blockId = '10000000-0000-4000-8000-000000000001';
const revision = '10000000-0000-4000-8000-000000000002';

test('book summaries isolate immutable revisions and book-level analysis kinds', () => {
  const make = (id: string, kind: string, revisionId: string, date: string): Analysis => ({ id, kind, revision_id: revisionId, created_at: date, result: { summary: id } });
  const results = latestBookAnalyses([
    make('old', 'summary', revision, '2026-01-01'),
    make('new', 'summary', revision, '2026-01-03'),
    make('other-version', 'summary', 'another-revision', '2026-02-01'),
    make('selection', 'dictionary', revision, '2026-02-01'),
    make('concepts', 'concepts', revision, '2026-01-02'),
  ], revision);
  assert.deepEqual(results.map(item => item.id), ['new', 'concepts']);
});

test('display only genuine result text and supported structured sections', () => {
  const content = summaryContent({ summary: 'Saved source-grounded summary', sections: [{ title: 'Chapter A', summary: 'Chapter finding', source_block_ids: [blockId, blockId, 'not-a-source-id'] }], questions: ['An open question'], unknown: [{ summary: 'Must not appear' }] });
  assert.equal(content.text, 'Saved source-grounded summary');
  assert.deepEqual(content.sections.map(section => section.title), ['章节要点', '待解决问题']);
  assert.deepEqual(content.sections[0]?.entries[0]?.citations, [blockId]);
  assert.deepEqual(summaryContent({ summary: { untrusted: 'object' }, sections: [null, 42, {}] }), { text: '', citations: [], sections: [] });
});

test('summary citation rejects missing or wrong-revision evidence and preserves derived locators', () => {
  const block: SourceBlock = { id: blockId, revision_id: revision, ordinal: 0, heading: null, text: 'Actual source evidence', locator: { type: 'pdf', revision_id: 'derived-pdf', page: 3 } };
  assert.equal(summaryCitation([block], blockId, 'other-revision'), null);
  assert.equal(summaryCitation([], blockId, revision), null);
  assert.deepEqual(summaryCitation([block], blockId, revision), { type: 'pdf', page: 3, revision_id: 'derived-pdf', source_revision_id: revision, source_block_id: blockId, quote: 'Actual source evidence' });
});
