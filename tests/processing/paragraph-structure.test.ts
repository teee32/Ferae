import assert from 'node:assert/strict';
import test from 'node:test';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { RootContent } from 'mdast';
import { markdownStructure } from '../../server/research/structure.js';

function reference(text: string, path: string) {
  const root = unified().use(remarkParse).use(remarkGfm).parse(text);
  const title = (node: RootContent): string => 'value' in node ? node.value :
    'children' in node ? node.children.map(child => title(child as RootContent)).join('') : '';
  const headings: {depth:number;key:string}[] = [];
  return root.children.map(node => {
    const {start,end} = node.position!;
    const key = [path,start.offset,node.type].join(':');
    if (node.type==='heading') while (headings.length && headings.at(-1)!.depth>=node.depth) headings.pop();
    const row = {key, parent:headings.at(-1)?.key??null, kind:node.type==='heading'?'section':node.type,
      title:title(node).slice(0,250), depth:headings.length, locator:{
        type:'markdown',path,start:start.offset,end:end.offset,start_line:start.line,end_line:end.line,
        quote:text.slice(start.offset,end.offset) }};
    if (node.type==='heading') headings.push({depth:node.depth,key});
    return row;
  });
}

test('literal paragraphs and full GFM retain the same node graph, line offsets, titles and source quotes', () => {
  const files = [
    '', '\n', '\n\n\n\n', '\nbeginning', 'normal\n', 'one\ntwo\n\nthree\n\n\nfour\n\n', 'x'.repeat(249)+'😀',
    'line one \n  indent\n\n\nsoft break\n', 'x  \ny', '    indented', ' \tA\nB', ' \n\n\n界\n\n',
    '## 标题\n\n普通文字。次行\n\n### 子标题\n\n正文\n\n# Another', 'line\r\nline1\r\n\r\nline2\n',
    '\ufeffA\n\ufeffB\0C', 'Heading\n====', '[x]: url\n\n[x]', 'x <em>y</em>  \nnew', '1. abc\n2. d',
    '100.5 — 结果', 'a\n1. 2', 'x.y ... 42.9% stable.\n\nmixed, words!', 'a@b.example',
    'WWW.EXAMPLE.ORG', 'https://example.org/test/', '|A|B|\n|--|--|\n|1|2|', '~~struck~~ ~~yes~~',
    '### Outer\n\n# Title\nNew\n## Child\nSibling  \n\n# New\n', 'a \nsoft\n\nb  \nhard\n## H  \n',
    '# A\nB.\n### Nested\n\n## Next.\n\nFirst. \n\nSecond.  \n', '# Closing #\n', '#  Heading\ntext',
    '## Simple\n\nTest. '.repeat(3), '## Head\n\nParagraph. \n\n'.repeat(64),
    '___', '***', '> [!NOTE]\n> text', '---\ntitle: foo', '\\[literal\\] &quot;', 'footnote[^a]\n\n[^a]: note',
    '\u0301\n\n\u2028x\u2029', '😀 中文🧑🏽‍🚀 and ZWJ 👩‍💻\n\n漢字と句読点。', '\ud800\n\udc00',
  ];
  let seed = 41;
  const next = (n: number) => (seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n;
  const words = ['a','XYZ','汉字','e\u0301','😀','🧑‍🔬','中文……','？','π','3','I.','WWW','١','a..','，','∅','\u200d','\u0301'];
  const breaks = ['',' ','   ','\n','\n\n','\n\n\n','\n\n\n\n'];
  for(let i=0; i<160; i++) {
    let data='';
    for(let n=next(40)+1;n>0;n--) data+=words[next(words.length)]!+breaks[next(breaks.length)]!;
    files.push(data);
  }
  for(let i=0; i<72; i++) {
    let data='';
    for(let n=next(20)+1;n>0;n--) {
      data+='#'.repeat(next(9)) + (next(4) ? ' ' : '') + words[next(words.length)]! +
        ' '.repeat(next(4)) + '\n'.repeat(1+next(3));
      if (next(2)) data+='文档. End.'+' '.repeat(next(4))+'\nsecond line\n';
    }
    files.push(data);
  }
  const path = '试验:📖.md';
  for (const source of files) assert.deepEqual(markdownStructure(source,path), reference(source,path), JSON.stringify(source));
});
