import { HttpError } from '../errors.js';
import type { SourceBlock } from './types.js';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { decodeNamedCharacterReference } from 'decode-named-character-reference';

export interface SelectionInput {
  quote: string;
  locator: Record<string, unknown>;
  prefix?: string;
  suffix?: string;
}
export interface SelectionSpan { source_block_id: string; start: number; end: number }
export interface ResolvedSelection extends SelectionInput {
  revision_id: string;
  source_fingerprint: string;
  spans: SelectionSpan[];
  context: SourceBlock[];
}
interface Origin { block: SourceBlock; offset: number; end: number }
interface Point extends Origin { continuations?: Origin[] }
interface View { text: string; points: Point[] }
interface SyntaxNode { type: string; value?: string; position?: { start: { offset?: number }; end: { offset?: number } }; children?: SyntaxNode[] }
const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const normalize = (value: string) => value.replace(/\s+/gu, ' ').trim();

function rawView(block: SourceBlock, start = 0, end = block.text.length, decode = false): View {
  let text = ''; const points: Point[] = [];
  for (let index = start; index < end;) {
    let value = block.text[index]!; let length = 1;
    const remaining = block.text.slice(index, end);
    if (decode && /^\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/u.test(remaining)) { value = remaining[1]!; length = 2; }
    else if (decode && value === '&') {
      const entity = /^&(#x[\da-f]+|#\d+|[a-z][\da-z]+);/iu.exec(remaining);
      if (entity) {
        const name = entity[1]!;
        const numeric = name.startsWith('#') ? Number.parseInt(name.slice(/^#x/iu.test(name) ? 2 : 1), /^#x/iu.test(name) ? 16 : 10) : null;
        const decoded = numeric !== null ? (numeric > 0 && numeric <= 0x10ffff ? String.fromCodePoint(numeric) : null) : decodeNamedCharacterReference(name);
        if (decoded) { value = decoded; length = entity[0].length; }
      }
    }
    text += value;
    for (let unit = 0; unit < value.length; unit++) points.push({ block, offset: index, end: index + length });
    index += length;
  }
  return { text, points };
}

/** Use the same Markdown syntax as the reader; delimiters never masquerade as visible text. */
function blockView(block: SourceBlock): View {
  if (block.locator.type !== 'markdown') return rawView(block);
  let text = ''; const points: Point[] = [];
  const append = (view: View) => { text += view.text; points.push(...view.points); };
  const visit = (node: SyntaxNode): void => {
    const start = node.position?.start.offset; const end = node.position?.end.offset;
    if (node.value !== undefined && start !== undefined && end !== undefined && ['text', 'code', 'inlineCode', 'math', 'inlineMath'].includes(node.type)) {
      if (node.type === 'text') append(rawView(block, start, end, true));
      else {
        const local = block.text.slice(start, end).indexOf(node.value);
        if (local >= 0) append(rawView(block, start + local, start + local + node.value.length));
      }
    } else node.children?.forEach(visit);
    if (['paragraph', 'heading', 'listItem', 'tableCell', 'tableRow', 'code', 'math', 'break'].includes(node.type) && points.length) {
      text += '\n'; points.push(points[points.length - 1]!);
    }
  };
  visit(markdown.parse(block.text) as SyntaxNode);
  return { text, points };
}
function normalizedView(blocks: SourceBlock[]): View {
  let text = ''; const points: Point[] = [];
  const touches = (previous: SourceBlock, next: SourceBlock) => previous.ordinal + 1 === next.ordinal
    && previous.locator.type === next.locator.type && previous.locator.path === next.locator.path
    && previous.locator.page === next.locator.page && previous.locator.href === next.locator.href
    && typeof previous.locator.end === 'number' && previous.locator.end === next.locator.start;
  const groups: SourceBlock[][] = [];
  for (const block of blocks) {
    const previous = groups.at(-1)?.at(-1);
    if (previous && block.locator.type === 'markdown' && touches(previous, block)) groups.at(-1)!.push(block);
    else groups.push([block]);
  }
  groups.forEach((group, index) => {
    const block = group[0]!; const previous = groups[index - 1]?.at(-1);
    if (index > 0 && points.length) {
      const separator = block.ordinal !== previous!.ordinal + 1 ? '\u0000' : touches(previous!, block) ? '' : ' ';
      if (separator && (separator !== ' ' || !text.endsWith(' '))) {
        text += separator;
        points.push(points[points.length - 1]!);
      }
    }
    // Forced chunk boundaries can split a word, Markdown delimiter or entity. Parse touching
    // chunks together, then map every rendered character back to its original source blocks.
    const view = blockView(group.length === 1 ? block : { ...block, text: group.map(item => item.text).join('') });
    if (group.length > 1) {
      let offset = 0;
      const segments = group.map(item => { const start = offset; offset += item.text.length; return { block: item, start, end: offset }; });
      view.points = view.points.map(point => {
        const origins = segments.filter(segment => segment.end > point.offset && segment.start < point.end).map(segment => ({
          block: segment.block, offset: Math.max(0, point.offset - segment.start), end: Math.min(segment.block.text.length, point.end - segment.start),
        }));
        return { ...origins[0]!, continuations: origins.slice(1) };
      });
    }
    for (let i = 0; i < view.text.length; i++) {
      const character = view.text[i]!;
      if (/\s/u.test(character)) {
        if (!text.endsWith(' ')) { text += ' '; points.push(view.points[i]!); }
      } else { text += character; points.push(view.points[i]!); }
    }
  });
  return { text, points };
}
function intersects(a: number[], b: number[]): boolean {
  return a.length === 4 && b.length === 4 && a[0]! < b[0]! + b[2]! && b[0]! < a[0]! + a[2]! && a[1]! < b[1]! + b[3]! && b[1]! < a[1]! + a[3]!;
}

/** Reject ambiguous matches. Native location narrows the candidates before text matching. */
export function locateSelection(blocks: SourceBlock[], input: SelectionInput): SelectionSpan[] {
  const needle = normalize(input.quote);
  if (!needle || needle.length > 12000) throw new HttpError(400, 'invalid_selection', '请选择 1–12000 字符的原文');
  const location = input.locator;
  const candidates = blocks.filter(block => {
    const native = block.locator;
    if (typeof location.source_block_id === 'string' && block.id !== location.source_block_id) return false;
    if (location.type && location.type !== native.type) return false;
    if (native.type === 'pdf') {
      if (typeof location.page !== 'number' || native.page !== location.page) return false;
      const rects = location.rects;
      if (Array.isArray(rects) && rects.length && native.rects?.length && !rects.some(rect => Array.isArray(rect) && native.rects!.some(other => intersects(rect, other)))) return false;
    }
    if (native.type === 'epub') {
      if (typeof location.href !== 'string' || !location.href) return false;
      const href = location.href.split('#')[0]!;
      if (native.href !== href && !native.href?.endsWith('/' + href)) return false;
    }
    if (native.type === 'markdown' || native.type === 'tex') {
      if (typeof location.path === 'string' && native.path !== location.path) return false;
      if (typeof location.start_line !== 'number') return false;
      const last = typeof location.end_line === 'number' ? location.end_line : location.start_line;
      if ((native.end_line ?? 0) < location.start_line || (native.start_line ?? 0) > last) return false;
    }
    return true;
  }).sort((a, b) => a.ordinal - b.ordinal);
  const view = normalizedView(candidates);
  const matches: { start: number; end: number }[] = [];
  for (let at = view.text.indexOf(needle); at >= 0; at = view.text.indexOf(needle, at + 1)) {
    const first = view.points[at]; const last = view.points[at + needle.length - 1];
    if (!first || !last) continue;
    if (first.block.locator.type === 'markdown' || first.block.locator.type === 'tex') {
      const line = (first.block.locator.start_line ?? 1) + first.block.text.slice(0, first.offset).split('\n').length - 1;
      if (typeof location.start_line === 'number' && (line < location.start_line || line > Number(location.end_line ?? location.start_line))) continue;
    }
    matches.push({ start: at, end: at + needle.length });
    if (matches.length > 500) throw new HttpError(409, 'ambiguous_selection', '原文出现多次，请扩大选区');
  }
  const prefix = normalize(input.prefix ?? ''); const suffix = normalize(input.suffix ?? '');
  const narrowed = matches.length > 1 ? matches.filter(match => (!prefix || view.text.slice(0, match.start).trimEnd().endsWith(prefix)) && (!suffix || view.text.slice(match.end).trimStart().startsWith(suffix))) : matches;
  if (narrowed.length !== 1) throw new HttpError(narrowed.length ? 409 : 400, narrowed.length ? 'ambiguous_selection' : 'invalid_selection', narrowed.length ? '原文出现多次，请扩大选区后重试' : '选区与该位置的原文不匹配，请重新选择');
  const match = narrowed[0]!;
  const spans = new Map<string, SelectionSpan>();
  for (const point of view.points.slice(match.start, match.end).flatMap(item => [item, ...(item.continuations ?? [])])) {
    const span = spans.get(point.block.id);
    if (span) span.end = Math.max(span.end, point.end);
    else spans.set(point.block.id, { source_block_id: point.block.id, start: point.offset, end: point.end });
  }
  return [...spans.values()];
}

/** Match browser-normalized whitespace while retaining the original source spans. */
export function selectedSourceBlocks(blocks: SourceBlock[], selected: string): SourceBlock[] {
  if (!selected.trim()) return blocks;
  if (blocks.some((block, index) => index > 0 && block.ordinal !== blocks[index - 1]!.ordinal + 1)) {
    throw new HttpError(400, 'invalid_selection', '文字选区跨越了未提供的原文块');
  }
  const source = blocks.map((block) => block.text).join('\n');
  const positions: number[] = [];
  let normalized = '';
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (/\s/u.test(character)) {
      if (!normalized.endsWith(' ')) { normalized += ' '; positions.push(index); }
    } else { normalized += character; positions.push(index); }
  }
  const query = selected.replace(/\s+/gu, ' ').trim();
  const found = normalized.indexOf(query);
  if (found < 0) throw new HttpError(400, 'invalid_selection', '所选文字与原文不匹配，请刷新选区后重试');
  const start = positions[found]!;
  const end = positions[found + query.length - 1]! + 1;
  let offset = 0;
  const result: SourceBlock[] = [];
  for (const block of blocks) {
    const localStart = Math.max(0, start - offset);
    const localEnd = Math.min(block.text.length, end - offset);
    if (localStart < localEnd) {
      const text = block.text.slice(localStart, localEnd).trim();
      if (text) result.push({ ...block, text, locator: { ...block.locator, quote: text } });
    }
    offset += block.text.length + 1;
  }
  return result;
}
