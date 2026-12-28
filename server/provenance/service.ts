import { getProject } from '../access.js';
import { HttpError } from '../errors.js';
import { inProject } from '../research/science/evidence.js';
import type { User } from '../types.js';
import { oneOf, uuid } from '../validation.js';
import { agentLinks, agentOrigin, hasAgentTables } from './agent-sources.js';

const limit = 512;
const unavailable = () => new HttpError(409, 'provenance_incomplete', '不能核验完整来源，无法生成清单');

// UNION deduplicates by version, including diamonds and repeated inputs. Bound
// both walks before any sort or aggregate. Every hop stays in the same project.
// The two walks and all head comparisons share a single statement snapshot.
const graph = (agents: boolean) => `
  WITH RECURSIVE affected(id) AS (
    SELECT v.id FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id
      WHERE a.project_id=$1 AND v.id=$2 AND v.sealed_at IS NOT NULL
    UNION
    SELECT v.id FROM affected d
      JOIN work_versions v ON v.input_ids @> ARRAY[d.id]
      JOIN work_artifacts a ON a.id=v.artifact_id
      WHERE $3 AND a.project_id=$1 AND v.sealed_at IS NOT NULL AND cardinality(v.input_ids)>0
  ), downstream AS MATERIALIZED (SELECT id FROM affected LIMIT $4),
  ancestry(id) AS (
    SELECT id FROM downstream
    UNION
    SELECT v.id FROM ancestry d
      JOIN work_versions child ON child.id=d.id
      JOIN work_versions v ON v.id=ANY(child.input_ids)
      JOIN work_artifacts a ON a.id=v.artifact_id
      WHERE a.project_id=$1 AND v.sealed_at IS NOT NULL
  ), versions AS MATERIALIZED (SELECT id FROM ancestry LIMIT $4)
  SELECT v.id,v.artifact_id,a.kind,v.author_id,v.input_ids AS input_version_ids,
    h.id AS head_id,p.id AS parent_id,v.sha256,v.byte_size::float8 AS byte_size,v.sealed_at,
    CASE ${agents ? agentOrigin : ''}
      WHEN v.run_id IS NOT NULL THEN CASE
        WHEN j.kind='workflow' AND x.job_id IS NULL THEN 'workflow'
        WHEN j.kind='external_run' AND x.job_id IS NOT NULL
          AND (x.external_client_id IS NULL OR ec.id IS NOT NULL) THEN 'executor'
      END
      WHEN v.external_client_id IS NULL THEN 'upload'
      -- Both external namespaces are written by the host. A manual upload
      -- cannot claim them using a look-alike Idempotency-Key alone.
      WHEN ec.id IS NOT NULL AND v.parent_id IS NULL
        AND starts_with(v.request_key,'external:'||ec.id::text||':') THEN 'client_upload'
      WHEN ec.id IS NOT NULL AND p.input_ids=v.input_ids AND EXISTS (
        SELECT 1 FROM external_edit_proposals e
        WHERE e.version_id=p.id AND e.result_version_id=v.id AND e.project_id=$1 AND e.client_id=ec.id
          AND e.status='accepted' AND e.reviewed_by IS NOT NULL AND e.reviewed_at IS NOT NULL
          AND e.operation_hash=v.request_hash AND v.request_key='external-edit:'||e.id::text
      ) THEN 'client_edit'
    END AS origin,
    CASE WHEN j.kind='external_run' AND x.job_id IS NOT NULL THEN jsonb_build_object(
      'id',j.id,'tool',j.payload->>'tool','version',j.payload->>'version',
      'environment',j.payload->>'environment','submitted_at',j.created_at,'execution_ms',x.execution_ms
    ) END AS run,
    coalesce(c.checks,'[]') AS checks,d.id IS NOT NULL AS affected
  FROM versions s
    JOIN work_versions v ON v.id=s.id
    JOIN work_artifacts a ON a.id=v.artifact_id AND a.project_id=$1
    LEFT JOIN downstream d ON d.id=s.id
    LEFT JOIN work_versions p ON p.id=v.parent_id AND p.artifact_id=a.id AND p.sealed_at IS NOT NULL
    LEFT JOIN work_versions h ON h.id=a.head_id AND h.artifact_id=a.id AND h.sealed_at IS NOT NULL
    LEFT JOIN version_checks c ON c.version_id=v.id
    ${agents ? agentLinks : ''}
    LEFT JOIN research_jobs j ON j.id=v.run_id AND j.project_id=$1 AND j.workspace_id=$5
      AND j.status='succeeded' AND j.user_id=v.author_id AND v.external_client_id IS NULL
      AND ((j.kind='external_run' AND j.result->>'version_id'=v.id::text AND j.result->>'artifact_id'=a.id::text
        AND j.payload->>'kind'=a.kind AND j.payload->'input_version_ids'=to_jsonb(v.input_ids))
      OR (j.kind='workflow' AND a.kind='workflow-report' AND v.parent_id IS NULL AND j.payload ? 'visual'
        AND j.result->'published'->>'version_id'=v.id::text AND j.result->'published'->>'artifact_id'=a.id::text))
    LEFT JOIN executor_runs x ON x.job_id=j.id
    -- Keep historical attribution after revocation. Never expose the client,
    -- private workflow parameters or an edit rationale to project readers.
    LEFT JOIN external_clients ec ON ec.id=coalesce(v.external_client_id,x.external_client_id)
      AND ec.project_id=$1 AND ec.user_id=v.author_id
  ORDER BY v.sealed_at,v.id`;

type Version = {
  id: string; artifact_id: string; kind: string; author_id: string;
  input_version_ids: string[]; head_id: string; parent_id: string | null;
  sha256: string; byte_size: number; sealed_at: Date;
  origin: 'upload' | 'client_upload' | 'client_edit' | 'executor' | 'workflow' | 'agent' | null;
  run: { id: string; tool: string; version: string; environment: string; submitted_at: string; execution_ms: number | null } | null;
  checks: { constraint_id: string; revision: number; source_version_id?: string }[];
  affected: boolean;
};

function annotate(rows: Version[], selected: string) {
  if (!rows.length) throw new HttpError(404, 'version_not_found', '找不到产物版本');
  if (rows.length > limit) throw new HttpError(413, 'provenance_too_large', '来源图超过 512 个版本，请仅查询上游或选择较小的子图');
  const versions = new Map(rows.map(row => [row.id, row]));
  const staleInputs = new Map<string, string[]>();
  const active = new Set<string>();
  const upstream = new Set<string>();
  // A node's own head changing does not invalidate its original inputs.
  // Propagate old inputs through intermediate outputs, even current ones.
  function visit(id: string, fromSelected: boolean): boolean {
    const row = versions.get(id);
    if (!row?.head_id || active.has(id)) throw unavailable();
    if (fromSelected) upstream.add(id);
    if (!staleInputs.has(id)) {
      active.add(id);
      const stale = [...new Set(row.input_version_ids)].filter(input => visit(input, fromSelected));
      staleInputs.set(id, stale);
      active.delete(id);
    }
    return row.head_id !== id || staleInputs.get(id)!.length > 0;
  }
  visit(selected, true);
  for (const row of rows) visit(row.id, false);
  return rows.map(({ affected, origin, ...row }) => {
    if (!origin || (origin === 'executor') !== Boolean(row.run)) throw unavailable();
    return {
      ...row, origin, stale_input_ids: staleInputs.get(row.id)!,
      relation: row.id === selected ? 'selected' : affected ? 'downstream' : upstream.has(row.id) ? 'upstream' : 'dependency',
    };
  });
}

export function provenance(actor: User, project: string, version: string, requested: unknown = 'impact') {
  const id = uuid(version).toLowerCase();
  const scope = oneOf(requested, ['impact', 'inputs'], 'scope');
  return inProject(actor, uuid(project).toLowerCase(), false, async ({ client, user, projectId }) => {
    const { can_write } = await getProject(user, projectId, false, client);
    const sql = graph(await hasAgentTables(client));
    const { rows } = await client.query<Version>(sql, [projectId, id, scope === 'impact', limit + 1, user.workspace_id]);
    return { project_id: projectId, version_id: id, scope, can_write, nodes: annotate(rows, id) };
  });
}
