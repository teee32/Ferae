import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { digest } from '../research/text.js';
import { HttpError } from '../errors.js';
import { validTaskJson } from '../research/task-json.js';

/** A trusted domain package supplies stable IDs and exact UTF-16 value spans.
 * IDs are local to (document, canonical path, kind). Duplicate IDs are ambiguous.
 * Throw on malformed input. The host owns authorization, diffing and persistence. */
export interface EditObject {
  object_id: string;
  start: number;
  end: number;
}
export interface EditObjectProvider {
  kind: string;
  /** Opt in to UTF-8 editing for matching paths outside the standard text suffixes. */
  textSource?: true;
  supports(path: string): boolean;
  locate(path: string, content: string): Iterable<EditObject>;
}

const providers = new Map<string, EditObjectProvider>();
export function registerEditObjects(provider: EditObjectProvider) {
  if (!/^[a-z][a-z0-9_.-]{0,63}$/u.test(provider.kind) || providers.has(provider.kind)) {
    throw new Error('Invalid or duplicate edit object provider');
  }
  providers.set(provider.kind, provider);
}

export function domainTextSource(path: string) {
  for (const provider of providers.values()) {
    if (!provider.textSource) continue;
    try {
      if (provider.supports(path)) return true;
    } catch {
      // Never turn an unknown binary entry into editable text on a provider error.
    }
  }
  return false;
}

registerEditObjects({
  kind: 'file', supports: () => true,
  locate: (_, text) => [{ object_id: 'file', start: 0, end: text.length }],
});

type TextPart = { start: number; end: number; depth?: number };

function textParts(path: string, text: string): TextPart[] {
  if (/\.(?:md|markdown)$/iu.test(path)) {
    const tree = unified().use(remarkParse).parse(text);
    return tree.children.flatMap(node => {
      if (node.type !== 'paragraph' && node.type !== 'heading') return [];
      return [{ start: node.position!.start.offset!, end: node.position!.end.offset!,
        depth: node.type === 'heading' ? node.depth : undefined }];
    });
  }
  const parts: TextPart[] = [];
  let pos = 0;
  let paragraph: TextPart | undefined;
  for (const line of text.split('\n')) {
    const heading = /^\s*\\(chapter|section|subsection|subsubsection)\*?\s*\{/u.exec(line);
    const end = pos + line.replace(/\r$/u, '').length;
    if (!line.trim() || heading) paragraph = undefined;
    if (heading) parts.push({ start: pos, end, depth: ['chapter','section','subsection','subsubsection'].indexOf(heading[1]) + 1 });
    else if (paragraph) paragraph.end = end;
    else if (line.trim()) parts.push(paragraph = { start: pos, end });
    pos += line.length + 1;
  }
  return parts;
}

const prose = (path: string) => /\.(?:md|markdown|txt|tex)$/iu.test(path);
registerEditObjects({
  kind: 'paragraph', supports: prose,
  *locate(path, text) {
    for (const { start, end, depth } of textParts(path, text)) {
      if (!depth) yield { object_id: digest(text.slice(start, end)), start, end };
    }
  },
});
registerEditObjects({
  kind: 'chapter', supports: prose,
  *locate(path, text) {
    const headings = textParts(path, text).filter(part => part.depth);
    const stack: TextPart[] = [];
    for (const heading of [...headings, { start: text.length, end: text.length, depth: 0 }]) {
      while (stack.length && stack.at(-1)!.depth! >= heading.depth!) {
        const { start, end } = stack.pop()!;
        yield { object_id: digest(text.slice(start, end)), start, end: heading.start };
      }
      stack.push(heading);
    }
  },
});

// Preserve raw scalar representations (including numbers outside JS precision).
// Named members use RFC 6901 escaping. Arrays are one value, never positional IDs.
registerEditObjects({
  kind: 'field', supports: path => /\.json$/iu.test(path),
  *locate(_, text) {
    const errors: ParseError[] = [];
    const root = parseTree(text, errors, { disallowComments: true });
    if (errors.length || !root) throw new Error('Invalid JSON');
    function* visit(node: Node, pointer: string | null, depth: number): Generator<EditObject> {
      if (depth > 64) throw new Error('JSON too deep');
      if (node.type === 'array') {
        for (const child of node.children ?? []) yield* visit(child, null, depth + 1);
      }
      if (node.type !== 'object') return;
      const seen = new Set<string>();
      for (const member of node.children ?? []) {
        const [key, value] = member.children!;
        const name: string = key.value;
        if (seen.has(name)) throw new Error('Duplicate field');
        seen.add(name);
        const id = pointer === null ? null : pointer + '/' + name.replaceAll('~','~0').replaceAll('/','~1');
        if (id !== null) yield { object_id: id, start: value.offset, end: value.offset + value.length };
        yield* visit(value, id, depth + 1);
      }
    }
    yield* visit(root, '', 0);
  },
});

export type Located = EditObject & { kind: string };
export function catalog(path: string, text: string) {
  // Splitting a surrogate pair would yield a malformed before-image in
  // PostgreSQL jsonb and change bytes on UTF-8 encoding a replacement.
  const splitsCharacter = (offset: number) => offset > 0 && offset < text.length
    && /[\uDC00-\uDFFF]/u.test(text[offset]);
  const items: Located[] = [];
  const unavailable: string[] = [];
  for (const provider of providers.values()) {
    const { kind } = provider;
    const offset = items.length;
    try {
      if (!provider.supports(path)) continue;
      for (const { object_id, start, end } of provider.locate(path, text)) {
        if (typeof object_id !== 'string' || !object_id || object_id.length > 1024 || !validTaskJson(object_id)
          || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end > text.length
          || splitsCharacter(start) || splitsCharacter(end)) {
          throw new Error('Invalid object');
        }
        items.push({ kind, object_id, start, end });
        if (items.length > 10000) throw new Error('Too many objects');
      }
    } catch {
      items.length = offset;
      unavailable.push(kind);
    }
  }
  const byId = new Map<string,Located[]>();
  for (const item of items) {
    const id = item.kind + ':' + item.object_id;
    const matches = byId.get(id);
    if (matches) matches.push(item);
    else byId.set(id, [item]);
  }
  const lookup = ({ kind, object_id }: Pick<Located, 'kind' | 'object_id'>) =>
    byId.get(kind + ':' + object_id) ?? [];
  function resolve(target: Pick<Located, 'kind' | 'object_id'>) {
    const matches = lookup(target);
    if (matches.length !== 1) throw new HttpError(409, 'ambiguous_object', '无法唯一定位编辑对象，请重新确认');
    return matches[0];
  }
  return { items, unavailable, lookup, resolve };
}
