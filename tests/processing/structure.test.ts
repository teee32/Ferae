import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { markdownStructure, bindStructure, type StructureRange } from '../../server/research/structure.js';
import { parseSource } from '../../server/research/sources.js';
import { parseEpub } from '../../server/research/epub-parser.js';
import { blockId, digest } from '../../server/research/text.js';
import { questionTerms } from '../../server/research/question-query.js';
import { epubFixture } from '../support/fixtures.mjs';
import type { ParsedBlock, SourceBlock } from '../../server/research/types.js';

function blocks(parsed: ParsedBlock[], revision = randomUUID()): SourceBlock[] {
  return parsed.map((block, ordinal) => ({ ...block, id: blockId(revision,ordinal,block.text), revision_id:revision,document_id:randomUUID(),ordinal,content_hash:digest(block.text) }));
}

test('Markdown AST preserves nested sections, CRLF, emoji and distinct ranges inside an unchanged block', () => {
  const text = '# 一级🙂\r\n\r\n开头。\r\n\r\n## 二级\r\n\r\n- 项目\r\n\r\n```js\r\nconst x = 1;\r\n```\r\n\r\n|a|b|\r\n|-|-|\r\n|1|2|\r\n\r\n## 二级\r\n结尾';
  const parsed = blocks(parseSource(text,'书.md','markdown')); const before = JSON.stringify(parsed);
  const ranges = markdownStructure(text,'书.md'); const nodes = bindStructure(parsed[0]!.revision_id,ranges,parsed);
  assert.equal(parsed.length,1); assert.equal(JSON.stringify(parsed),before);
  assert.equal(nodes.filter(n => n.kind === 'section').length,3);
  assert.ok(nodes.some(n => n.kind === 'list')); assert.ok(nodes.some(n => n.kind === 'code')); assert.ok(nodes.some(n => n.kind === 'table'));
  assert.equal(nodes[2]!.parent_id,nodes[0]!.id);
  assert.equal(new Set(nodes.map(n => n.id)).size,nodes.length);
  for (const [i,node] of nodes.entries()) {
    const range = ranges[i]!; assert.equal(text.slice(range.locator.start,range.locator.end),range.locator.quote);
    assert.ok(node.block_spans.every(span => parsed[0]!.text.slice(span.start,span.end) === text.slice(range.locator.start,range.locator.end)));
  }
  assert.deepEqual(bindStructure(parsed[0]!.revision_id,ranges,parsed),nodes);
});

test('EPUB nested navigation and heading CFIs do not change legacy extracted evidence', () => {
  const files = unzipSync(epubFixture());
  files['OEBPS/chapter.xhtml'] = strToU8('<html><head><title>Book</title></head><body><h1 id="first">First</h1><p>Opening.</p><h2 id="second">Second</h2><p>More evidence.</p></body></html>');
  files['OEBPS/nav.xhtml'] = strToU8('<html><body><nav epub:type="toc"><ol><li><a href="chapter.xhtml#first">Chapter one</a><ol><li><a href="chapter.xhtml#second">Nested topic</a></li></ol></li></ol></nav></body></html>');
  const data = zipSync(files); const ranges: StructureRange[] = [];
  const original = parseEpub(data); assert.deepEqual(parseEpub(data,ranges),original);
  const source = blocks(original); const nodes = bindStructure(source[0]!.revision_id,ranges,source);
  const first = nodes.find(n => n.title === 'Chapter one')!; const second = nodes.find(n => n.title === 'Nested topic')!;
  assert.ok(first.locator.cfi); assert.ok(second.locator.cfi); assert.equal(second.parent_id,first.id); assert.equal(second.depth,first.depth+1);
});

test('structure rejects changed or missing evidence and cyclic anchors', () => {
  const source = blocks(parseSource('# Heading\nBody','a.md','markdown')); const ranges = markdownStructure('# Heading\nBody','a.md');
  assert.throws(() => bindStructure(source[0]!.revision_id,ranges,[{...source[0]!,text:'unrelated'}]),/一致/u);
  assert.throws(() => bindStructure(source[0]!.revision_id,ranges,[]),/对应/u);
  assert.throws(() => bindStructure(source[0]!.revision_id,[{...ranges[0]!,parent:ranges[0]!.key}],source),/循环/u);
});

test('EPUB2 NCX navigation retains section and empty anchors without changing source blocks', () => {
  const files=unzipSync(epubFixture());
  files['OEBPS/content.opf']=strToU8(new TextDecoder().decode(files['OEBPS/content.opf']).replace('properties="nav"','').replace('</manifest>','<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/></manifest>'));
  files['OEBPS/chapter.xhtml']=strToU8('<html><body><div id="part"><p>Part evidence.</p><a id="point"/><p>Point evidence.</p></div></body></html>');
  files['OEBPS/toc.ncx']=strToU8('<ncx><navMap><navPoint><navLabel><text>Part</text></navLabel><content src="chapter.xhtml#part"/><navPoint><navLabel><text>Point</text></navLabel><content src="chapter.xhtml#point"/></navPoint></navPoint></navMap></ncx>');
  const data=zipSync(files); const ranges:StructureRange[]=[];
  const parsed=parseEpub(data); assert.deepEqual(parseEpub(data,ranges),parsed);
  const source=blocks(parsed); const nodes=bindStructure(source[0]!.revision_id,ranges,source);
  const part=nodes.find(n=>n.title==='Part')!; const point=nodes.find(n=>n.title==='Point')!;
  assert.equal(part.kind,'section'); assert.equal(point.kind,'section');
  assert.equal(point.parent_id,part.id); assert.ok(point.locator.cfi);
  assert.equal(point.locator.quote,'Point evidence.'); assert.ok(point.block_spans.length);
});

test('question preprocessing is bounded and keeps CJK, fullwidth and literal useful terms', () => {
  assert.equal(questionTerms('如何提高 燃气轮机 的 热效率？').join(''),'提高燃气轮机热效率');
  assert.ok(questionTerms('ＡＢＣ cooling cooling').includes('abc'));
  assert.deepEqual(questionTerms('什么 的 呢'),[]);
  assert.throws(() => questionTerms(Array.from({length:65},(_,i)=>`term${i}`).join(' ')),/64/u);
});
