export type Locator = Record<string, unknown> & {
  type?: string; revision_id?: string; source_block_id?: string;
  page?: number; page_index?: number; rects?: number[][];
  cfi?: string; href?: string; quote?: string; start?: number; end?: number;
  path?: string; start_line?: number; end_line?: number;
};
export interface Revision {
  id: string; filename: string; mime: string; parse_status: string;
  error: string | null; created_at: string; byte_size: number;
}
export interface ReaderDocument {
  id: string; title: string; format: string; current_revision_id: string | null;
  revisions: Revision[];
}
export interface ReadingConflict { id: string; revision_id: string; locator: Locator; progress: number; base_version: number; created_at: string }
export interface ReadingPosition { revision_id: string; locator: Locator; progress: number; version: number; conflicts?: ReadingConflict[] }
export interface Annotation {
  id: string; revision_id: string; kind: 'bookmark' | 'highlight' | 'note';
  quote: string; note: string; color: string; locator: Locator; version: number;
  created_at: string; updated_at: string; deleted_at?: string | null;
  analysis_snapshot?: ReadingActionResult | null; stale?: boolean;
}
export interface SourceBlock { id: string; revision_id: string; ordinal: number; text: string; heading: string | null; locator: Locator }
export interface OutlineEntry { id: string; label: string; locator: Locator; depth: number }
export interface Selection { quote: string; locator: Locator; prefix?: string; suffix?: string; anchor?: { left: number; top: number; bottom: number } }
export interface ReadingActionResult {
  analysis_id?: string; action_kind: string; action_version: number; model: string;
  data: Record<string, unknown>;
  selection: Selection & { revision_id: string; source_fingerprint: string; context?: SourceBlock[]; spans?: { source_block_id: string; start: number; end: number }[] };
  evidence: { source_block_id: string; document_id: string; revision_id: string; quote: string; locator: Locator }[];
}
export interface NavigationTarget { locator: Locator; sequence: number; intent?: boolean }
export interface ViewerProps {
  url: string; revisionId: string; navigation: NavigationTarget | null;
  annotations: Annotation[];
  selectionActive?: boolean;
  // Restores and layout changes update the display without writing a new reading position.
  onLocation: (locator: Locator, progress: number, intent?: boolean) => void;
  // Called only after the actual text/page has rendered successfully.
  onReady?: (locator: Locator, progress: number) => void;
  onSelection: (selection: Selection) => void;
  onOutline: (outline: OutlineEntry[]) => void;
  onError: (message: string) => void;
}
export interface Analysis { id: string; kind: string; revision_id: string; result: unknown; created_at: string; stale?: boolean; visibility?: 'document' | 'private' }
export const readingActionLabels: Record<string, string> = { dictionary: '语境查词', translation: '选区翻译', sentence_analysis: '句子解析', passage_explanation: '段落解释', reading_brief: '片段阅读简报' };

export function fileUrl(documentId: string, revisionId: string): string {
  return `/api/v1/documents/${encodeURIComponent(documentId)}/file?revision_id=${encodeURIComponent(revisionId)}`;
}
export function locationLabel(locator: Locator): string {
  if (typeof locator.page === 'number') return `第 ${locator.page} 页`;
  if (typeof locator.start_line === 'number') return `${locator.path ? `${locator.path} · ` : ''}第 ${locator.start_line} 行`;
  if (typeof locator.href === 'string') {
    const href = locator.href.split('#')[0] ?? locator.href;
    // EPUB manifests may contain a literal % that is not an escape sequence.
    try { return decodeURIComponent(href); } catch { return href; }
  }
  return '阅读位置';
}
