import type { Analysis, Locator, SourceBlock } from '../reader/types.js';

export const summaryKinds: Readonly<Record<string, string>> = {
  summary: '内容摘要', concepts: '概念与论证', thought_tree: '论证脉络', vibe: '综合分析',
};

export interface SummaryEntry { title: string; text: string; citations: string[] }
export interface SummarySection { title: string; entries: SummaryEntry[] }
export interface SummaryContent { text: string; citations: string[]; sections: SummarySection[] }
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (...values: unknown[]): string => values.find((value): value is string => typeof value === 'string' && value.trim().length > 0) ?? '';
const citations = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)))] : [];

/** Only display saved book-level results for the reader's immutable source revision. */
export function latestBookAnalyses(items: Analysis[], revisionId: string): Analysis[] {
  const byKind = new Map<string, Analysis>();
  for (const item of items) {
    if (item.revision_id !== revisionId || !Object.hasOwn(summaryKinds, item.kind)) continue;
    const previous = byKind.get(item.kind);
    if (!previous || Date.parse(item.created_at) > Date.parse(previous.created_at)) byKind.set(item.kind, item);
  }
  return Object.keys(summaryKinds).flatMap(kind => { const item = byKind.get(kind); return item ? [item] : []; });
}

/** Preserve generated text as text. Unknown structures never become invented summaries. */
export function summaryContent(result: unknown): SummaryContent {
  if (typeof result === 'string') return { text: result, citations: [], sections: [] };
  const data = record(result);
  if (!data) return { text: '', citations: [], sections: [] };
  const sectionNames: Record<string, string> = { sections: '章节要点', concepts: '概念', arguments: '论证', findings: '发现', questions: '待解决问题', terms: '术语', nodes: '论证脉络' };
  const sections = Object.entries(sectionNames).flatMap(([key, title]) => {
    const values = data[key];
    if (!Array.isArray(values)) return [];
    const entries = values.flatMap(value => {
      if (typeof value === 'string') return [{ title: '', text: value, citations: [] }];
      const item = record(value);
      if (!item) return [];
      const entry = { title: text(item.title, item.name, item.term, item.label), text: text(item.summary, item.description, item.definition, item.text, item.question), citations: citations(item.source_block_ids) };
      return entry.title || entry.text ? [entry] : [];
    });
    return entries.length ? [{ title, entries }] : [];
  });
  return { text: text(data.summary, data.text, data.content), citations: citations(data.source_block_ids), sections };
}

/** Resolve the requested citation against the current permission-checked source response. */
export function summaryCitation(blocks: SourceBlock[], id: string, revisionId: string): Locator | null {
  const block = blocks.find(candidate => candidate.id === id && candidate.revision_id === revisionId);
  if (!block) return null;
  return { ...block.locator, revision_id: block.locator.revision_id ?? revisionId, source_revision_id: revisionId, source_block_id: id, quote: block.text };
}
