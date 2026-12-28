import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesSavedCitation } from '../../sdk/client/src/protocol/reader/citation-location.js';

test('a surviving citation ID does not silently move a saved quote or native position', () => {
  const block = { id: 'block', revision_id: 'source', ordinal: 0, text: 'Original quoted text', heading: null,
    locator: { type: 'pdf', revision_id: 'display', page: 2, rects: [[0.1, 0.2, 0.3, 0.1]] } };
  const saved = { ...block.locator, source_revision_id: 'source', source_block_id: 'block', quote: 'Original quoted text' };
  assert.equal(matchesSavedCitation(saved, block), true);
  assert.equal(matchesSavedCitation(saved, { ...block, locator: { ...block.locator, page: 3 } }), false);
  assert.equal(matchesSavedCitation(saved, { ...block, text: 'Altered quoted text' }), false);
  assert.equal(matchesSavedCitation(saved, { ...block, revision_id: 'other-source' }), false);
});
