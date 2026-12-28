import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { HttpError } from '../errors.js';
import { readArchive, safeArchivePath } from './sources.js';
import { splitText } from './text.js';
import type { ParsedBlock } from './types.js';
import type { StructureRange } from './structure.js';

type OrderedNode = Record<string, unknown>;
interface TextRun { start: number; end: number; cfi: string }
const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, trimValues: false, parseTagValue: false, processEntities: true, htmlEntities: true });

function nodes(value: unknown): OrderedNode[] {
  return Array.isArray(value) ? value.filter((item): item is OrderedNode => typeof item === 'object' && item !== null) : [];
}

function name(node: OrderedNode): string {
  return Object.keys(node).find((key) => !key.startsWith(':') && !key.startsWith('?')) ?? '';
}

function localName(value: string): string { return value.split(':').at(-1) ?? value; }
function attributes(node: OrderedNode): Record<string, unknown> {
  const value = node[':@'];
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function find(tree: OrderedNode[], tag: string): OrderedNode[] {
  const result: OrderedNode[] = [];
  for (const node of tree) {
    const key = name(node);
    if (localName(key) === tag) result.push(node);
    result.push(...find(nodes(node[key]), tag));
  }
  return result;
}

function textContent(tree: OrderedNode[]): string {
  return tree.map((node) => typeof node['#text'] === 'string' ? node['#text'] : textContent(nodes(node[name(node)]))).join('');
}

function sectionText(html: OrderedNode[], captureStructure: boolean): { text: string; runs: TextRun[]; ranges: { start: number; end: number; tag: string; id?: string }[] } {
  let text = '';
  const runs: TextRun[] = [];
  const ranges: { start: number; end: number; tag: string; id?: string }[] = [];
  const walk = (children: OrderedNode[], parent: string, enabled: boolean): void => {
    let elements = 0;
    for (const node of children) {
      const tag = name(node);
      if (tag === '#text') {
        if (enabled && typeof node[tag] === 'string') {
          const value = node[tag];
          runs.push({ start: text.length, end: text.length + value.length, cfi: `${parent}/${elements * 2 + 1}` });
          text += value;
        }
        continue;
      }
      if (tag.startsWith('#') || tag.startsWith('?') || !tag) continue;
      elements += 1;
      const local = localName(tag);
      const childPath = `${parent}/${elements * 2}`;
      const visible = (enabled || local === 'body') && !['head', 'script', 'style'].includes(local);
      const start = text.length;
      walk(nodes(node[tag]), childPath, visible);
      const id = attributes(node)['@_id'];
      if (captureStructure && visible && ((/^(h[1-6]|p|li|pre|table)$/u.test(local) && text.length > start) || typeof id === 'string')) {
        ranges.push({ start, end: text.length, tag: local, ...(typeof id === 'string' ? { id } : {}) });
      }
      if (visible && ['p', 'div', 'section', 'li', 'br', 'h1', 'h2', 'h3'].includes(local)) text += '\n';
    }
  };
  const root = find(html, 'html')[0];
  walk(root ? nodes(root[name(root)]) : html, '', !root);
  return { text, runs, ranges: ranges.sort((a, b) => a.start - b.start || b.end - a.end) };
}

interface NavigationEntry { key: string; parent: string | null; title: string }
function navigationEntries(tree: OrderedNode[], base: string, ncx: boolean): NavigationEntry[] {
  const entries: NavigationEntry[] = [];
  const walk = (children: OrderedNode[], parent: string | null): void => {
    for (const node of children) {
      const tag = name(node); const local = localName(tag); const content = nodes(node[tag]);
      if (local === (ncx ? 'navPoint' : 'li')) {
        const link = find(content, ncx ? 'content' : 'a')[0];
        const href = link && attributes(link)[ncx ? '@_src' : '@_href'];
        let next = parent;
        if (typeof href === 'string' && !/^[a-z]+:/iu.test(href)) {
          const [file, anchor] = href.split('#');
          const key = safeArchivePath(path.posix.join(base, decodeURIComponent(file ?? ''))) + (anchor ? `#${decodeURIComponent(anchor)}` : '');
          const label = ncx ? find(content, 'navLabel')[0] : link;
          entries.push({ key, parent, title: label ? textContent(nodes(label[name(label)])).trim() : '' });
          next = key;
        }
        walk(content.filter(child => localName(name(child)) === (ncx ? 'navPoint' : 'ol')), next);
      } else walk(content, parent);
    }
  };
  const toc = ncx ? find(tree, 'navMap')[0] : find(tree, 'nav').find(node => attributes(node)['@_epub:type'] === 'toc') ?? find(tree, 'nav')[0];
  if (toc) walk(nodes(toc[name(toc)]), null);
  return entries;
}

/** Extract EPUB source ranges and native CFIs in spine order. */
export function parseEpub(data: Uint8Array, structure?: StructureRange[]): ParsedBlock[] {
  const files = readArchive(data, 256 * 1024 * 1024);
  const container = files['META-INF/container.xml'];
  if (!container) throw new HttpError(422, 'epub_container', 'EPUB 缺少 container.xml');
  const root = find(nodes(parser.parse(new TextDecoder().decode(container))), 'rootfile')[0];
  const rootPath = root ? attributes(root)['@_full-path'] : undefined;
  if (typeof rootPath !== 'string') throw new HttpError(422, 'epub_package', 'EPUB 缺少 package 路径');
  const packagePath = safeArchivePath(rootPath);
  const packageBytes = files[packagePath];
  if (!packageBytes) throw new HttpError(422, 'epub_package', 'EPUB package 文件不存在');
  const tree = nodes(parser.parse(new TextDecoder().decode(packageBytes)));
  const manifest = new Map<string, string>();
  let navigationPath: string | undefined; let ncxPath: string | undefined;
  for (const item of find(tree, 'item')) {
    const attr = attributes(item);
    if (typeof attr['@_id'] === 'string' && typeof attr['@_href'] === 'string') manifest.set(attr['@_id'], attr['@_href']);
    if (typeof attr['@_href'] === 'string') {
      if (String(attr['@_properties'] ?? '').split(/\s/u).includes('nav')) navigationPath = attr['@_href'];
      if (attr['@_media-type'] === 'application/x-dtbncx+xml') ncxPath = attr['@_href'];
    }
  }
  const navigation = new Map<string, NavigationEntry>();
  if (structure && (navigationPath || ncxPath)) {
    const navPath = safeArchivePath(path.posix.join(path.posix.dirname(packagePath), navigationPath ?? ncxPath!));
    const bytes = files[navPath];
    if (bytes) for (const entry of navigationEntries(nodes(parser.parse(new TextDecoder().decode(bytes))), path.posix.dirname(navPath), !navigationPath)) navigation.set(entry.key, entry);
  }
  const blocks: ParsedBlock[] = [];
  const spine = find(tree, 'itemref');
  if (!spine.length) throw new HttpError(422, 'epub_spine', 'EPUB 缺少阅读顺序，无法建立完整索引');
  for (let index = 0; index < spine.length; index += 1) {
    const item = spine[index];
    if (!item) continue;
    const id = attributes(item)['@_idref'];
    const href = typeof id === 'string' ? manifest.get(id) : undefined;
    if (!href) throw new HttpError(422, 'epub_spine', 'EPUB 阅读顺序引用了不存在的章节');
    const clean = safeArchivePath(path.posix.join(path.posix.dirname(packagePath), decodeURIComponent(href.split('#')[0] ?? href)));
    const bytes = files[clean];
    if (!bytes) throw new HttpError(422, 'epub_chapter', 'EPUB 缺少章节文件，无法建立完整索引');
    const html = nodes(parser.parse(new TextDecoder().decode(bytes)));
    const heading = textContent(nodes(find(html, 'title')[0]?.['title'])).trim() || href;
    const section = sectionText(html, Boolean(structure));
    if (structure && section.text.trim()) {
      const cfiAt = (offset: number): string | undefined => {
        let low = 0; let high = section.runs.length;
        while (low < high) { const mid = (low + high) >>> 1; if (section.runs[mid]!.end <= offset) low = mid + 1; else high = mid; }
        const run = section.runs[low];
        if (run && run.start > offset) return undefined;
        return run ? `epubcfi(/6/${(index + 1) * 2}!${run.cfi}:${offset - run.start})` : undefined;
      };
      const chapterNav = navigation.get(clean);
      structure.push({ key: clean, parent: chapterNav?.parent ?? null, kind: 'chapter', title: chapterNav?.title || heading, depth: 0,
        locator: { type: 'epub', href: clean, start: 0, end: section.text.length, quote: section.text, cfi: cfiAt(0) } });
      const headings: { depth: number; key: string }[] = [];
      const ends: number[] = []; let nextEnd = section.text.length;
      const contentEnds = new Map<number, number>();
      for (const range of section.ranges) if (range.end > range.start) contentEnds.set(range.start, Math.min(contentEnds.get(range.start) ?? Infinity, range.end));
      for (let i = section.ranges.length - 1; i >= 0; i--) {
        const range = section.ranges[i]!;
        nextEnd = contentEnds.get(range.start) ?? nextEnd;
        ends[i] = range.end > range.start ? range.end : nextEnd;
      }
      for (const [rangeIndex, range] of section.ranges.entries()) {
        const level = /^h[1-6]$/u.test(range.tag) ? Number(range.tag[1]) : null;
        if (level) while (headings.length && headings.at(-1)!.depth >= level) headings.pop();
        const key = range.id ? `${clean}#${range.id}` : `${clean}:${range.start}:${range.tag}`;
        const nav = navigation.get(key);
        if (!nav && !/^(h[1-6]|p|li|pre|table)$/u.test(range.tag)) continue;
        // Empty <a id> markers name the next source range. Navigation also
        // commonly targets a section/div or a paragraph instead of a heading.
        const end = ends[rangeIndex]!;
        structure.push({ key, parent: nav ? nav.parent ?? clean : headings.at(-1)?.key ?? clean,
          kind: level || nav ? 'section' : range.tag, title: nav?.title || section.text.slice(range.start, end).slice(0, 250), depth: headings.length + 1,
          locator: { type: 'epub', href: clean, cfi: cfiAt(range.start), start: range.start, end, quote: section.text.slice(range.start, end) } });
        if (level) headings.push({ depth: level, key });
      }
    }
    for (const part of splitText(section.text)) {
      const run = section.runs.find((candidate) => candidate.end > part.start && candidate.start <= part.start);
      const cfi = run ? `epubcfi(/6/${(index + 1) * 2}!${run.cfi}:${part.start - run.start})` : undefined;
      blocks.push({ text: part.text, heading, locator: { type: 'epub', href: clean, ...(cfi ? { cfi } : {}), start: part.start, end: part.end, quote: part.text } });
    }
  }
  return blocks;
}
