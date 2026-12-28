import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent } from 'mdast';
import { HttpError } from '../errors.js';
import { blockId } from './text.js';
import type { SourceBlock, SourceLocator } from './types.js';

/** Only immutable text, identity and offsets are needed to bind source ranges. */
export type StructureBlock = Pick<SourceBlock, 'id' | 'text'> & {
  locator: Pick<SourceLocator, 'type' | 'path' | 'href' | 'start' | 'end'>;
};

export interface StructureNode {
  id: string;
  parent_id: string | null;
  kind: string;
  title: string;
  depth: number;
  locator: SourceLocator;
  block_spans: { source_block_id: string; start: number; end: number }[];
}
export interface StructureRange {
  key: string; parent: string | null; kind: string; title: string; depth: number; locator: SourceLocator;
}

function textOf(node: RootContent): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  if ('children' in node) return node.children.map(child => textOf(child as RootContent)).join('');
  return '';
}

const markdown = unified().use(remarkParse).use(remarkGfm).freeze();

// Only literal text, LF, empty lines and unambiguous ATX headings. Whitespace
// indentation, hard breaks, potential lists, autolinks, escapes, entities and
// inline markup go through the full parser. Offsets are always UTF-16 slices.
function literalMarkdown(text: string, filename: string): StructureRange[] | undefined {
  if (/[^\p{L}\p{M}\p{N}\p{So}\u200d \n#,.!?:;，。！？：；、“”‘’…—·]/u.test(text) ||
      /(?:^|\n)(?: |\d{1,9}\.)|www\./iu.test(text)) return;
  const ranges: StructureRange[] = [];
  const sections: { depth: number; key: string }[] = [];
  let start = 0, line = 1;
  while (start < text.length) {
    if (text[start] === '\n') { start++; line++; continue; }
    const first = line;
    let end = start;
    let heading = 0;
    let title = '';
    while (end < text.length) {
      const offset = end;
      const br = text.indexOf('\n', offset);
      end = br < 0 ? text.length : br;
      const raw = text.slice(offset, end);
      if (raw.includes('#')) {
        const match = /^(#{1,6}) ([^ #][^#]*)$/u.exec(raw);
        if (!match) return;
        heading = match[1]!.length;
        title = match[2]!.trimEnd().slice(0, 250);
        break;
      }
      if (title.length < 250) title = (title + (title ? '\n' : '') + raw.trimEnd()).slice(0, 250);
      if (end + 1 >= text.length || text[end + 1] === '\n' || text[end + 1] === '#') break;
      if (raw.endsWith('  ')) return;
      end++; line++;
    }
    const key = filename + ':' + start + (heading ? ':heading' : ':paragraph');
    if (heading) while (sections.length && sections.at(-1)!.depth >= heading) sections.pop();
    ranges.push({ key, parent: sections.at(-1)?.key ?? null, kind: heading ? 'section' : 'paragraph',
      title, depth: sections.length,
      locator: { type: 'markdown', path: filename, start, end, start_line: first, end_line: line,
        quote: text.slice(start, end) } });
    if (heading) sections.push({ key, depth: heading });
    start = end;
  }
  return ranges;
}

/** AST positions remain offsets into the original source, including CRLF and UTF-16. */
export function markdownStructure(text: string, filename: string): StructureRange[] {
  const plain = literalMarkdown(text, filename);
  if (plain) return plain;
  const root: Root = markdown.parse(text);
  const result: StructureRange[] = [];
  const sections: { depth: number; key: string }[] = [];
  for (const node of root.children) {
    const start = node.position?.start.offset; const end = node.position?.end.offset;
    if (start === undefined || end === undefined || start === end) continue;
    if (node.type === 'heading') while (sections.length && sections.at(-1)!.depth >= node.depth) sections.pop();
    const key = `${filename}:${start}:${node.type}`;
    result.push({ key, parent: sections.at(-1)?.key ?? null, kind: node.type === 'heading' ? 'section' : node.type,
      title: textOf(node).slice(0, 250), depth: sections.length,
      locator: { type: 'markdown', path: filename, start, end, start_line: node.position!.start.line,
        end_line: node.position!.end.line, quote: text.slice(start, end) } });
    if (node.type === 'heading') sections.push({ depth: node.depth, key });
  }
  return result;
}

/** Map every structural range to exact existing block spans; never manufacture evidence. */
export function bindStructure(revisionId: string, ranges: StructureRange[], blocks: StructureBlock[]): StructureNode[] {
  if (ranges.length > 100_000) throw new HttpError(413, 'structure_limit', '文档结构节点超过处理限制');
  const ids = new Map(ranges.map(range => [range.key, blockId(revisionId, 0, range.key)]));
  if (ids.size !== ranges.length) throw new HttpError(422, 'structure_duplicate_anchor', '文档含重复的结构锚点');
  const byKey = new Map(ranges.map(range => [range.key, range]));
  const depths = new Map<string, number>();
  const depth = (range: StructureRange, seen = new Set<string>()): number => {
    if (depths.has(range.key)) return depths.get(range.key)!;
    if (seen.has(range.key) || seen.size >= 100) throw new HttpError(422, 'structure_hierarchy', '文档结构循环或嵌套过深');
    seen.add(range.key);
    const parent = range.parent ? byKey.get(range.parent) : undefined;
    const value = parent ? depth(parent, seen) + 1 : 0;
    depths.set(range.key, value); return value;
  };
  const groups = new Map<string, StructureBlock[]>();
  const groupKey = (locator: StructureBlock['locator']): string => `${locator.type}:${locator.path ?? locator.href ?? ''}`;
  for (const block of blocks) {
    const key = groupKey(block.locator); const list = groups.get(key) ?? []; list.push(block); groups.set(key, list);
  }
  for (const list of groups.values()) list.sort((a, b) => (a.locator.start ?? 0) - (b.locator.start ?? 0));
  return ranges.map(range => {
    const start = range.locator.start!; const end = range.locator.end!;
    const candidates = groups.get(groupKey(range.locator)) ?? [];
    // Binary search avoids quadratic work for books with many paragraphs.
    let low = 0; let high = candidates.length;
    while (low < high) { const mid = (low + high) >>> 1; if ((candidates[mid]!.locator.end ?? 0) <= start) low = mid + 1; else high = mid; }
    const spans: StructureNode['block_spans'] = [];
    let covered = start;
    for (let index = low; index < candidates.length; index++) {
      const block = candidates[index]!; const from = block.locator.start; const to = block.locator.end;
      if (from === undefined || to === undefined) continue;
      if (from >= end) break;
      const left = Math.max(from, start); const right = Math.min(to, end);
      if (right <= left) continue;
      if (range.locator.quote.slice(covered - start, left - start).trim()) throw new HttpError(409, 'structure_source_mismatch', '原文索引缺少结构范围内的文字');
      if (block.text.slice(left - from, right - from) !== range.locator.quote.slice(left - start, right - start)) {
        throw new HttpError(409, 'structure_source_mismatch', '结构与现有原文索引不一致，未替换已有结构');
      }
      spans.push({ source_block_id: block.id, start: left - from, end: right - from });
      covered = right;
    }
    if (range.locator.quote.slice(covered - start).trim()) throw new HttpError(409, 'structure_source_mismatch', '结构范围无法对应现有原文块');
    return { id: ids.get(range.key)!, parent_id: range.parent ? ids.get(range.parent) ?? null : null,
      kind: range.kind, title: range.title, depth: depth(range), locator: { ...range.locator, quote: range.locator.quote.slice(0,512), revision_id: revisionId }, block_spans: spans };
  });
}
