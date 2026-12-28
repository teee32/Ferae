import { catalog } from '../edits/objects.js';
import { replacementConflicts } from '../edits/policy.js';
import { randomUUID } from 'node:crypto';
import { getProject } from '../access.js';
import { db, type PoolClient } from '../db.js';
import { inProject } from '../research/science/evidence.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { fingerprint, formatOf, maxBytes } from './formats.js';
import { stableSource, type EditorWorkspace } from './workspace.js';

type Channel = 'manual' | 'workspace' | 'agent';
type Pin = { artifact_id: string; version_id: string };
type Artifact = { id: string; project_id: string; filename: string; head: number };
type Revision = Pin & { version: number; sha256: string; source: Buffer };
type Handoff = {
  id: string; artifact_id: string; base_version: number; base_sha256: string; channel: Channel;
  environment_id: string | null; location: string | null; result_version: number | null; outcome: string | null;
};
const missing = () => new HttpError(404, 'SOURCE_NOT_FOUND', '找不到源文件或交接记录');
const offline = () => new HttpError(409, 'WORKSPACE_UNAVAILABLE', '编辑环境不可用，可使用原交接记录手动回传');
const changed = () => new HttpError(409, 'SOURCE_CHANGED', '文件已变化，请重新检查版本');

// Only the in-process model caller supplies this check. A handoff's channel
// alone does not imply a model call or give the client a choice of grant.
type BeforeCommit = (client: PoolClient) => Promise<void>;

function writeSource<T>(user: User, project: string, beforeCommit: BeforeCommit | undefined,
  write: (client: PoolClient) => Promise<T>) {
  return inProject(user, project, true, async ({ client }) => {
    const result = await write(client);
    if (beforeCommit) await beforeCommit(client);
    return result;
  });
}

async function artifact(user: User, id: string, write = false, client?: PoolClient) {
  const row = (await (client ?? db).query<Artifact>(`SELECT id,project_id,filename,head FROM native_artifacts
    WHERE id=$1 AND owner_id=$2 ${client ? 'FOR UPDATE' : ''}`, [id, user.id])).rows[0];
  if (!row) throw missing();
  await getProject(user, row.project_id, write, client);
  return row;
}

async function revision(id: string, version: number, client?: PoolClient) {
  const row = (await (client ?? db).query<Revision>(
    'SELECT artifact_id,version_id,version,sha256,source FROM native_versions WHERE artifact_id=$1 AND version=$2',
    [id, version])).rows[0];
  if (!row) throw missing();
  return row;
}

export async function readSource(user: User, id: string, version?: number) {
  const item = await artifact(user, id);
  return { project_id: item.project_id, filename: item.filename, ...await revision(id, version ?? item.head) };
}

function validate(name: string, data: Buffer) {
  if (data.length > maxBytes) throw new HttpError(413, 'SOURCE_TOO_LARGE', '源文件不能超过 8 MiB');
  const format = formatOf(name);
  format.validate(data);
  return format;
}

export async function createSource(user: User, project: string, filename: string, source: Buffer,
  inputs: Pin[] = [], channel: Channel = 'agent', beforeCommit?: BeforeCommit) {
  validate(filename, source);
  if (new Set(inputs.map(input => input.artifact_id.toLowerCase())).size !== inputs.length) {
    throw new HttpError(400, 'DUPLICATE_INPUT', '每个输入产物只能固定一个版本');
  }
  const id = randomUUID(), sha = fingerprint(source);
  return writeSource(user, project, beforeCommit, async client => {
    await client.query('INSERT INTO native_artifacts(id,project_id,owner_id,filename) VALUES($1,$2,$3,$4)', [id, project, user.id, filename]);
    const result = await client.query(`INSERT INTO native_versions(artifact_id,version,source,sha256,channel)
      VALUES($1,1,$2,$3,$4) RETURNING artifact_id,version_id,version,sha256`, [id, source, sha, channel]);
    for (const input of inputs) {
      const edge = await client.query(`INSERT INTO native_inputs(artifact_id,input_id,input_version)
        SELECT $1,a.id,v.version FROM native_artifacts a JOIN native_versions v ON v.artifact_id=a.id
        WHERE a.id=$2 AND v.version_id=$3 AND a.owner_id=$4 AND a.project_id=$5 AND a.id<>$1`,
      [id, input.artifact_id, input.version_id, user.id, project]);
      if (!edge.rowCount) throw missing();
    }
    return result.rows[0];
  });
}

export async function listSources(user: User, project: string) {
  await getProject(user, project);
  return (await db.query(`WITH RECURSIVE stale AS (
    SELECT i.artifact_id FROM native_inputs i JOIN native_artifacts a ON a.id=i.input_id
      WHERE a.project_id=$1 AND a.owner_id=$2 AND i.input_version<>a.head
    UNION SELECT i.artifact_id FROM native_inputs i JOIN stale s ON s.artifact_id=i.input_id
  ) SELECT a.id AS artifact_id,a.filename,a.head AS version,v.version_id,v.sha256,s.artifact_id IS NOT NULL AS stale
    FROM native_artifacts a JOIN native_versions v ON v.artifact_id=a.id AND v.version=a.head
    LEFT JOIN stale s ON a.id=s.artifact_id WHERE a.project_id=$1 AND a.owner_id=$2 ORDER BY a.created_at DESC`,
  [project, user.id])).rows;
}

export async function history(user: User, id: string) {
  const item = await artifact(user, id);
  const versions = (await db.query(`SELECT artifact_id,version_id,version,base_version,sha256,channel,conflict,changes,created_at
    FROM native_versions WHERE artifact_id=$1 ORDER BY version DESC`, [id])).rows;
  const handoffs = (await db.query<Handoff>('SELECT * FROM native_handoffs WHERE artifact_id=$1 ORDER BY created_at DESC', [id])).rows;
  const inputs = (await db.query(`SELECT v.artifact_id,v.version_id,v.version,a.filename FROM native_inputs i
    JOIN native_versions v ON v.artifact_id=i.input_id AND v.version=i.input_version
    JOIN native_artifacts a ON a.id=v.artifact_id WHERE i.artifact_id=$1`, [id])).rows;
  return { ...item, versions, handoffs, inputs };
}

export async function checkout(user: User, id: string, version: number, channel: Channel, workspace?: EditorWorkspace, executionId?: string) {
  const item = await artifact(user, id, true);
  const base = await revision(id, version);
  const sessionId = randomUUID();
  let location: string | null = null;
  if (channel === 'workspace' && !executionId) {
    if (!workspace || !await workspace.available(user, item.project_id)) throw offline();
    location = (await workspace.openEditor({ user, projectId: item.project_id, sessionId, filename: item.filename }, base.source)).location;
  }
  return inProject(user, item.project_id, true, async ({ client }) => (await client.query<Handoff>(`INSERT INTO native_handoffs(id,artifact_id,base_version,base_sha256,channel,environment_id,location)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
  [sessionId, id, version, base.sha256, channel, channel === 'workspace' ? executionId ?? workspace?.id : null, location])).rows[0]!);
}

async function handoff(id: string, sessionId: string, client?: PoolClient) {
  const row = (await (client ?? db).query<Handoff>('SELECT * FROM native_handoffs WHERE artifact_id=$1 AND id=$2', [id, sessionId])).rows[0];
  if (!row) throw missing();
  return row;
}

export async function inspectSave(user: User, id: string, sessionId: string, workspace?: EditorWorkspace) {
  const item = await artifact(user, id, true);
  const session = await handoff(id, sessionId);
  if (!workspace || session.environment_id !== workspace.id || !await workspace.available(user, item.project_id)) throw offline();
  const source = await stableSource(workspace, { user, projectId: item.project_id, sessionId, filename: item.filename });
  const sha256 = fingerprint(source);
  const base = await revision(id, session.base_version);
  const changes = sha256 === session.base_sha256 ? [] : formatOf(item.filename).changes(base.source, source);
  return { source, sha256, changes, bytes: source.length };
}

type Target = { kind: string; object_id: string; version_id: string };
type Rule = Target & { id: string };
async function protections(client: PoolClient, id: string) {
  return (await client.query<{ edit_boundaries: Rule[] }>(
    'SELECT edit_boundaries FROM native_artifacts WHERE id=$1', [id])).rows[0].edit_boundaries;
}
export async function editContext(user: User, id: string, change?: { protect: Target & { id?: string } } | { remove: string }) {
  const { project_id } = await artifact(user, id, true);
  return inProject(user, project_id, true, async ({ client, user }) => {
    const current = await artifact(user, id, true, client);
    const head = await revision(id, current.head, client);
    const text = head.source.toString('utf8');
    const objects = head.source.length > 2097152 ? catalog('', text) : catalog(current.filename, text);
    const rules = await protections(client, id);
    if (change) {
      const existing = 'protect' in change ? change.protect.id : change.remove;
      const index = rules.findIndex(rule => rule.id === existing);
      if (existing && index < 0) throw missing();
      if ('protect' in change) {
        const { version_id, kind, object_id } = change.protect;
        if (head.version_id !== version_id) throw changed();
        objects.resolve({ kind, object_id });
        if (rules.some(rule => rule.id !== existing && rule.kind === kind && rule.object_id === object_id))
          throw new HttpError(409, 'already_protected', '已保护该对象');
        const next = { id: existing ?? randomUUID(), version_id, kind, object_id };
        if (existing) rules[index] = next;
        else rules.push(next);
      } else rules.splice(index, 1);
      await client.query('UPDATE native_artifacts SET edit_boundaries=$2 WHERE id=$1', [id, JSON.stringify(rules)]);
    }
    return { artifact_id: id, version_id: head.version_id, objects: objects.items, boundaries: rules.map(rule => {
      const locations = objects.lookup(rule).map(({ start, end }) => ({ start, end }));
      return { ...rule, locations, status: locations.length === 1 ? 'protected' : 'needs_confirmation' };
    }) };
  });
}

export async function publish(user: User, id: string, sessionId: string, source: Buffer,
  filename?: string, beforeCommit?: BeforeCommit) {
  const sha = fingerprint(source);
  const { project_id } = await artifact(user, id, true);
  return writeSource(user, project_id, beforeCommit, async client => {
    // Serialize both publishers and retries on the artifact, never across editor/model I/O.
    const item = await artifact(user, id, true, client);
    const session = await handoff(id, sessionId, client);
    const format = validate(item.filename, source);
    if (filename && formatOf(filename) !== format) throw new HttpError(400, 'FORMAT_MISMATCH', '回传文件格式与原件不同');
    const base = await revision(id, session.base_version, client);
    const head = item.head === base.version ? base : await revision(id, item.head, client);
    if (session.result_version !== null) {
      const saved = await revision(id, session.result_version, client);
      if (saved.sha256 !== sha) throw new HttpError(409, 'HANDOFF_CLOSED', '交接已经完成，请从对应版本重新开始');
      return receipt(saved, session.outcome!, item.head);
    }
    if (sha === base.sha256 || sha === head.sha256) {
      const same = sha === base.sha256 ? base : head;
      await complete(client, sessionId, same.version, 'unchanged');
      return receipt(same, 'unchanged', item.head);
    }
    // The recorded handoff channel, never a return-body override, identifies
    // automation. Preserve manual and confirmed workspace saves as human edits.
    if (session.channel === 'agent') {
      const rules = (await protections(client, id)).map(rule => ({ ...rule, path: item.filename }));
      if (rules.length && (base.source.length > 2097152 || source.length > 2097152 ||
        replacementConflicts(item.filename, base.source.toString('utf8'), source.toString('utf8'), rules).length))
        throw new HttpError(409, 'edit_blocked', '源文件受到保护');
    }
    const conflict = base.version !== item.head;
    if (conflict) {
      const prior = (await client.query<Revision>(`SELECT artifact_id,version_id,version,sha256 FROM native_versions
        WHERE artifact_id=$1 AND base_version=$2 AND sha256=$3 AND conflict LIMIT 1`, [id, base.version, sha])).rows[0];
      if (prior) {
        await complete(client, sessionId, prior.version, 'conflict');
        return receipt(prior, 'conflict', item.head);
      }
    }
    const changes = format.changes(base.source, source);
    const saved = (await client.query<Revision>(`INSERT INTO native_versions(artifact_id,version,base_version,sha256,source,channel,conflict,changes)
      SELECT $1,max(version)+1,$2,$3,$4,$5,$6,$7 FROM native_versions WHERE artifact_id=$1
      RETURNING artifact_id,version_id,version,sha256`, [id, base.version, sha, source, session.channel, conflict, changes])).rows[0]!;
    if (!conflict) await client.query('UPDATE native_artifacts SET head=$2 WHERE id=$1', [id, saved.version]);
    const outcome = conflict ? 'conflict' : 'published';
    await complete(client, sessionId, saved.version, outcome);
    return receipt(saved, outcome, conflict ? item.head : saved.version);
  });
}

function receipt({ artifact_id, version_id, version, sha256 }: Revision, outcome: string, head: number) {
  return { artifact_id, version_id, version, sha256, outcome, head };
}

async function complete(client: PoolClient, session: string, version: number, outcome: string) {
  await client.query('UPDATE native_handoffs SET result_version=$2,outcome=$3 WHERE id=$1', [session, version, outcome]);
}

export async function acceptSave(user: User, id: string, session: string, expected: string, workspace?: EditorWorkspace) {
  const candidate = await inspectSave(user, id, session, workspace);
  if (candidate.sha256 !== expected) throw changed();
  return publish(user, id, session, candidate.source);
}
