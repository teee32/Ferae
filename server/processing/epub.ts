import { processingWorker } from './client.js';
import { readArtifactRows } from './artifacts.js';
import { selectedProcessor } from './context.js';
import { assertSourceFingerprint, expectedSourceFingerprint } from './source.js';
import { readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseEpub } from '../research/epub-parser.js';
import type { ParsedBlock } from '../research/types.js';
import type { StructureRange } from '../research/structure.js';
import { HttpError } from '../errors.js';
function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.utf16)) {
    const units = record.utf16 as unknown[];
    if (units.some(n => !Number.isInteger(n) || (n as number) < 0 || (n as number) > 65535)) throw new HttpError(502, 'processing_output_invalid', '字符范围无效');
    let text = ''; for (let i = 0; i < units.length; i += 8192) text += String.fromCharCode(...units.slice(i, i + 8192) as number[]);
    return text;
  }
  return Object.fromEntries(Object.entries(record).filter(([, v]) => v !== null).map(([key, val]) => [key, decode(val)]));
}
export async function parseEpubFile(path: string, signal?: AbortSignal, structure?: StructureRange[], revisionHash?: string): Promise<ParsedBlock[]> {
  if (selectedProcessor('epub') === 'legacy') {
    const bytes = await readFile(path);
    if (revisionHash !== undefined || (structure && selectedProcessor('structure') === 'rust')) assertSourceFingerprint(bytes, revisionHash);
    return parseEpub(bytes, structure);
  }
  // Jobs must check the revision recorded before execution, never bless whatever
  // bytes happen to be on disk now. Hashing a fresh source is only for direct
  // processor/benchmark calls which have no immutable revision identity.
  let sha256 = expectedSourceFingerprint(revisionHash);
  if (sha256 === undefined) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    sha256 = hash.digest('hex');
  }
  return processingWorker().runPrepared('epub_artifacts_v1', async () => Buffer.from(JSON.stringify({ path: resolve(path), sha256, capture_structure: Boolean(structure) })), async (results, directory, taskSignal) => {
  const blocks: ParsedBlock[] = [];
  for await (const item of readArtifactRows(results, directory, { maxRecords: 200_000, maxRowBytes: 64 * 1024 }, taskSignal)) {
    const row = decode(item) as Record<string, unknown>;
    const source = row.locator as Record<string, unknown> | undefined;
    if (!source || source.type !== 'epub' || typeof source.href !== 'string' || typeof source.quote !== 'string' || !Number.isSafeInteger(source.start) || !Number.isSafeInteger(source.end) || (source.start as number) < 0 || (source.end as number) < (source.start as number) || (source.end as number) - (source.start as number) !== source.quote.length || (source.cfi !== undefined && typeof source.cfi !== 'string')) throw new HttpError(502, 'processing_output_invalid', 'EPUB 定位结果无效');
    const href = source.href; const start = source.start as number; const end = source.end as number; const quote = source.quote; const cfi = source.cfi as string | undefined;
    if (row.type === 'range') {
      if (typeof row.key !== 'string' || (row.parent !== undefined && typeof row.parent !== 'string') || typeof row.kind !== 'string' || typeof row.title !== 'string' || !Number.isSafeInteger(row.depth)) throw new HttpError(502, 'processing_output_invalid', 'EPUB 结构结果无效');
      // Preserve legacy property order: JSON.stringify participates in fingerprints.
      const locator = row.kind === 'chapter' ? { type: 'epub' as const, href, start, end, quote, cfi } : { type: 'epub' as const, href, cfi, start, end, quote };
      structure?.push({ key: row.key, parent: row.parent as string | undefined ?? null, kind: row.kind, title: row.title, depth: row.depth as number, locator });
    } else if (row.type === 'block') {
      if (typeof row.text !== 'string' || row.text !== quote || typeof row.heading !== 'string') throw new HttpError(502, 'processing_output_invalid', 'EPUB 原文结果无效');
      blocks.push({ text: row.text, heading: row.heading, locator: { type: 'epub', href, ...(cfi ? { cfi } : {}), start, end, quote } });
    } else throw new HttpError(502, 'processing_output_invalid', 'EPUB 处理结果无效');
  }
  return blocks;
  }, signal);
}
