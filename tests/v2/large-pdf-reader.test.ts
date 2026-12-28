import assert from 'node:assert/strict';
import test from 'node:test';
import { checkedPageText, normalizedPage, readerMode, validPdfRect, NATIVE_READER_MAX_BYTES } from '../../sdk/client/src/protocol/reader/large-pdf.js';

test('large originals select bounded reading paths without a 32-bit size overflow', () => {
  assert.equal(readerMode('pdf', NATIVE_READER_MAX_BYTES), 'native');
  assert.equal(readerMode('pdf', String(NATIVE_READER_MAX_BYTES + 1)), 'paged');
  assert.equal(readerMode('pdf', '2147483648'), 'paged');
  for (const format of ['epub', 'markdown', 'latex', 'office']) assert.equal(readerMode(format, 2147483648), 'download');
  assert.equal(readerMode('pdf', undefined), 'native');
});

test('page navigation and text coordinates reject mismatched or invalid page output', () => {
  assert.equal(normalizedPage(-1, 30), 1);
  assert.equal(normalizedPage(31, 30), 30);
  assert.equal(normalizedPage(NaN, 30), 1);
  assert.equal(normalizedPage(1.5, 30), 1);
  assert.equal(normalizedPage(99999), 10000);
  assert.equal(validPdfRect([.2, .3, .5, .1]), true);
  for (const rect of [[0, 0, Infinity, 1], [-.1, 0, 1, 1], [0, .8, 1, .5], [0, 0, 0, 0], null]) assert.equal(validPdfRect(rect), false);
  const page = { revision_id: 'revision', page: 2, width: 600, height: 800, text: 'Evidence', words: [{ text: 'Evidence', rect: [.1, .1, .3, .02] as [number, number, number, number] }] };
  assert.equal(checkedPageText(page, 'revision', 2), page);
  assert.throws(() => checkedPageText(page, 'old-revision', 2));
  assert.throws(() => checkedPageText(page, 'revision', 3));
  assert.throws(() => checkedPageText({ ...page, width: 0 }, 'revision', 2));
});
