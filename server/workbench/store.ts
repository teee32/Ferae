import { installWorkbenchEdits, workbenchEdits } from '../edits/workbench.js';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { diffLines } from 'diff';
import { Fault, digest } from './environment.js';
import {
  filename,
  mediaType,
  fileLimit,
  type Output,
  type Request,
  type Revision,
  type Step,
} from './sdk.js';

export type Status = 'queued' | 'running' | 'interrupted' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
export interface Task extends Request {
  id: string;
  actor: string;
  parent: string | null;
  status: Status;
  created: number;
  provider: string | null;
  steps: Step[];
  pins: Record<string, string>;
  expected: Record<string, string>;
  models: number;
  reason?: string;
  answer?: string;
  choice?: string | null;
  accepted?: string;
}
export interface Event {
  seq: number;
  kind: string;
  time: number;
  detail: Record<string, unknown>;
}
const missing = () => new Fault('not_found', 404);
function unpack<T>(row: Record<string, unknown> | undefined): T {
  if (!row) throw missing();
  return JSON.parse(String(row.json));
}

function recordEvent(db: DatabaseSync, task: string, kind: string, detail: Record<string, unknown>) {
  db.prepare('INSERT INTO events(task,kind,time,detail) VALUES(?,?,?,?)')
    .run(task, kind, Date.now(), JSON.stringify(detail));
}

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS spaces(id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members(space TEXT, actor TEXT, grant_id TEXT, PRIMARY KEY(space,actor));
      CREATE TABLE IF NOT EXISTS sessions(space TEXT, id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE IF NOT EXISTS revisions(space TEXT, id TEXT PRIMARY KEY, json TEXT, bytes BLOB);
      CREATE TABLE IF NOT EXISTS heads(space TEXT, name TEXT, id TEXT, PRIMARY KEY(space,name));
      CREATE TABLE IF NOT EXISTS tasks(space TEXT, id TEXT PRIMARY KEY, json TEXT, lease TEXT, until_ms INTEGER);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, task TEXT, kind TEXT, time INTEGER, detail TEXT);
      CREATE INDEX IF NOT EXISTS stream ON events(task,seq);
      CREATE INDEX IF NOT EXISTS history ON revisions(space);
      CREATE INDEX IF NOT EXISTS timeline ON tasks(space);`);
    installWorkbenchEdits(this.db);
  }
  atomic<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  create(owner: string, title: string, id: string = randomUUID()) {
    this.db.prepare('INSERT INTO spaces VALUES(?,?,?)').run(id, owner, title);
    return { id, title };
  }
  spaces(owner: string) {
    return this.db
      .prepare('SELECT id,title FROM spaces WHERE owner=? OR id IN (SELECT space FROM members WHERE actor=?)')
      .all(owner, owner);
  }
  currentGrant(actor: string, id: string) {
    const row = this.db
      .prepare(
        `SELECT CASE WHEN owner=? THEN 'owner' ELSE
      (SELECT grant_id FROM members WHERE space=? AND actor=?) END AS grant_id FROM spaces WHERE id=?`,
      )
      .get(actor, id, actor, id);
    if (!row?.grant_id) throw missing();
    return String(row.grant_id);
  }
  open(actor: string, id: string) {
    return new Workspace(this, id, actor, this.currentGrant(actor, id));
  }
  // Recover abandoned attempts without redispatching unknown external effects.
  recover() {
    this.atomic(() => {
      for (const row of this.db.prepare('SELECT space,json FROM tasks WHERE until_ms<?').all(Date.now())) {
        const task = unpack<Task>(row);
        task.status = 'interrupted';
        // This is internal bookkeeping, with no user or file capability.
        this.db.prepare('UPDATE tasks SET json=?, lease=NULL, until_ms=NULL WHERE space=? AND id=?')
          .run(JSON.stringify(task), row.space, task.id);
        recordEvent(this.db, task.id, 'interrupted', {});
      }
    });
  }
}

export class Workspace {
  constructor(
    readonly store: Store,
    readonly id: string,
    readonly actor = '',
    readonly grantId = '',
  ) {}
  authorize() {
    if (this.store.currentGrant(this.actor, this.id) !== this.grantId) throw new Fault('access_revoked', 403);
  }
  membership(actor: string, allow: boolean) {
    if (this.grantId !== 'owner' || actor === this.actor) throw new Fault('owner_required', 403);
    this.store.atomic(() => {
      if (allow)
        this.db.prepare('INSERT OR IGNORE INTO members VALUES(?,?,?)').run(this.id, actor, randomUUID());
      else {
        this.db.prepare('DELETE FROM members WHERE space=? AND actor=?').run(this.id, actor);
        for (const task of this.tasks()) {
          if (task.actor === actor && ['queued', 'running', 'waiting'].includes(task.status)) {
            task.reason = 'access_revoked';
            task.status = 'cancelled';
            this.save(task, 'cancelled', null, { reason: task.reason });
          }
        }
      }
    });
  }
  private get db() {
    // An embedded client may retain this object across a revoke/regrant.
    // Check reads as well as writes, including task and event snapshots.
    this.authorize();
    return this.store.db;
  }
  session(title: string) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(this.id, id, title);
    return { id, title };
  }
  sessions() {
    return this.db.prepare('SELECT id,title FROM sessions WHERE space=?').all(this.id);
  }
  heads(): Record<string, string> {
    return Object.fromEntries(
      this.db
        .prepare('SELECT name,id FROM heads WHERE space=?')
        .all(this.id)
        .map((row) => [String(row.name), String(row.id)]),
    );
  }
  history() {
    return this.db
      .prepare('SELECT json FROM revisions WHERE space=? ORDER BY rowid DESC')
      .all(this.id)
      .map((row) => unpack<Revision>(row));
  }
  revision(id: string) {
    return unpack<Revision>(
      this.db.prepare('SELECT json FROM revisions WHERE space=? AND id=?').get(this.id, id),
    );
  }
  read(id: string) {
    const row = this.db.prepare('SELECT bytes FROM revisions WHERE space=? AND id=?').get(this.id, id);
    if (!row) throw missing();
    return Buffer.from(row.bytes as Uint8Array);
  }
  diff(from: string, to: string) {
    const a = this.revision(from),
      b = this.revision(to);
    const text = [a, b].every(
      (r) => r.size <= 512000 && /^(text\/|application\/(json|.*\+json|javascript))/.test(r.media),
    );
    const lines = text
      ? diffLines(this.read(from).toString(), this.read(to).toString(), {
          timeout: 250,
          maxEditLength: 4000,
          ignoreNewlineAtEof: true,
        })
      : null;
    return { from: a.hash, to: b.hash, lines: lines ?? null };
  }
  // Always called in the same transaction as the corresponding head/step CAS.
  write(
    file: Output,
    base: string | null,
    origin: Revision['origin'],
    sources: string[],
    task: string | null,
  ) {
    this.authorize();
    const name = filename.parse(file.name),
      media = mediaType.parse(file.media);
    const bytes = Buffer.from(file.data);
    // Only review can create an accepted revision from a candidate.
    // A restore must cite the published revision, even after acceptance.
    if (origin === 'restore' && (sources.length !== 1 || this.revision(sources[0]).origin === 'proposal'))
      throw new Fault('review_required', 409);
    if (bytes.length > fileLimit) throw new Fault('file_too_large', 413);
    if ((this.heads()[name] ?? null) !== base) throw new Fault('version_conflict', 409);
    if (origin === 'tool' || origin === 'accepted') workbenchEdits(this, Fault).guard(base, bytes, task);
    const prior = base
      ? this.revision(base)
      : this.db
          .prepare(`SELECT json FROM revisions WHERE space=? AND json_extract(json,'$.name')=? LIMIT 1`)
          .get(this.id, name);
    const artifactId = prior
      ? 'artifactId' in prior
        ? String(prior.artifactId)
        : unpack<Revision>(prior).artifactId
      : randomUUID();
    const revision: Revision = {
      name,
      media,
      artifactId,
      id: randomUUID(),
      size: bytes.length,
      hash: digest(bytes),
      created: Date.now(),
      parent: base,
      origin,
      ...(origin === "proposal" && file.independentParagraphs ? { independentParagraphs: true } : {}),
      sources,
      task,
    };
    this.db
      .prepare('INSERT INTO revisions VALUES(?,?,?,?)')
      .run(this.id, revision.id, JSON.stringify(revision), bytes);
    if (origin !== 'proposal')
      this.db.prepare('INSERT OR REPLACE INTO heads VALUES(?,?,?)').run(this.id, name, revision.id);
    return revision;
  }
  tasks() {
    return this.db
      .prepare('SELECT json FROM tasks WHERE space=? ORDER BY rowid DESC')
      .all(this.id)
      .map((row) => unpack<Task>(row));
  }
  task(id: string) {
    return unpack<Task>(this.db.prepare('SELECT json FROM tasks WHERE space=? AND id=?').get(this.id, id));
  }
  event(id: string, kind: string, detail: Record<string, unknown> = {}) {
    recordEvent(this.db, id, kind, detail);
  }
  // Use the (task, seq) index from the appropriate end instead of unpacking
  // the full timeline for a plan or the step awaiting human review.
  taskEventDetail(id: string, kind: 'queued' | 'step'): Event['detail'] | undefined {
    const order = kind === 'queued' ? 'ASC' : 'DESC';
    const row = this.db
      .prepare(`SELECT e.detail FROM events e JOIN tasks t ON t.id=e.task
        WHERE t.space=? AND t.id=? AND e.kind=? ORDER BY e.seq ${order} LIMIT 1`)
      .get(this.id, id, kind);
    return row && JSON.parse(String(row.detail));
  }
  events(id: string, after: number): Event[] {
    this.task(id);
    return this.db
      .prepare('SELECT seq,kind,time,detail FROM events WHERE task=? AND seq>? ORDER BY seq')
      .all(id, after)
      .map((row) => ({
        seq: Number(row.seq),
        kind: String(row.kind),
        time: Number(row.time),
        detail: JSON.parse(String(row.detail)),
      }));
  }
  active(id: string, lease: string) {
    if (
      !this.db
        .prepare('SELECT 1 FROM tasks WHERE space=? AND id=? AND lease=? AND until_ms>=?')
        .get(this.id, id, lease, Date.now())
    )
      throw new Fault('lease_lost', 409);
  }
  renew(id: string, lease: string) {
    this.db
      .prepare('UPDATE tasks SET until_ms=? WHERE space=? AND id=? AND lease=? AND until_ms>=?')
      .run(Date.now() + 15000, this.id, id, lease, Date.now());
    this.active(id, lease);
  }
  save(task: Task, kind: string, lease: string | null = null, detail: Record<string, unknown> = {}) {
    this.db
      .prepare('INSERT OR REPLACE INTO tasks VALUES(?,?,?,?,?)')
      .run(this.id, task.id, JSON.stringify(task), lease, lease ? Date.now() + 15000 : null);
    this.event(task.id, kind, detail);
  }
}
