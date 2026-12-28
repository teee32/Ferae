import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { Scope } from '../research/science/evidence.js';
import { digest } from '../research/text.js';
import type { KnowledgeSource, Pin } from './contracts.js';

export type SourceScope = Pick<Scope, 'client' | 'projectId'> & { user: Pick<Scope['user'], 'workspace_id'> };

/** Set only by an authenticated host, never parsed from a request body. */
export interface KnowledgeAccess {
  client_id: string;
  version_ids: readonly string[];
  authorize: (client: PoolClient) => Promise<void>;
}

const unavailable = () => new HttpError(409, 'knowledge_source_changed', '来源不可用、已更改或不属于该项目，请重新选择');
const forbidden = () => new HttpError(403, 'knowledge_source_denied', '这个客户端没有使用所选来源的权限');
const locatorHash = "encode(sha256(convert_to(b.locator::text,'UTF8')),'hex')";

export function permitted(source: KnowledgeSource, access: KnowledgeAccess): boolean {
  return source.kind === 'version' && access.version_ids.includes(source.version_id.toLowerCase());
}

/** Pin direct project links only. A user's private document or a document in
 * a private subproject must not become evidence for every parent member. */
export async function pinSources(scope: SourceScope, sources: KnowledgeSource[], access?: KnowledgeAccess): Promise<Pin[]> {
  if (!sources.length) return [];
  if (access && sources.some(source => !permitted(source, access))) throw forbidden();
  const { client, user, projectId } = scope;
  const ids = sources.map(source => {
    if (source.kind === 'block') return source.source_block_id.toLowerCase();
    if (source.kind === 'version') return source.version_id.toLowerCase();
    return source.run_id.toLowerCase();
  });
  if (new Set(ids).size !== sources.length) throw new HttpError(400, 'duplicate_source', '请勿重复引用同一来源');

  const pins = new Map<string, Pin>();
  if (sources.some(s => s.kind === 'block')) {
    const { rows } = await client.query<Extract<Pin, {kind: 'block'}> & { text: string }>(`
      SELECT 'block' AS kind,b.id AS source_block_id,d.id AS document_id,b.revision_id,
        i.fingerprint AS source_fingerprint,b.content_hash,${locatorHash} AS locator_hash,b.text
      FROM project_documents pd JOIN documents d ON d.id=pd.document_id
      JOIN document_revisions r ON r.document_id=d.id
      JOIN document_indexes i ON i.revision_id=r.id
      JOIN source_blocks b ON b.document_id=d.id AND b.revision_id=r.id
      WHERE pd.project_id=$1 AND d.workspace_id=$2 AND b.id=ANY($3::uuid[])
      ORDER BY b.id FOR SHARE OF pd,d,r,b,i`, [projectId, user.workspace_id, ids]);
    for (const { text, ...pin } of rows) if (digest(text) === pin.content_hash) pins.set(pin.source_block_id, pin);
  }
  if (sources.some(s => s.kind === 'version')) {
    const { rows } = await client.query<Extract<Pin, {kind: 'version'}>>(`
      SELECT 'version' AS kind,v.id AS version_id,v.artifact_id,v.sha256
      FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id
      WHERE a.project_id=$1 AND v.id=ANY($2::uuid[]) AND v.sealed_at IS NOT NULL
      ORDER BY v.id FOR SHARE OF a,v`, [projectId, ids]);
    for (const pin of rows) pins.set(pin.version_id, pin);
  }
  if (sources.some(s => s.kind === 'run')) {
    // Only the public run representation is project-scoped. Research jobs
    // contain private payloads, even where a project_id happens to be present.
    const { rows } = await client.query<Extract<Pin, {kind: 'run'}>>(`
      SELECT 'run' AS kind,j.id AS run_id,j.event_cursor::text,j.status
      FROM research_jobs j JOIN executor_runs x ON x.job_id=j.id
      WHERE j.project_id=$1 AND j.workspace_id=$2 AND j.kind='external_run'
        AND j.id=ANY($3::uuid[]) AND j.status IN ('succeeded','failed','cancelled')
      ORDER BY j.id FOR SHARE OF j,x`, [projectId, user.workspace_id, ids]);
    for (const pin of rows) pins.set(pin.run_id, pin);
  }
  return sources.map((source, index) => {
    const pin = pins.get(ids[index]);
    if (!pin || pin.kind !== source.kind) throw unavailable();
    if (pin.kind === 'block' && source.kind === 'block' &&
      (source.document_id.toLowerCase() !== pin.document_id || source.revision_id.toLowerCase() !== pin.revision_id ||
      (source.source_fingerprint && source.source_fingerprint !== pin.source_fingerprint) ||
      (source.content_hash && source.content_hash !== pin.content_hash))) throw unavailable();
    return pin;
  });
}

// Executed inside the same project-scoped SELECT as ranking. Lost project links
// hide the whole record, including title and generated prose. An old but still
// readable revision remains in history. Never substitute the current block.
const intact = `(b.content_hash=s->>'content_hash' AND i.fingerprint=s->>'source_fingerprint'
  AND ${locatorHash}=s->>'locator_hash' AND encode(sha256(convert_to(b.text,'UTF8')),'hex')=b.content_hash)`;
export const sourceStatus = `CROSS JOIN LATERAL (
  SELECT coalesce(bool_and(CASE s->>'kind'
    WHEN 'block' THEN pd.document_id IS NOT NULL AND dr.id IS NOT NULL
    WHEN 'version' THEN a.id IS NOT NULL AND v.id IS NOT NULL
    WHEN 'run' THEN j.id IS NOT NULL AND x.job_id IS NOT NULL
    ELSE false END),true) AS readable,
    coalesce(bool_or(CASE s->>'kind'
      WHEN 'block' THEN d.status<>'active' OR d.current_revision_id IS DISTINCT FROM dr.id OR ${intact} IS NOT TRUE
      WHEN 'version' THEN a.head_id IS DISTINCT FROM v.id OR v.sha256 IS DISTINCT FROM s->>'sha256'
      WHEN 'run' THEN j.event_cursor::text IS DISTINCT FROM s->>'event_cursor'
      ELSE true END),false) AS stale,
    coalesce(jsonb_agg(CASE WHEN $2::boolean AND s->>'kind'='block' AND ${intact}
      THEN s || jsonb_build_object('title',d.title,'quote',b.text,'locator',b.locator)
      ELSE s END ORDER BY ord),'[]'::jsonb) AS sources
  FROM jsonb_array_elements(r.sources) WITH ORDINALITY AS source(s,ord)
  LEFT JOIN project_documents pd ON pd.project_id=e.project_id AND pd.document_id=(s->>'document_id')::uuid
  LEFT JOIN documents d ON d.id=pd.document_id AND d.workspace_id=p.workspace_id
  LEFT JOIN document_revisions dr ON dr.document_id=d.id AND dr.id=(s->>'revision_id')::uuid
  LEFT JOIN document_indexes i ON i.revision_id=dr.id
  LEFT JOIN source_blocks b ON b.document_id=d.id AND b.revision_id=dr.id AND b.id=(s->>'source_block_id')::uuid
  LEFT JOIN work_artifacts a ON a.project_id=e.project_id AND a.id=(s->>'artifact_id')::uuid
  LEFT JOIN work_versions v ON v.artifact_id=a.id AND v.id=(s->>'version_id')::uuid AND v.sealed_at IS NOT NULL
  LEFT JOIN research_jobs j ON j.project_id=e.project_id AND j.workspace_id=p.workspace_id
    AND j.kind='external_run' AND j.id=(s->>'run_id')::uuid
  LEFT JOIN executor_runs x ON x.job_id=j.id
) evidence`;
