// Port for the optional PostgreSQL work_versions host. Registration and the
// seal call live together in the host adapter, never in the document service.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { array, choice, id, integer, nullable, obj, ok, str, type ContractMap } from '../api-schema.js';
import { requireUser } from '../auth.js';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { validTaskJson } from '../research/task-json.js';
import { digest } from '../research/text.js';
import { uuid, object } from '../validation.js';
import { catalog } from './objects.js';
import { replacementConflicts } from './policy.js';

interface Version {
  id: string;
  artifact_id: string;
  kind: string;
  byte_size: number;
  sha256: string;
}
interface Rule {
  id: string;
  kind: string;
  object_id: string;
  version_id: string;
  run_id: string | null;
}

const blocked = () => new HttpError(409, 'edit_blocked', '产物替换受到保护，请重新检查编辑范围');
const missing = () => new HttpError(404, 'artifact_not_found', '找不到产物');
const conflict = () => new HttpError(409, 'version_conflict', '产物版本已更新');
const path = (version: Version) => 'artifact.' + version.kind;
const selection = z.strictObject({
  version_id: z.uuid(), id: z.uuid().optional(), run_id: z.uuid().optional(),
  kind: z.string().min(1).max(64), object_id: z.string().min(1).max(1024),
});

const range = { start: integer, end: integer };
const target = { kind: str, object_id: str };
const located = { ...target, ...range };
const rule = { ...target, id, version_id: id, run_id: nullable(id), status: choice('protected','needs_confirmation'),
  locations: array(obj(range, Object.keys(range))) };
const context = { artifact_id: id, version_id: id, path: str, unit: choice('utf16','byte'),
  objects: array(obj(located, Object.keys(located))), boundaries: array(obj(rule, Object.keys(rule))) };

export const artifactEditContracts: ContractMap = {
  'GET /artifacts/:id/edit-context': {
    summary: 'Inspect the current artifact and edit protections', response: { 200: obj(context, Object.keys(context)) },
  },
  'POST /artifacts/:id/edit-boundaries': {
    summary: 'Protect a project artifact or reconfirm an existing rule by id',
    body: obj({ ...target, version_id: id, run_id: id, id }, ['version_id','kind','object_id']),
    response: { 200: obj({ id }, ['id']) },
  },
  'DELETE /artifacts/:id/edit-boundaries/:boundaryId': {
    summary: 'Remove a project artifact protection', response: { 200: ok },
  },
};

export async function artifactRules(client: PoolClient, artifact: string, run?: string | null) {
  return (await client.query<Rule>(`SELECT id,kind,object_id,version_id,run_id FROM artifact_edit_boundaries
    WHERE artifact_id=$1 AND ($3 OR run_id IS NULL OR run_id=$2::uuid) ORDER BY id`, [artifact, run, run === undefined])).rows;
}

// Bound memory even if a multi-GB manual upload replaces a protected file.
// Opaque artifacts support file protection. Missing named locators stay blocked.
async function content(client: PoolClient, version: Version) {
  if (version.byte_size > 2 * 1024 * 1024) return null;
  const chunks = await client.query<{ content: Buffer }>(
    'SELECT content FROM work_chunks WHERE version_id=$1 ORDER BY ordinal', [version.id]);
  const bytes = Buffer.concat(chunks.rows.map(row => row.content));
  if (bytes.length !== version.byte_size || digest(bytes) !== version.sha256) throw blocked();
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return null; }
}

async function inspect(client: PoolClient, version: Version) {
  const text = await content(client, version);
  const opaque = text === null || text.includes('\0');
  const objects = opaque ? [{ kind: 'file', object_id: 'file', start: 0, end: version.byte_size }]
    : catalog(path(version), text).items;
  const boundaries = (await artifactRules(client, version.artifact_id)).map(rule => {
    const matches = objects.filter(o => o.kind === rule.kind && o.object_id === rule.object_id);
    return { ...rule, status: matches.length === 1 ? 'protected' : 'needs_confirmation',
      locations: matches.map(({ start, end }) => ({ start, end })) };
  });
  return { version_id: version.id, artifact_id: version.artifact_id, path: path(version),
    unit: opaque ? 'byte' : 'utf16', objects, boundaries };
}

/** Called after the artifact head CAS and before sealing, in the same writer
 * transaction. The CAS takes the same row lock as all protection changes.
 * Derive provenance and both versions from storage, never from tool output. */
export async function guardArtifactSeal(client: PoolClient, versionId: string, delegated = false) {
  const row = (await client.query<Version & { run_id: string | null; external_client_id: string | null; parent_id: string }>(`
    SELECT v.id,v.run_id,v.external_client_id,v.artifact_id,a.kind,v.parent_id,v.sha256,v.byte_size::float8 AS byte_size
    FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id AND a.head_id=v.id
    WHERE v.id=$1 AND v.sealed_at IS NULL`, [versionId])).rows[0];
  if (!row) throw conflict();
  // A reviewed client proposal has no run. Apply the project rules, never
  // the private boundaries of an unrelated execution on this artifact.
  if (!row.parent_id || (!row.run_id && !row.external_client_id && !delegated)) return;
  const rules = await artifactRules(client, row.artifact_id, row.run_id);
  if (!rules.length) return;
  const parent = (await client.query<Version>(`SELECT id,artifact_id,sha256,byte_size::float8 AS byte_size FROM work_versions
    WHERE id=$1 AND artifact_id=$2 AND sealed_at IS NOT NULL`, [row.parent_id, row.artifact_id])).rows[0];
  if (!parent) throw conflict();
  if (parent.sha256 === row.sha256 && parent.byte_size === row.byte_size) return;
  if (rules.some(rule => rule.kind === 'file')) throw blocked();
  const before = await content(client, parent), after = await content(client, row);
  if (before === null || after === null || before.includes('\0') || after.includes('\0')
    || replacementConflicts(path(row), before, after, rules.map(rule => ({ ...rule, path: path(row) }))).length) {
    throw blocked();
  }
}

// The host reuses its lockWriter/getProject in this transaction. Return true
// only for a project manager. All other granted writers may inspect the rules.
type LockWriter = (client: PoolClient, user: string, project: string) => Promise<boolean>;
export function registerArtifactEdits(app: FastifyInstance, lockWriter: LockWriter) {
  const prefix = '/api/v1/artifacts/:id';
  function authorized<T>(request: FastifyRequest, manage: boolean, run: (client: PoolClient, head: Version) => Promise<T>) {
    const user = requireUser(request);
    const artifact = uuid(object(request.params).id);
    return transaction(async client => {
      const row = (await client.query('SELECT project_id FROM work_artifacts WHERE id=$1', [artifact])).rows[0];
      if (!row) throw missing();
      const manager = await lockWriter(client, user.id, row.project_id);
      if (manage && !manager) throw new HttpError(403, 'PROJECT_MANAGER_REQUIRED', '需要项目管理权限');
      // A concurrent publisher can change head_id while this request waits.
      // Read metadata in a fresh statement after obtaining the artifact lock.
      await client.query('SELECT id FROM work_artifacts WHERE id=$1 FOR UPDATE', [artifact]);
      const head = (await client.query<Version>(`SELECT a.id AS artifact_id,a.kind,v.id,v.sha256,v.byte_size::float8 AS byte_size
        FROM work_artifacts a JOIN work_versions v ON a.head_id=v.id AND v.artifact_id=a.id
        WHERE a.id=$1 AND a.project_id=$2 AND v.sealed_at IS NOT NULL`, [artifact, row.project_id])).rows[0];
      if (!head) throw missing();
      return run(client, head);
    });
  }
  app.get(prefix + '/edit-context', request => authorized(request, false, inspect));
  app.post(prefix + '/edit-boundaries', request => authorized(request, true, async (client, head) => {
    const parsed = selection.safeParse(request.body);
    if (!parsed.success || !validTaskJson(parsed.data)) throw new HttpError(400, 'invalid_request', '请检查保护目标');
    const target = parsed.data;
    if (head.id !== target.version_id) throw conflict();
    if (target.run_id && !(await client.query(`SELECT 1 FROM research_jobs j JOIN work_artifacts a ON j.project_id=a.project_id
      WHERE j.id=$1 AND j.kind='external_run' AND a.id=$2 AND j.payload->>'artifact_id'=a.id::text`,
    [target.run_id, head.artifact_id])).rowCount) throw new HttpError(404, 'run_not_found', '找不到对应运行');
    const { objects, boundaries } = await inspect(client, head);
    if (objects.filter(o => o.kind === target.kind && o.object_id === target.object_id).length !== 1) {
      throw new HttpError(409, 'ambiguous_object', '无法唯一定位编辑对象');
    }
    if (boundaries.some(b => b.id !== target.id && b.kind === target.kind && b.object_id === target.object_id
      && b.run_id === (target.run_id ?? null))) throw new HttpError(409, 'already_protected', '同一范围内已保护该对象');
    const id = target.id ?? randomUUID();
    const result = await client.query(target.id
      ? 'UPDATE artifact_edit_boundaries SET kind=$3,object_id=$4,version_id=$5,run_id=$6 WHERE id=$1 AND artifact_id=$2'
      : 'INSERT INTO artifact_edit_boundaries(id,artifact_id,kind,object_id,version_id,run_id) VALUES($1,$2,$3,$4,$5,$6)',
    [id, head.artifact_id, target.kind, target.object_id, head.id, target.run_id]);
    if (!result.rowCount) throw new HttpError(404, 'boundary_not_found', '找不到编辑约束');
    return { id };
  }));
  app.delete(prefix + '/edit-boundaries/:boundaryId', request => authorized(request, true, async (client, head) => {
    const result = await client.query('DELETE FROM artifact_edit_boundaries WHERE id=$1 AND artifact_id=$2',
      [uuid(object(request.params).boundaryId), head.artifact_id]);
    if (!result.rowCount) throw new HttpError(404, 'boundary_not_found', '找不到编辑约束');
    return { ok: true };
  }));
}
