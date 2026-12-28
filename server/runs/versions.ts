import { versionConflict as conflict } from './drafts.js';
export { discardDrafts } from './drafts.js';
import { guardArtifactSeal } from '../edits/artifacts.js';
import { createHash, randomUUID } from 'node:crypto';
import { type Readable, Writable } from 'node:stream';
import { getProject, projectReadSql } from '../access.js';
import { enforceConstraints } from '../constraints/enforce.js';
import { authorizeRun } from '../constraints/approvals.js';
import { checkClientExpiry, requireExternalClient } from '../external/guard.js';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { canonicalJson, digest } from '../research/text.js';
import type { User } from '../types.js';
import { uploadConfig } from '../uploads/config.js';
import { sha256Value, verifyChunk } from '../uploads/store.js';
import { object, text, uuid, version } from '../validation.js';

const chunkBytes = uploadConfig.chunkBytes;
type Connection = PoolClient | typeof db;
export interface Target {
  project_id: string;
  kind: string;
  artifact_id: string | null;
  expected_version_id: string | null;
  input_version_ids: string[];
}
export interface Content {
  byte_size: number;
  sha256: string;
}
export interface Version extends Content {
  id: string;
  artifact_id: string;
  project_id: string;
  author_id: string;
  kind: string;
  parent_id: string | null;
  input_version_ids: string[];
  run_id: string | null;
  sealed_at: Date | null;
  created_at: Date;
  received_chunks: number[];
  chunk_bytes: number;
}
const missing = () => new HttpError(404, 'version_not_found', '找不到产物版本');
export function identifier(value: unknown): string {
  const name = text(value, 'identifier', 100);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(name)) throw new HttpError(400, 'invalid_identifier', '需要稳定标识符');
  return name;
}
export function parseTarget(input: Record<string, unknown>): Target {
  const inputs = input.input_version_ids ?? [];
  if (!Array.isArray(inputs) || inputs.length > 64)
    throw new HttpError(400, 'invalid_inputs', '最多引用 64 个输入版本');
  const artifact = input.artifact_id == null ? null : uuid(input.artifact_id).toLowerCase();
  const expected = input.expected_version_id == null ? null : uuid(input.expected_version_id).toLowerCase();
  if (!!artifact !== !!expected)
    throw new HttpError(400, 'expected_version_required', '更新必须同时指定产物与预期版本');
  return {
    project_id: uuid(input.project_id).toLowerCase(),
    kind: identifier(input.kind),
    artifact_id: artifact,
    expected_version_id: expected,
    input_version_ids: inputs.map((value) => uuid(value).toLowerCase()),
  };
}
export function parseContent(input: Content | Record<string, unknown>): Content {
  const bytes = version(input.byte_size);
  if (bytes > uploadConfig.maxFileBytes) throw new HttpError(413, 'artifact_too_large', '产物超出上传限制');
  return { byte_size: bytes, sha256: sha256Value(input.sha256) };
}

// Serialize publication with account changes, membership revocation and project visibility changes.
// Re-read privileges after waiting on locks, under READ COMMITTED.
export async function lockWriter(client: PoolClient, author: string, project: string): Promise<User> {
  const user = (
    await client.query<User>('SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND active FOR SHARE', [author])
  ).rows[0];
  if (!user) throw new HttpError(403, 'access_changed', '账户已停用');
  await client.query('SELECT id FROM projects WHERE id=$1 FOR SHARE', [project]);
  await client.query('SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE', [
    project,
    author,
  ]);
  await getProject(user, project, true, client);
  return user;
}

type LockedTarget = { target: Target; head: { head_id: string | null } | undefined };

async function lockTarget(client: PoolClient, target: Target): Promise<LockedTarget> {
  if (!target.artifact_id) return { target, head: undefined };
  const { rows: [head] } = await client.query<{ head_id: string | null }>(
    'SELECT head_id FROM work_artifacts WHERE id=$1 AND project_id=$2 AND kind=$3 FOR UPDATE',
    [target.artifact_id, target.project_id, target.kind],
  );
  return { target, head };
}

export async function validateTarget(client: PoolClient, target: Target): Promise<void> {
  return validateLockedTarget(client, await lockTarget(client, target));
}

async function validateLockedTarget(client: PoolClient, { target, head }: LockedTarget): Promise<void> {
  if (target.artifact_id) {
    if (!head) throw missing();
    if (head.head_id !== target.expected_version_id) throw conflict();
  }
  if (target.input_version_ids.length) {
    const rows = await client.query(
      `SELECT v.id FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id
      WHERE a.project_id=$1 AND v.id=ANY($2::uuid[]) AND v.sealed_at IS NOT NULL`,
      [target.project_id, target.input_version_ids],
    );
    if (rows.rowCount !== new Set(target.input_version_ids).size) throw missing();
  }
}

/** Internal metadata only. The caller must authorize both the project and
 * the version state before exposing this row. Use readVersion for ordinary reads. */
export async function versionMetadata(conn: Connection, id: string, viewer?: string | null): Promise<Version> {
  const result = await conn.query<Version>(
    `SELECT v.id,v.artifact_id,a.project_id,v.author_id,a.kind,v.parent_id,
    v.input_ids AS input_version_ids,
    CASE WHEN $3::boolean AND v.author_id IS DISTINCT FROM $4::uuid AND EXISTS (
      SELECT 1 FROM research_jobs j WHERE j.id=v.run_id AND j.queue='agent'
    ) THEN NULL ELSE v.run_id END AS run_id,v.sealed_at,v.created_at,v.byte_size::float8 AS byte_size,v.sha256,$2::int AS chunk_bytes,
    ARRAY(SELECT ordinal FROM work_chunks WHERE version_id=v.id ORDER BY ordinal) AS received_chunks
    FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id WHERE v.id=$1`,
    [id, chunkBytes, viewer !== undefined, viewer],
  );
  if (!result.rows[0]) throw missing();
  return result.rows[0];
}
export async function readVersion(user: User, id: string, upload = false): Promise<Version> {
  const row = await versionMetadata(db, uuid(id), user.id);
  if (upload ? row.author_id !== user.id || row.run_id : !row.sealed_at) throw missing();
  await getProject(user, row.project_id, upload);
  return row;
}
type Provenance = { run: string } | { key: string; hash: string };

async function insertVersion(
  client: PoolClient,
  author: string,
  locked: LockedTarget,
  content: Content,
  provenance: Provenance,
): Promise<Version> {
  await validateLockedTarget(client, locked);
  const { target } = locked;
  const artifact = target.artifact_id ?? randomUUID();
  if (!target.artifact_id)
    await client.query('INSERT INTO work_artifacts(id,project_id,kind) VALUES($1,$2,$3)', [
      artifact,
      target.project_id,
      target.kind,
    ]);
  const id = randomUUID();
  await client.query(
    `INSERT INTO work_versions(id,artifact_id,author_id,parent_id,input_ids,run_id,byte_size,sha256,request_key,request_hash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      id,
      artifact,
      author,
      target.expected_version_id,
      target.input_version_ids,
      'run' in provenance ? provenance.run : null,
      content.byte_size,
      content.sha256,
      'key' in provenance ? provenance.key : null,
      'hash' in provenance ? provenance.hash : null,
    ],
  );
  return versionMetadata(client, id);
}

// A host may already hold the artifact lock while reviewing a proposal.
// Take locks in the same order and keep unrelated uploads off that wait.
// A replay can legitimately name an older head, so validate after key lookup.
async function lockDraftBudget(client: PoolClient, target: Target): Promise<LockedTarget> {
  const locked = await lockTarget(client, target);
  await client.query('SELECT pg_advisory_xact_lock(7631022)');
  return locked;
}

async function draftFits(conn: Connection, author: string, bytes: number) {
  const quota = (
    await conn.query(
      `SELECT count(*) FILTER(WHERE author_id=$1)::int AS active,coalesce(sum(byte_size),0) AS reserved
      FROM work_versions WHERE sealed_at IS NULL`,
      [author],
    )
  ).rows[0];
  return quota.active < uploadConfig.maxActivePerUser && Number(quota.reserved) + bytes <= uploadConfig.temporaryBudget;
}

export async function outputFits(conn: Connection, author: string, bytes: number) {
  if (bytes > Math.min(uploadConfig.maxFileBytes, uploadConfig.temporaryBudget))
    throw new HttpError(413, 'artifact_too_large', '产物超出暂存上限');
  return draftFits(conn, author, bytes);
}

async function reserveDraft(
  client: PoolClient, author: string, target: Target, content: Content, provenance: Provenance,
) {
  const locked = await lockDraftBudget(client, target);
  if (!(await outputFits(client, author, content.byte_size))) return null;
  return insertVersion(client, author, locked, content, provenance);
}

// A queued worker can defer before consuming the output stream.
export function beginOutput(
  client: PoolClient, author: string, target: Target, content: Content, run: string,
) {
  return reserveDraft(client, author, target, content, { run });
}

/** Compatibility entry for small host-generated outputs in a single
 * transaction. The host must hold lockWriter and its own publication fence.
 * Transactional calls cannot yield the slot and resume like a queued worker. */
export async function beginVersion(
  client: PoolClient, author: string, target: Target, content: Content, provenance: Provenance,
): Promise<Version> {
  const draft = await reserveDraft(client, author, target, parseContent(content), provenance);
  if (!draft) throw new HttpError(429, 'upload_busy', '未完成上传已达上限');
  return draft;
}

export async function beginUpload(user: User, body: unknown, header: unknown, externalClientId?: string) {
  const input = object(body),
    target = parseTarget(input),
    content = parseContent(input);
  const key = text(header, 'Idempotency-Key'),
    hash = digest(canonicalJson({ target, content, externalClientId }));
  return transaction(async (client) => {
    await lockWriter(client, user.id, target.project_id);
    if (externalClientId) await requireExternalClient(client,externalClientId,user.id,target.project_id,'file.publish',target);
    const locked = await lockDraftBudget(client, target);
    const previous = (
      await client.query('SELECT id,request_hash FROM work_versions WHERE author_id=$1 AND request_key=$2', [
        user.id,
        key,
      ])
    ).rows[0];
    if (previous) {
      if (previous.request_hash !== hash) throw new HttpError(409, 'idempotency_conflict', '相同幂等键对应不同请求');
      return versionMetadata(client, previous.id);
    }
    if (!(await outputFits(client, user.id, content.byte_size)))
      throw new HttpError(429, 'upload_busy', '未完成上传已达上限');
    const row = await insertVersion(client, user.id, locked, content, { key, hash });
    if (externalClientId) {
      await client.query('UPDATE work_versions SET external_client_id=$2 WHERE id=$1',[row.id,externalClientId]);
    }
    return row;
  });
}

export async function insertChunk(client: Connection, id: string, index: number, hash: string, bytes: Buffer) {
  const inserted = await client.query(
    `INSERT INTO work_chunks(version_id,ordinal,sha256,content) VALUES($1,$2,$3,$4)
    ON CONFLICT DO NOTHING`,
    [id, index, hash, bytes],
  );
  if (
    !inserted.rowCount &&
    !(
      await client.query('SELECT 1 FROM work_chunks WHERE version_id=$1 AND ordinal=$2 AND sha256=$3', [
        id,
        index,
        hash,
      ])
    ).rowCount
  )
    throw new HttpError(409, 'chunk_conflict', '此分块已有不同内容');
}
export async function receiveVersionChunk(
  user: User,
  id: string,
  index: number,
  hash: string,
  input: Readable,
  signal: AbortSignal,
) {
  const row = await readVersion(user, id, true);
  if (!Number.isSafeInteger(index) || index < 0 || index * chunkBytes >= row.byte_size)
    throw new HttpError(400, 'invalid_chunk', '分块编号无效');
  const size = Math.min(chunkBytes, row.byte_size - index * chunkBytes);
  const buffers: Buffer[] = [];
  await verifyChunk(
    input,
    new Writable({
      write(chunk, _encoding, done) {
        buffers.push(chunk);
        done();
      },
    }),
    size,
    hash,
    signal,
  );
  return transaction(async (client) => {
    await lockWriter(client, user.id, row.project_id);
    if (
      !(await client.query('SELECT id FROM work_versions WHERE id=$1 AND sealed_at IS NULL AND external_client_id IS NULL FOR UPDATE', [id])).rowCount
    )
      throw conflict();
    await insertChunk(client, id, index, hash, Buffer.concat(buffers));
    return versionMetadata(client, id);
  });
}

export async function* chunks(row: Version, user: User, session?: string, start = 0, end = row.byte_size - 1) {
  for (let index = Math.floor(start / chunkBytes); index * chunkBytes <= end; index++) {
    const first = Math.max(0, start - index * chunkBytes);
    const length = Math.min(chunkBytes - first, end - index * chunkBytes - first + 1);
    // A slow download must not keep a database connection or a permission grant.
    const chunk = (
      await db.query(
        `SELECT substring(c.content FROM $3::int FOR $4::int) AS content
      FROM work_chunks c JOIN users u ON u.id=$5 AND u.active
      JOIN projects p ON p.id=$6 AND p.workspace_id=u.workspace_id
      WHERE c.version_id=$1 AND c.ordinal=$2 AND ${projectReadSql('p', 'u.id')}
        AND ($7::uuid IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id=$7
          AND s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at>now()))`,
        [row.id, index, first + 1, length, user.id, row.project_id, session],
      )
    ).rows[0];
    if (!chunk) throw new HttpError(409, 'upload_incomplete', '缺少分块或权限已变更');
    yield chunk.content as Buffer;
  }
}
export async function seal(client: PoolClient, row: Version, delegated = false, agentRun?: string) {
  // A draft already has a generated artifact_id. Only a parent means this
  // operation is editing an existing artifact.
  const run = row.run_id ?? agentRun;
  const job = run && (await client.query(`SELECT j.user_id,j.project_id,j.kind,j.payload,x.job_id,x.external_client_id,x.approval_id
    FROM research_jobs j LEFT JOIN executor_runs x ON x.job_id=j.id WHERE j.id=$1`,[run])).rows[0];
  if ((run && (!job || job.user_id !== row.author_id || job.project_id !== row.project_id)) ||
      (agentRun && (agentRun !== run || job?.kind !== 'agent_task'))) {
    throw new HttpError(403,'run_required','产物与运行不匹配');
  }
  if (job?.kind==='external_run') {
    if (!job.job_id) throw new HttpError(403,'run_required','运行记录不可用');
    await authorizeRun(client,row.author_id,job.payload,job,'publish',row.id);
  } else if (job?.kind === 'agent_task') {
    const { authorizeAgentPublication } = await import('../platform/project-policy.js');
    await authorizeAgentPublication(client, run!, row);
  } else await enforceConstraints(client, {
    project_id:row.project_id, kind:row.kind, artifact_id:row.parent_id ? row.artifact_id : null,
    expected_version_id:row.parent_id, input_version_ids:row.input_version_ids,
  }, delegated || Boolean(row.run_id), row.id);
  const advanced = await client.query(
    `UPDATE work_artifacts SET head_id=$2 WHERE id=$1 AND head_id IS NOT DISTINCT FROM $3::uuid`,
    [row.artifact_id, row.id, row.parent_id],
  );
  if (!advanced.rowCount) throw conflict();
  if ((delegated || row.run_id) && row.parent_id) {
    await guardArtifactSeal(client, row.id, delegated);
    const { guardReplacement } = await import('../platform/protection.js');
    await guardReplacement(client, row);
  }
  const published = await client.query(
    'UPDATE work_versions SET sealed_at=clock_timestamp() WHERE id=$1 AND sealed_at IS NULL RETURNING id',
    [row.id],
  );
  if (!published.rowCount) throw conflict();
  return versionMetadata(client, row.id);
}
export async function completeVersion(user: User, id: string, externalClientId?: string) {
  const row = await readVersion(user, id, true);
  if (row.sealed_at && !externalClientId) return row;
  // Chunks are insert-only. Do not reserve a pooled connection during verification.
  const hash = createHash('sha256');
  if (!row.sealed_at) {
    for await (const bytes of chunks(row, user)) hash.update(bytes);
    if (hash.digest('hex') !== row.sha256) throw new HttpError(422, 'upload_hash_mismatch', '文件校验失败');
  }
  return transaction(async (client) => {
    await lockWriter(client, user.id, row.project_id);
    const locked = (await client.query('SELECT sealed_at,external_client_id FROM work_versions WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!locked || locked.external_client_id !== (externalClientId ?? null)) throw missing();
    if (externalClientId) await requireExternalClient(client,externalClientId,user.id,row.project_id,'file.publish',{
      kind:row.kind, artifact_id:row.parent_id ? row.artifact_id : null,
      expected_version_id:row.parent_id, input_version_ids:row.input_version_ids,
    });
    if (locked.sealed_at) return versionMetadata(client, id);
    const version = await seal(client, row, !!externalClientId);
    if (externalClientId) await checkClientExpiry(client, externalClientId);
    return version;
  });
}
