import { z } from 'zod';
import { HttpError } from '../errors.js';
import { validTaskJson } from '../research/task-json.js';
import { catalog, type Located } from './objects.js';

export interface EditSource {
  files: Record<string, Uint8Array>;
  inspect(path: string): { text: string; objects: ReturnType<typeof catalog> };
}

const name = z.string().min(1).max(1024);
export const target = z.strictObject({ path: name, kind: name.max(64), object_id: name });
export const groupId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u);
export const groupsSchema = z.array(z.strictObject({
  id: groupId,
  changes: z.array(target.extend({ replacement: z.string().max(2000000) })).min(1).max(64),
})).min(1).max(16).refine(groups => new Set(groups.map(g => g.id)).size === groups.length
  && groups.flatMap(g => g.changes).length <= 64 && validTaskJson(groups));
export type Groups = z.infer<typeof groupsSchema>;
export type Target = z.infer<typeof target>;
export type Boundary = Target & {
  id: string; revision_id: string; job_id: string | null;
  anchor: { start: number; end: number; excerpt: string };
};

export function locateBoundary(source: EditSource, boundary: Boundary) {
  let matches: Located[] = [];
  try {
    matches = source.inspect(boundary.path).objects.lookup(boundary);
  } catch (error) {
    // A human upload can remove, rename or change the encoding of an entry.
    if (!(error instanceof HttpError)) throw error;
  }
  return { ...boundary, status: matches.length === 1 ? 'protected' : 'needs_confirmation',
    locations: matches.map(({ start, end }) => ({ start, end })) };
}

type Change = Target & Located & { before: string; replacement: string };
export type Resolved = { id: string; changes: Change[] };

export function resolveGroups(source: EditSource, groups: Groups): Resolved[] {
  const spans = new Map<string, Located[]>();
  return groups.map(group => ({
    id: group.id,
    changes: group.changes.map(change => {
      const { text, objects } = source.inspect(change.path);
      const span = objects.resolve(change);
      const others = spans.get(change.path) ?? [];
      if (others.some(other => other.start === span.start || (other.start < span.end && span.start < other.end))) {
        throw new HttpError(400, 'overlapping_changes', '同一提案的修改范围不能重叠');
      }
      spans.set(change.path, [...others, span]);
      return { ...change, ...span, before: text.slice(span.start, span.end) };
    }),
  }));
}

// Reconstruct the actual candidate from immutable source bytes. No declared
// list of touched keys, ranges, permissions or prior approval is trusted.
export function evaluate(source: EditSource, groups: Resolved[], boundaries: Boundary[]) {
  const files = new Map<string,string>();
  const conflicts: Conflict[] = [];
  // A replacement upload may rename a file. Until the owner identifies it,
  // an automated edit cannot safely assume that the new path is unrelated.
  for (const { path, kind, object_id, id } of boundaries) {
    if (!Object.hasOwn(source.files, path)) {
      conflicts.push({ boundary_id: id, path, kind, object_id, reason: 'needs_confirmation' });
    }
  }
  const edits = groups.flatMap(group => group.changes);
  for (const path of new Set(edits.map(edit => edit.path))) {
    const { text, objects } = source.inspect(path);
    const changes = edits.filter(edit => edit.path === path).sort((a, b) => b.start - a.start);
    let result = text;
    for (const change of changes) result = result.slice(0, change.start) + change.replacement + result.slice(change.end);
    if (result === text) continue;
    files.set(path, result);
    conflicts.push(...replacementConflicts(path, text, result, boundaries, objects));
  }
  return { conflicts, files };
}

export interface Conflict {
  boundary_id: string | null;
  path: string;
  reason: 'protected' | 'needs_confirmation' | 'invalid_result';
  kind?: string;
  object_id?: string;
}

// A replacement must not rewrite the original paragraph and pass the guard
// by pasting an exact copy elsewhere. New prefixes may shift offsets, but
// surviving unique text anchors must not cross the protected one.
function crossedAnchors(before: ReturnType<typeof catalog>, after: ReturnType<typeof catalog>) {
  const anchors = before.items.filter(item => (item.kind === 'paragraph' || item.kind === 'chapter')
    && before.lookup(item).length === 1 && after.lookup(item).length === 1).sort((a, b) => a.start - b.start);
  const moved = new Set<Located>();
  let largest = -1;
  for (const item of anchors) {
    const pos = after.lookup(item)[0].start;
    if (pos < largest) moved.add(item);
    largest = Math.max(largest, pos);
  }
  let smallest = Infinity;
  for (const item of anchors.reverse()) {
    const pos = after.lookup(item)[0].start;
    if (pos > smallest) moved.add(item);
    smallest = Math.min(smallest, pos);
  }
  return moved;
}

// Shared by source proposals and whole-file publishers. The host must first
// check permissions and lock its current version plus the applicable rules.
export function replacementConflicts(path: string, text: string, result: string,
  boundaries: (Target & { id: string })[], objects = catalog(path, text)): Conflict[] {
  if (result === text) return [];
  if (Buffer.byteLength(result) > 2097152) return [{ boundary_id: null, path, reason: 'invalid_result' }];
  const conflicts: Conflict[] = [];
  const next = catalog(path, result);
  const moved = crossedAnchors(objects, next);
  for (const boundary of boundaries) {
    if (boundary.path !== path) continue;
    const { id: boundary_id, kind, object_id } = boundary;
    const before = objects.lookup(boundary);
    const after = next.lookup(boundary);
    if (before.length !== 1) {
      conflicts.push({ boundary_id, path, kind, object_id, reason: 'needs_confirmation' });
    } else if (after.length !== 1 || moved.has(before[0]) || text.slice(before[0].start, before[0].end) !== result.slice(after[0].start, after[0].end)) {
      conflicts.push({ boundary_id, path, kind, object_id, reason: 'protected' });
    }
  }
  if (next.unavailable.length) conflicts.push({ boundary_id: null, path, reason: 'invalid_result' });
  return conflicts;
}
