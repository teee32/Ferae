import { jsonRequest } from '../../api.js';
import type { Annotation, Locator, Selection } from './types.js';

export interface AnnotationDraft {
  selection: Selection | null;
  editing: Annotation | null;
  note: string;
  color: string;
}

export function editDraft(editing: Annotation | null, color = '#ffdf76'): AnnotationDraft {
  return { selection: null, editing, note: editing?.note ?? '', color: editing?.color || color };
}

// PDF and EPUB reflow can move an anchor or rectangles without changing the selected passage.
const identityKeys = ['type', 'revision_id', 'cfi', 'href', 'page', 'start_line', 'end_line', 'start', 'end', 'path'] as const;
function sameSelection(previous: Selection | null, selection: Selection | null) {
  if (!previous || !selection) return previous === selection;
  return previous.quote === selection.quote && previous.prefix === selection.prefix && previous.suffix === selection.suffix
    && identityKeys.every(key => previous.locator[key] === selection.locator[key]);
}

export function selectDraft(draft: AnnotationDraft, selection: Selection): AnnotationDraft {
  return { selection, editing: null, note: sameSelection(draft.selection, selection) ? draft.note : '', color: draft.color };
}

export function sameDraftTarget(a: AnnotationDraft, b: AnnotationDraft) {
  return a.editing === b.editing && sameSelection(a.selection, b.selection);
}

// A confirmed deletion applies to the whole document, even across revision changes.
export function deletedDraftAction(sent: AnnotationDraft, latest: AnnotationDraft, deletedId: string) {
  if (latest.editing?.id !== deletedId) return 'ignore';
  return sent.editing === latest.editing && sent.note === latest.note && sent.color === latest.color
    ? 'dismiss' : 'conflict';
}

/** A late success may close its own draft, but must leave newer input editable at the saved version. */
export function remainingDraft(sent: AnnotationDraft, latest: AnnotationDraft, saved: Annotation): AnnotationDraft | null {
  if (!sameDraftTarget(sent, latest)) return latest;
  if (sent.note === latest.note && sent.color === latest.color) return null;
  return { ...latest, editing: saved, selection: null };
}

export function filteredAnnotations(items: Annotation[], revisionId: string, allVersions: boolean, kind: string, query: string) {
  const needle = query.toLocaleLowerCase();
  return items.filter(item => !item.deleted_at && (allVersions || item.revision_id === revisionId)
    && (!kind || item.analysis_snapshot?.action_kind === kind)
    && (!needle || `${item.quote ?? ''} ${item.note ?? ''} ${JSON.stringify(item.analysis_snapshot?.data ?? {})}`.toLocaleLowerCase().includes(needle)));
}

type Send = (path: string, request: RequestInit) => Promise<Annotation>;

/** One document owns its retry keys. Only a confirmed creation retires the matching body. */
export function annotationWriter(base: string, send: Send) {
  const keys = new Map<string, string>();
  return async ({ editing, selection, note, color }: AnnotationDraft, kind: Annotation['kind'], revisionId: string, fallback?: Locator) => {
    if (editing) {
      return send(`/annotations/${encodeURIComponent(editing.id)}`, jsonRequest('PATCH', { version: editing.version, note, color }));
    }
    const locator = selection?.locator ?? fallback;
    if (!locator) return;
    const body = JSON.stringify({ revision_id: locator.revision_id ?? revisionId, kind, quote: selection?.quote ?? '',
      note: kind === 'bookmark' ? '' : note, color, locator });
    const key = keys.get(body) ?? crypto.randomUUID();
    keys.set(body, key);
    const result = await send(`${base}/annotations`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key } });
    keys.delete(body);
    return result;
  };
}
