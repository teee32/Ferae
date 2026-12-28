import { createHash } from 'node:crypto';

/** Normalize search input without changing source offsets. */
export function normalizeSearch(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase('und').replace(/\s+/gu, ' ').trim();
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function words(normalized: string): string[] {
  const result: string[] = [];
  for (const part of segmenter.segment(normalized)) {
    if (part.isWordLike) result.push(part.segment);
  }
  return result;
}

/** Split CJK and Latin words consistently for PostgreSQL simple FTS. */
export function tokenize(text: string): string[] {
  return words(normalizeSearch(text));
}

/** Prepare substring and full-text fields in one normalization pass. */
export function prepareSearchText(text: string): { normalized: string; terms: string } {
  const normalized = normalizeSearch(text);
  return { normalized, terms: words(normalized).join(' ') };
}

/** Produce a stable digest for source or derived content. */
export function digest(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Canonicalize JSON object keys while retaining ordered arrays and actual values. */
export function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, normalize(entry)]));
    return item;
  };
  return JSON.stringify(normalize(value)) ?? 'null';
}

/** Content-addressed UUID makes a repeated parse idempotent. */
export function blockId(revisionId: string, ordinal: number, text: string): string {
  const hex = digest(`${revisionId}:${ordinal}:${text}`).slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = 'a';
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

/** Retain offsets while splitting long text into bounded evidence blocks. */
export function splitText(text: string, maximum = 1800): { text: string; start: number; end: number }[] {
  const result: { text: string; start: number; end: number }[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maximum, text.length);
    if (end < text.length) {
      // Earlier chunks cannot supply an eligible boundary. Keep the two-character
      // lookahead so a '. ' starting exactly at end retains its original behavior.
      const window = text.slice(start, end + 2);
      const limit = end - start;
      const boundary = Math.max(window.lastIndexOf('\n', limit), window.lastIndexOf('。', limit), window.lastIndexOf('. ', limit));
      if (boundary > maximum / 2) end = start + boundary + 1;
    }
    const raw = text.slice(start, end);
    const leading = raw.length - raw.trimStart().length;
    const trailing = raw.length - raw.trimEnd().length;
    if (raw.trim()) result.push({ text: raw.trim(), start: start + leading, end: end - trailing });
    start = end;
  }
  return result;
}

/** Escape literal LIKE wildcards. SQL values must still use parameters. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/gu, '\\$&')}%`;
}
