import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { catalog } from './objects.js';
import { replacementConflicts } from './policy.js';

// Structural port for the separate workbench process. Use its authenticated
// workspace, revision IDs and transaction. Never copy bytes into Reading.
interface Space {
  id: string;
  grantId: string;
  store: { db: DatabaseSync; atomic<T>(run: () => T): T };
  authorize(): void;
  heads(): Record<string,string>;
  revision(id: string): { name: string; artifactId: string; parent: string | null; task: string | null; origin: string; independentParagraphs?: boolean };
  read(id: string): Buffer;
  task(id: string): { status: string; pins: Record<string, string> };
}
type Fault = new (code: string, status?: number) => Error;
const uuid = z.uuid();
const identity = { kind: z.string().min(1).max(64), object_id: z.string().min(1).max(1024) };
const span = { start: z.int(), end: z.int() };
const protect = z.strictObject({ revision_id: uuid, ...identity, job_id: uuid.optional(), id: uuid.optional() });
const selection = z.array(z.string().min(1).max(1024)).min(1).max(64);
export const editSchemas = {
  Protect: protect,
  BoundaryId: z.object({ id: uuid }),
  EditContext: z.object({
    revision_id: uuid, artifactId: uuid, path: z.string(),
    objects: z.array(z.object({ ...identity, ...span })),
    boundaries: z.array(z.object({ ...identity, id: uuid, job_id: uuid.nullable(), revision_id: uuid,
      status: z.enum(['protected','needs_confirmation']), locations: z.array(z.object(span)) })),
  }),
  EditReview: z.strictObject({ choice: uuid.nullable(), groups: selection.optional() }),
  EditDiff: z.object({ revision_id: uuid, stale: z.boolean(), groups: z.array(z.object({
    id: z.string(), before: z.string(), replacement: z.string(), ...span,
    conflicts: z.array(z.object({ boundary_id: uuid.nullable(), reason: z.string(), path: z.string() })),
  })) }),
};

export function installWorkbenchEdits(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS edit_boundaries (
    id TEXT PRIMARY KEY, space TEXT NOT NULL, artifact TEXT NOT NULL,
    revision_id TEXT NOT NULL, kind TEXT NOT NULL, object_id TEXT NOT NULL, job_id TEXT
  );
  CREATE INDEX IF NOT EXISTS edit_space ON edit_boundaries(space,artifact);`);
}

interface Rule {
  id: string; kind: string; object_id: string; job_id: string | null; revision_id: string;
}

export function workbenchEdits(space: Space, Fault: Fault) {
  const { db } = space.store;
  function rules(artifact: string, job?: string | null) {
    return db.prepare(`SELECT id,kind,object_id,revision_id,job_id FROM edit_boundaries
      WHERE space=? AND artifact=? AND (? OR job_id IS NULL OR job_id=?) ORDER BY rowid`)
      .all(space.id, artifact, Number(job === undefined), job ?? null) as unknown as Rule[];
  }
  function decode(bytes: Buffer) {
    if (bytes.length > 2097152) throw new Fault('source_too_large', 413);
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new Fault('source_encoding', 409); }
  }
  function opaque(bytes: Buffer) {
    return bytes.length > 2097152 || bytes.includes(0) || !isUtf8(bytes);
  }
  function context(id: string, job?: string) {
    space.authorize();
    const { name, artifactId } = space.revision(id);
    const bytes = space.read(id);
    // A user must still be able to lock a large or binary file and remove a
    // stale text rule after importing a different encoding by hand.
    const text = opaque(bytes) ? null : catalog(name, decode(bytes));
    const objects = text?.items ?? [{ kind: 'file', object_id: 'file', start: 0, end: bytes.length }];
    const boundaries = rules(artifactId, job).map(rule => {
      const matches = text?.lookup(rule) ?? objects.filter(o => o.kind === rule.kind && o.object_id === rule.object_id);
      return { ...rule, status: matches.length === 1 ? 'protected' : 'needs_confirmation',
        locations: matches.map(({ start, end }) => ({ start, end })) };
    });
    return { revision_id: id, artifactId, path: name, objects, boundaries };
  }
  function owner() {
    space.authorize();
    if (space.grantId !== 'owner') throw new Fault('owner_required', 403);
  }
  function set(raw: unknown) {
    return space.store.atomic(() => {
      owner();
      const rule = protect.parse(raw);
      if (rule.job_id) space.task(rule.job_id);
      const { path, artifactId, objects, boundaries } = context(rule.revision_id);
      if (space.heads()[path] !== rule.revision_id) throw new Fault('version_conflict', 409);
      if (objects.filter(o => o.kind === rule.kind && o.object_id === rule.object_id).length !== 1) {
        throw new Fault('ambiguous_object', 409);
      }
      if (boundaries.some(b => b.id !== rule.id && b.kind === rule.kind && b.object_id === rule.object_id
        && b.job_id === (rule.job_id ?? null))) throw new Fault('already_protected', 409);
      const id = rule.id ?? randomUUID();
      const result = db.prepare(rule.id
        ? 'UPDATE edit_boundaries SET revision_id=?,kind=?,object_id=?,job_id=? WHERE id=? AND space=? AND artifact=?'
        : 'INSERT INTO edit_boundaries(revision_id,kind,object_id,job_id,id,space,artifact) VALUES(?,?,?,?,?,?,?)')
        .run(rule.revision_id, rule.kind, rule.object_id, rule.job_id ?? null, id, space.id, artifactId);
      if (!result.changes) throw new Fault('boundary_not_found', 404);
      return { id };
    });
  }
  function remove(id: string) {
    return space.store.atomic(() => {
      owner();
      const result = db.prepare('DELETE FROM edit_boundaries WHERE space=? AND id=?').run(space.id, id);
      if (!result.changes) throw new Fault('boundary_not_found', 404);
      return { id };
    });
  }
  // Call inside Workspace.write for tool/accepted origins. Manual writes and
  // immutable, unaccepted alternatives never need an override flag from a client.
  function guard(base: string | null, data: Buffer, job: string | null) {
    space.authorize();
    if (!base) return;
    const { name, artifactId } = space.revision(base);
    if (space.heads()[name] !== base) throw new Fault('version_conflict', 409);
    const pinned = job && space.task(job).pins[name];
    if (pinned && pinned !== base) throw new Fault('restore_required', 409);
    const active = rules(artifactId, job).map(rule => ({ ...rule, path: name }));
    if (!active.length) return;
    const before = space.read(base);
    if (before.equals(data)) return;
    if (active.some(rule => rule.kind === 'file') || opaque(before) || opaque(data)) throw new Fault('edit_blocked', 409);
    if (replacementConflicts(name, decode(before), decode(data), active).length) throw new Fault('edit_blocked', 409);
  }
  function summary(names: string[], job: string) {
    space.authorize();
    const heads = space.heads();
    return [...new Set(names)].flatMap(name => {
      const id = heads[name];
      if (!id || !rules(space.revision(id).artifactId, job).length) return [];
      return [{ path: name, boundaries: context(id, job).boundaries }];
    });
  }
  // Split only an exact one-for-one replacement of distinct Markdown paragraphs.
  // Fields, structural changes, insertions and arbitrary tool output stay atomic.
  function diff(choice: string) {
    space.authorize();
    const { name, artifactId, parent, task, origin, independentParagraphs } = space.revision(choice);
    if (!task || origin !== 'proposal' || !parent) throw new Fault('invalid_choice');
    const pinned = space.task(task).pins[name];
    if (pinned && pinned !== parent) throw new Fault('restore_required', 409);
    const before = decode(space.read(parent)), after = decode(space.read(choice));
    const active = rules(artifactId, task).map(rule => ({ ...rule, path: name }));
    const objects = catalog(name, before);
    const old = objects.items.filter(o => o.kind === 'paragraph');
    const next = catalog(name, after).items.filter(o => o.kind === 'paragraph');
    const changes = [];
    let start = 0, end = 0;
    let independent = independentParagraphs === true && /\.(md|markdown)$/iu.test(name) && old.length === next.length && old.length <= 64;
    for (let i = 0; independent && i < old.length; i++) {
      const a = old[i], b = next[i];
      independent = objects.lookup(a).length === 1 && before.slice(start, a.start) === after.slice(end, b.start);
      if (a.object_id !== b.object_id) changes.push({ id: a.object_id, start: a.start, end: a.end,
        before: before.slice(a.start, a.end), replacement: after.slice(b.start, b.end) });
      start = a.end;
      end = b.end;
    }
    const groups = independent && before.slice(start) === after.slice(end) && changes.length
      ? changes : [{ id: 'file', start: 0, end: before.length, before, replacement: after }];
    return { revision_id: parent, stale: space.heads()[name] !== parent, groups: groups.map(group => ({
      ...group, conflicts: replacementConflicts(name, before,
        before.slice(0, group.start) + group.replacement + before.slice(group.end), active, objects),
    })) };
  }
  function select(choice: string, ids: string[]) {
    const { revision_id, stale, groups } = diff(choice);
    if (stale) throw new Fault('version_conflict', 409);
    const selected = groups.filter(g => ids.includes(g.id));
    if (!ids.length || selected.length !== ids.length) throw new Fault('invalid_groups');
    let text = decode(space.read(revision_id));
    for (const group of selected.reverse()) {
      if (group.conflicts.length) throw new Fault('edit_blocked', 409);
      text = text.slice(0, group.start) + group.replacement + text.slice(group.end);
    }
    return Buffer.from(text);
  }
  return { context, set, remove, summary, guard, diff, select };
}
