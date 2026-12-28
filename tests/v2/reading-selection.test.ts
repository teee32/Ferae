import test from 'node:test';
import assert from 'node:assert/strict';
import { locateSelection } from '../../server/research/selection.js';
import { validateActionResult } from '../../server/research/reading-actions.js';
import type { SourceBlock } from '../../server/research/types.js';

function block(id: string, text: string, ordinal: number, locator: SourceBlock['locator']): SourceBlock {
  return { id, text, ordinal, locator, document_id: 'doc', revision_id: 'rev', heading: '', content_hash: id, token_count: text.length } as SourceBlock;
}
const md = (start_line: number, end_line = start_line) => ({ type: 'markdown' as const, path: 'book.md', start_line, end_line });

test('native locations disambiguate repeated PDF pages and EPUB chapters', () => {
  const pdf = [block('page1', 'same phrase', 0, { type: 'pdf', page: 1 }), block('page2', 'same phrase', 1, { type: 'pdf', page: 2 })];
  assert.deepEqual(locateSelection(pdf, { quote: 'same phrase', locator: { type: 'pdf', page: 2 } }), [{ source_block_id: 'page2', start: 0, end: 11 }]);
  const epub = [block('one', 'same phrase', 0, { type: 'epub', href: 'OPS/one.xhtml' }), block('two', 'same phrase', 1, { type: 'epub', href: 'OPS/two.xhtml' })];
  assert.equal(locateSelection(epub, { quote: 'same phrase', locator: { type: 'epub', href: 'two.xhtml', cfi: 'epubcfi(/6/4!/4/2)' } })[0]!.source_block_id, 'two');
  assert.throws(() => locateSelection(epub, { quote: 'same phrase', locator: { type: 'epub' } }), /不匹配/u);
});

test('PDF rectangles and surrounding text select the intended occurrence', () => {
  const blocks = [block('top', 'Cooling research', 0, { type: 'pdf', page: 1, rects: [[0.1, 0.1, 0.5, 0.1]] }), block('bottom', 'Cooling research', 1, { type: 'pdf', page: 1, rects: [[0.1, 0.5, 0.5, 0.1]] })];
  assert.equal(locateSelection(blocks, { quote: 'Cooling', locator: { type: 'pdf', page: 1, rects: [[0.1, 0.51, 0.2, 0.05]] } })[0]!.source_block_id, 'bottom');
  const repeated = block('p', 'first target; second target.', 0, md(1));
  assert.throws(() => locateSelection([repeated], { quote: 'target', locator: md(1) }), /出现多次/u);
  assert.deepEqual(locateSelection([repeated], { quote: 'target', prefix: 'second ', suffix: '.', locator: md(1) }), [{ source_block_id: 'p', start: 21, end: 27 }]);
  assert.throws(() => locateSelection([repeated], { quote: 'invented', locator: md(1) }), /不匹配/u);
});

test('Markdown rendered text maps to raw offsets without selecting an earlier identical line', () => {
  const source = '# Heading\n\nfirst **target** &amp; \\*literal\\*\n\nsecond **target**';
  const item = block('md', source, 0, md(1, 5));
  const span = locateSelection([item], { quote: 'target', locator: md(5) })[0]!;
  assert.equal(span.start, source.lastIndexOf('target'));
  const formatted = locateSelection([item], { quote: 'first target & *literal*', locator: md(3) })[0]!;
  assert.equal(source.slice(formatted.start, formatted.end), 'first **target** &amp; \\*literal\\*');
});

test('whitespace-normalized selections span adjacent blocks but cannot cross missing blocks', () => {
  const blocks = [block('a', 'A paragraph', 0, md(1)), block('b', 'another paragraph', 1, md(3))];
  assert.deepEqual(locateSelection(blocks, { quote: 'paragraph\n\nanother', locator: md(1, 3) }), [
    { source_block_id: 'a', start: 2, end: 11 }, { source_block_id: 'b', start: 0, end: 7 },
  ]);
  assert.throws(() => locateSelection([blocks[0]!, { ...blocks[1]!, ordinal: 3 }], { quote: 'paragraph another', locator: md(1, 3) }), /不匹配/u);
});

test('sentence cards require literal UTF-16 offsets and a main clause', () => {
  const quote = '🦊 Fox runs.';
  const value = { translation: '狐狸跑了。', explanation: '主谓结构', source_block_ids: ['11111111-1111-4111-8111-111111111111'], spans: [{ start: 3, end: 11, text: 'Fox runs', role: 'main', label: '主干', explanation: '' }] };
  assert.deepEqual(validateActionResult('sentence_analysis', JSON.stringify(value), quote), value);
  assert.throws(() => validateActionResult('sentence_analysis', JSON.stringify({ ...value, spans: [{ ...value.spans[0], start: 2 }] }), quote), /不一致/u);
  assert.throws(() => validateActionResult('sentence_analysis', JSON.stringify({ ...value, spans: [{ ...value.spans[0], role: 'modifier' }] }), quote), /不一致/u);
});

test('forced chunk boundaries do not add spaces or break Markdown words and entities', () => {
  let offset = 0;
  const chunks = ['prefix **super', 'conductivity** and &am', 'p; symmetry'].map((text, ordinal) => {
    const start = offset; offset += text.length;
    return block(String(ordinal), text, ordinal, { ...md(1), start, end: offset });
  });
  const spans = locateSelection(chunks, { quote: 'superconductivity and &', locator: md(1) });
  assert.deepEqual(spans.map(span => span.source_block_id), ['0', '1', '2']);
  assert.equal(spans.map(span => chunks[Number(span.source_block_id)]!.text.slice(span.start, span.end)).join(''), 'superconductivity** and &amp;');
  const epub = chunks.map(item => ({ ...item, locator: { ...item.locator, type: 'epub' as const, href: 'chapter.xhtml' } }));
  assert.equal(locateSelection(epub, { quote: 'superconductivity', locator: { type: 'epub', href: 'chapter.xhtml' } }).length, 2);
});
