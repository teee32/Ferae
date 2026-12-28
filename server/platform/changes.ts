import { diffArrays } from 'diff';
import { HttpError } from '../errors.js';
import { digest } from '../research/text.js';

export interface ProtectedRange { start: number; end: number }
interface Change { offset: number; deleted: string[]; inserted: string[] }
export const editBlocked = () => new HttpError(409, 'edit_blocked', '存在受保护或已发生冲突的修改，请重新审阅');

// Preserve exact CRLF, BOM, whitespace and the presence of the last newline.
export const lines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];

function changes(before: string[], after: string[]): Change[] {
  const result: Change[] = [];
  const diff = diffArrays(before, after, { timeout: 100, maxEditLength: 2048 });
  if (!diff) throw new HttpError(422, 'diff_limit', '差异过大，请拆分修改');
  let offset = 0;
  let current: Change | undefined;
  for (const chunk of diff) {
    if (!chunk.added && !chunk.removed) {
      offset += chunk.count;
      current = undefined;
      continue;
    }
    if (!current) {
      current = { offset, deleted: [], inserted: [] };
      result.push(current);
    }
    if (chunk.added) current.inserted = chunk.value;
    else {
      current.deleted = chunk.value;
      offset += chunk.count;
    }
  }
  if (result.length > 256) throw new HttpError(422, 'diff_limit', '一份提案最多包含 256 组差异');
  return result;
}

function overlaps(a: Change, start: number, end: number) {
  if (a.deleted.length === 0 && start === end) return a.offset === start;
  return a.offset < end && a.offset + a.deleted.length > start;
}

// Map an original range onto the new head only when no edited line is involved.
// Concurrent inserts at the same position also need an explicit resolution.
function translate(start: number, end: number, edits: Change[]): number | null {
  let shift = 0;
  for (const edit of edits) {
    if (overlaps(edit, start, end)) return null;
    if (edit.offset + edit.deleted.length <= start) shift += edit.inserted.length - edit.deleted.length;
  }
  return start + shift;
}

export function moveProtection(ranges: ProtectedRange[], original: string, current: string) {
  if (original === current) return ranges;
  const before = lines(original), after = lines(current);
  let edits: Change[];
  try {
    edits = changes(before, after);
  } catch (error) {
    // A manual save can be far larger than a reviewable proposal. Keep
    // delegated edits blocked, but let a manager select fresh anchors.
    if (error instanceof HttpError && error.code === 'diff_limit') return null;
    throw error;
  }
  const mapped: ProtectedRange[] = [];
  for (const { start, end } of ranges) {
    const offset = translate(start - 1, end, edits);
    const anchor = before.slice(start - 1, end).join('');
    // Ambiguous anchors require the manager to reselect the protected range.
    if (offset === null || !anchor || current.indexOf(anchor) !== current.lastIndexOf(anchor) ||
        original.indexOf(anchor) !== original.lastIndexOf(anchor) ||
        after.slice(offset, offset + end - start + 1).join('') !== anchor) return null;
    mapped.push({ start: offset + 1, end: offset + end - start + 1 });
  }
  return mapped;
}

export function reviewChanges(base: string, candidate: string, head: string, ranges: ProtectedRange[] | null) {
  const original = lines(base), latest = lines(head);
  const concurrent = base === head ? [] : changes(original, latest);
  const edits = changes(original, lines(candidate)).map(change => {
    const offset = translate(change.offset, change.offset + change.deleted.length, concurrent);
    const blocked = ranges === null || (offset !== null && ranges.some(range =>
      overlaps({ ...change, offset }, range.start - 1, range.end)));
    const id = digest(JSON.stringify([change.offset, change.deleted, change.inserted]));
    const reason = blocked ? 'protected' : offset === null ? 'conflict' : null;
    return { id, offset, change, reason };
  });
  return {
    groups: edits.map(({ id, change, reason }) => ({
      id, at: change.offset + 1, before: change.deleted.join(''), after: change.inserted.join(''), reason,
    })),
    accept(ids: string[]) {
      const requested = new Set(ids);
      const selected = edits.filter(edit => requested.has(edit.id));
      if (!ids.length || selected.length !== ids.length || selected.some(edit => edit.reason)) throw editBlocked();
      const merged = latest.slice();
      for (const { offset, change } of selected.reverse()) {
        if (offset === null || merged.slice(offset, offset + change.deleted.length).join('') !== change.deleted.join('')) {
          throw editBlocked();
        }
        merged.splice(offset, change.deleted.length, ...change.inserted);
      }
      return merged.join('');
    },
  };
}
