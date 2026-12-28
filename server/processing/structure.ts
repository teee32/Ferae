import { selectedProcessor } from './context.js';
import { processingWorker, type PreparedInput } from './client.js';
import { measure } from './diagnostics.js';
import { createUtf16Pool, readArtifactRows, type StringRef } from './artifacts.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { bindStructure, type StructureBlock, type StructureRange, type StructureNode } from '../research/structure.js';
import { blockId } from '../research/text.js';
import { HttpError } from '../errors.js';
const group = (locator: StructureBlock['locator']) => `${locator.type}:${locator.path ?? locator.href ?? ''}`;
const invalid = () => new HttpError(502, 'processing_output_invalid', '结构处理结果无效');
interface TextEntry { group: string; start: number; end: number; text: string; index: number; kind: 'range' | 'block' }

/** Pool exact UTF-16 slices once; nested chapter/element quotes share their bytes. */
async function structureInput(directory: string, ranges: StructureRange[], blocks: StructureBlock[], signal: AbortSignal, inline: boolean): Promise<PreparedInput> {
  if (ranges.length > 100_000 || blocks.length > 100_000) throw new HttpError(413, 'structure_limit', '文档结构节点超过处理限制');
  const pooled = measure('bind_structure_artifacts_v1', 'strings');
  const pool = await createUtf16Pool(directory, undefined, signal, inline);
  try {
    const quotes = new Array<StringRef>(ranges.length); const texts = new Array<StringRef>(blocks.length);
    const entries: TextEntry[] = [
      ...ranges.map((r, index) => ({ group: group(r.locator), start: r.locator.start!, end: r.locator.end!, text: r.locator.quote, index, kind: 'range' as const })),
      ...blocks.map((b, index) => ({ group: group(b.locator), start: b.locator.start!, end: b.locator.end!, text: b.text, index, kind: 'block' as const })),
    ];
    for (const entry of entries) if (!Number.isSafeInteger(entry.start) || !Number.isSafeInteger(entry.end) || entry.start < 0 || entry.end < entry.start || entry.end - entry.start !== entry.text.length) throw new HttpError(409, 'structure_source_mismatch', '结构与现有原文索引不一致');
    entries.sort((a, b) => a.group < b.group ? -1 : a.group > b.group ? 1 : a.start - b.start || b.end - a.end);
    let cover: { entry: TextEntry; reference: StringRef } | undefined;
    for (let index = 0; index < entries.length; index++) {
      signal?.throwIfAborted(); if (index % 128 === 0) await yieldTurn(undefined, { signal });
      const entry = entries[index]!; let reference: StringRef;
      if (cover && entry.group === cover.entry.group && entry.end <= cover.entry.end && entry.text === cover.entry.text.slice(entry.start - cover.entry.start, entry.end - cover.entry.start)) {
        reference = { offset: cover.reference.offset + (entry.start - cover.entry.start) * 2, length: entry.text.length };
      } else {
        reference = await pool.append(entry.text);
        // Inconsistent overlapping quotes stay separate. The kernel must compare
        // their actual bytes and preserve the legacy mismatch/whitespace rules.
        if (!cover || entry.group !== cover.entry.group || entry.end > cover.entry.end) cover = { entry, reference };
      }
      (entry.kind === 'range' ? quotes : texts)[entry.index] = reference;
    }
    const rangeRows = [];
    for (let index = 0; index < ranges.length; index++) {
      signal?.throwIfAborted(); if (index % 128 === 0) await yieldTurn(undefined, { signal });
      const r = ranges[index]!;
      rangeRows.push({ key: await pool.append(r.key), parent: r.parent === null ? null : await pool.append(r.parent), group: await pool.append(group(r.locator)), start: r.locator.start, end: r.locator.end, quote: quotes[index]! });
    }
    const blockRows = [];
    for (let index = 0; index < blocks.length; index++) {
      signal?.throwIfAborted(); if (index % 128 === 0) await yieldTurn(undefined, { signal });
      const b = blocks[index]!;
      blockRows.push({ id: await pool.append(b.id), group: await pool.append(group(b.locator)), start: b.locator.start, end: b.locator.end, text: texts[index]! });
    }
    const { artifact, data } = await pool.finishInput();
    pooled?.({ bytes: artifact.bytes, files: data ? 0 : 1, inline: Boolean(data) });
    const serialized = measure('bind_structure_artifacts_v1', 'manifest');
    const manifest = Buffer.from(JSON.stringify({ strings: artifact, ranges: rangeRows, blocks: blockRows }));
    serialized?.({ bytes: manifest.length });
    return { manifest, strings: data, inlineRows: true };
  } finally { await pool.close(); }
}

export async function bindSourceStructure(revisionId: string, ranges: StructureRange[], blocks: StructureBlock[], signal?: AbortSignal): Promise<StructureNode[]> {
  if (selectedProcessor('structure') === 'legacy') return bindStructure(revisionId, ranges, blocks);
  return processingWorker().runPrepared('bind_structure_artifacts_v1', (directory, taskSignal, inline) => structureInput(directory, ranges, blocks, taskSignal, inline), async (results, directory, taskSignal, inlineRows) => {
    const ids = new Map(ranges.map(r => [r.key, blockId(revisionId, 0, r.key)]));
    const nodes: StructureNode[] = [];
    // At most 100,000 indexed spans: even safe-integer decimal offsets plus
    // fixed JSON keys fit below 16 MiB. This is independent of wire-frame size.
    for await (const value of readArtifactRows(results, directory, { maxRecords: 100_000, maxRowBytes: 16 * 1024 * 1024, inlineRows }, taskSignal)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
      const found = value as { range_index?: unknown; depth?: unknown; block_spans?: unknown };
      const r = ranges[nodes.length];
      if (!r || found.range_index !== nodes.length || !Number.isSafeInteger(found.depth) || (found.depth as number) < 0 || (found.depth as number) >= ranges.length || !Array.isArray(found.block_spans) || found.block_spans.length > blocks.length) throw invalid();
      let covered = r.locator.start!;
      const spans: StructureNode['block_spans'] = [];
      for (const value of found.block_spans) {
        if (spans.length && spans.length % 256 === 0) await yieldTurn(undefined, { signal: taskSignal });
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
        const span = value as { block_index: number; start: number; end: number };
        const block = Number.isSafeInteger(span.block_index) && span.block_index >= 0 ? blocks[span.block_index] : undefined;
        if (!block || group(block.locator) !== group(r.locator) || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end) || span.start < 0 || span.end <= span.start || span.end > block.text.length || block.locator.start === undefined) throw new HttpError(502, 'processing_output_invalid', '结构返回了无效原文区间');
        const start = block.locator.start + span.start; const end = block.locator.start + span.end;
        if (start < covered || end > r.locator.end! || r.locator.quote.slice(covered - r.locator.start!, start - r.locator.start!).trim() || block.text.slice(span.start, span.end) !== r.locator.quote.slice(start - r.locator.start!, end - r.locator.start!)) throw new HttpError(502, 'processing_output_invalid', '结构返回区间与原文不一致');
        covered = end; spans.push({ source_block_id: block.id, start: span.start, end: span.end });
      }
      if (r.locator.quote.slice(covered - r.locator.start!).trim()) throw new HttpError(502, 'processing_output_invalid', '结构返回区间不完整');
      nodes.push({ id: ids.get(r.key)!, parent_id: r.parent ? ids.get(r.parent) ?? null : null, kind: r.kind, title: r.title, depth: found.depth as number,
        locator: { ...r.locator, quote: r.locator.quote.slice(0, 512), revision_id: revisionId }, block_spans: spans });
    }
    if (nodes.length !== ranges.length) throw new HttpError(502, 'processing_output_invalid', '结构处理结果不完整');
    return nodes;
  }, signal).catch((error: unknown) => {
    if (error instanceof HttpError && error.code === 'structure_source_mismatch') throw new HttpError(409, error.code, '结构与现有原文索引不一致，未替换已有结构');
    throw error;
  });
}
