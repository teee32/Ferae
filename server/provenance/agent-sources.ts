import type { PoolClient } from '../db.js';

// The platform may be installed after the API starts. Check the current schema
// once per graph, never the public fallback schema of a different installation.
export async function hasAgentTables(client: PoolClient) {
  const { rows } = await client.query<{ installed: boolean }>(`SELECT
    bool_and(to_regclass(format('%I.%I',current_schema(),name)) IS NOT NULL) AS installed
    FROM unnest(ARRAY['agent_groups','agent_tasks','agent_outputs','agent_proposals']) names(name)`);
  return rows[0].installed;
}

// Both lookups are unique by version. Run them only after the bounded walks.
export const agentLinks = `
    LEFT JOIN agent_outputs ao ON ao.version_id=v.id
    LEFT JOIN agent_proposals ap ON ap.applied_id=v.id`;

// Only the first output carries run_id. The host seals the other files with
// a name-bound request key and the byte digest, then records every output in
// the same transaction. Require the primary receipt even for a secondary file.
const output = `ap.id IS NULL AND v.parent_id IS NULL AND NOT (t.spec ? 'edit_version_id')
  AND jsonb_typeof(job.result->'version_ids')='array' AND (job.result->'version_ids') ? v.id::text
  AND EXISTS (
    SELECT FROM work_versions main
    JOIN work_artifacts artifact ON artifact.id=main.artifact_id AND artifact.project_id=$1
    JOIN agent_outputs first_file ON first_file.version_id=main.id AND first_file.job_id=job.id
    WHERE main.run_id=job.id AND main.author_id=v.author_id AND main.sealed_at IS NOT NULL
      AND main.parent_id IS NULL AND main.external_client_id IS NULL AND main.input_ids=v.input_ids
      AND main.id::text=job.result->>'version_id' AND main.id::text=job.result#>>'{version_ids,0}'
      AND main.artifact_id::text=job.result->>'artifact_id'
      AND (main.id=v.id OR (v.run_id IS NULL AND v.request_hash=v.sha256
        AND v.request_key=encode(sha256(convert_to('agent/'||job.id::text||'/'||ao.name,'UTF8')),'hex')))
  )`;

// A reviewer can accept against a newer head. The original base must still
// be a sealed input of this artifact, but need not be the immediate parent.
const accepted = `ao.version_id IS NULL AND v.run_id=ap.job_id AND p.id IS NOT NULL
  AND ap.id::text=job.result->>'proposal_id' AND cardinality(ap.selection)>0
  AND ap.input_ids=v.input_ids AND ap.base_id=ANY(v.input_ids)
  AND ap.base_id::text=t.spec->>'edit_version_id'
  AND EXISTS (SELECT FROM work_versions base
    WHERE base.id=ap.base_id AND base.artifact_id=v.artifact_id AND base.sealed_at IS NOT NULL)`;

// Group state can be partial or cancelled after a successful task. Attribute
// its sealed version without exposing the private task, group, or receipt.
export const agentOrigin = `
      WHEN ao.version_id IS NOT NULL OR ap.applied_id IS NOT NULL THEN CASE
        WHEN v.external_client_id IS NULL AND EXISTS (
          SELECT FROM agent_tasks t JOIN agent_groups g ON g.id=t.group_id
          JOIN research_jobs job ON job.id=t.job_id
          WHERE t.job_id=coalesce(ao.job_id,ap.job_id) AND t.phase='succeeded'
            AND g.project_id=$1 AND g.user_id=v.author_id
            AND job.project_id=$1 AND job.workspace_id=$5 AND job.user_id=v.author_id
            AND job.queue='agent' AND job.kind='agent_task' AND job.status='succeeded' AND NOT job.cancel_requested
            AND job.payload->>'group_id'=g.id::text AND job.payload->>'task_key'=t.task_key
            AND t.spec->>'key'=t.task_key
            -- Direct inputs are ordered. Shared predecessors can append
            -- their released versions after the author's explicit selection.
            AND CASE WHEN coalesce(t.spec->'share_from','[]')='[]'
              THEN coalesce(t.spec->'input_version_ids','[]')=to_jsonb(v.input_ids)
              WHEN t.spec->'input_version_ids' IS NULL THEN TRUE
              WHEN jsonb_typeof(t.spec->'input_version_ids')='array'
              THEN t.spec->'input_version_ids'=to_jsonb(v.input_ids[1:jsonb_array_length(t.spec->'input_version_ids')])
            END
            AND ((${output}) OR (${accepted}))
        ) THEN 'agent' END
      -- Missing output metadata must not turn a host-keyed secondary file
      -- into a manual upload. This signature alone never grants attribution.
      WHEN v.run_id IS NULL AND v.external_client_id IS NULL AND v.request_hash=v.sha256
        AND v.request_key ~ '^[a-f0-9]{64}$' THEN NULL`;
