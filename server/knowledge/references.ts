import { isDeepStrictEqual } from 'node:util';
import { db, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { inProject } from '../research/science/evidence.js';
import { selectedKnowledge, type Pin, type SelectedKnowledge } from './contracts.js';
import { queryKnowledge } from './query.js';
import { pinSources, sourceStatus, type SourceScope } from './sources.js';
import type { ResearchJob } from '../research/types.js';

type SourceJob = Pick<ResearchJob, 'id' | 'project_id'> & Partial<Pick<ResearchJob, 'kind' | 'payload'>>;

const changed = () => new HttpError(403, 'knowledge_changed', '知识依据已更新或无权读取，请重新检索');
const workflowReferences = `SELECT DISTINCT (ref->>'entry_id')::uuid AS entry_id,(ref->>'version')::int AS version,
    ref->>'content_hash' AS hash
  FROM task_steps t CROSS JOIN LATERAL jsonb_array_elements(t.output->'references') ref
  WHERE t.job_id=$1 AND t.status='succeeded' AND t.tool='workflow.knowledge'`;
const taskReferences = (pins: string) => `SELECT (ref->>'entry_id')::uuid AS entry_id,(ref->>'version')::int AS version,
  ref->>'content_hash' AS hash FROM jsonb_array_elements(${pins}) ref`;

function referencesFor(job: SourceJob) {
  if (job.kind !== 'research_task') return { sql: workflowReferences, value: job.id };
  const selection = selectedKnowledge.safeParse(job.payload?.knowledge);
  if (!job.project_id || !selection.success) throw changed();
  return { sql: taskReferences('$1::jsonb'), value: JSON.stringify(selection.data) };
}

/** Resolve exactly the user's selection, in order. Never expand a query at
 * execution time or send linked sources, reviewer notes or pending edits. */
export async function readTaskKnowledge(user: User, projectId: string, pins: SelectedKnowledge, within?: string) {
  return inProject(user, projectId, false, async scope => {
    const { items } = await queryKnowledge(scope, {
      status: 'confirmed', scope: within, entry_ids: pins.map(pin => pin.entry_id), limit: pins.length,
    });
    const context = pins.map(pin => {
      const row = items.find(item => item.entry_id === pin.entry_id.toLowerCase());
      if (!row || row.version !== pin.version || row.content_hash !== pin.content_hash) throw changed();
      return { ...pin, entry_id: row.entry_id, title: row.title, content: row.content };
    });
    const bytes = context.reduce((sum, item) => sum + Buffer.byteLength(item.title) + Buffer.byteLength(item.content), 0);
    if (bytes > 16384) throw new HttpError(400, 'invalid_task', '所选项目知识的标题与正文合计最多 16 KiB');
    return context;
  });
}

/** Keep a new submission or retry bound to the same membership, evidence
 * and approved heads even if its INSERT or UPDATE waits for another writer. */
export async function withCurrentKnowledge<T>(user: User, job: SourceJob, write: (client: PoolClient) => Promise<T>) {
  if (!job.project_id) throw changed();
  return inProject(user, job.project_id, false, async scope => {
    await lockReferences(job, scope);
    const result = await write(scope.client);
    await checkReferences(job, scope.client, true);
    return result;
  });
}

// The terminal transaction takes the same entry-before-source locks as
// knowledge review. Multiple searches and entries can cite the same source.
// Deduplicate identical pins before pinSources locks each source class by ID.
export async function lockReferences(job: SourceJob, scope: SourceScope) {
  const { sql, value } = referencesFor(job);
  const rows = await scope.client.query<{ pin: Pin }>(`WITH refs AS (${sql}), locked AS MATERIALIZED (
      SELECT r.sources FROM refs JOIN knowledge_entries e ON e.id=refs.entry_id AND e.project_id=$2
      JOIN knowledge_revisions r ON r.entry_id=e.id AND r.version=refs.version
      ORDER BY e.id,r.version FOR SHARE OF e,r
    ) SELECT DISTINCT pin FROM locked CROSS JOIN LATERAL jsonb_array_elements(locked.sources) AS s(pin)`,
  [value, scope.projectId]);
  const pins = rows.rows.map(row => row.pin);
  try {
    if (!isDeepStrictEqual(await pinSources(scope, pins), pins)) throw changed();
  } catch (error) {
    if (error instanceof HttpError && ['knowledge_source_changed', 'duplicate_source'].includes(error.code)) throw changed();
    throw error;
  }
  // READ COMMITTED must re-evaluate the evidence after any lock waits.
  await checkReferences(job, scope.client, true);
}

// SQL fragments below are internal only. sourceStatus consumes $2 (include
// source text), always false here. Both paths check the same referenced pins.
function unavailable(sql: string, project: string, current: string) {
  return `EXISTS (SELECT FROM (${sql}) refs WHERE NOT EXISTS (
      SELECT FROM knowledge_entries e JOIN knowledge_revisions r ON r.entry_id=e.id
      JOIN projects p ON p.id=e.project_id ${sourceStatus}
      WHERE e.project_id=${project} AND e.id=refs.entry_id AND r.version=refs.version
        AND r.content_hash=refs.hash AND evidence.readable
        AND (NOT ${current} OR (p.status='active' AND e.archived_at IS NULL AND r.version=e.confirmed_version
          AND r.decision='approved' AND r.conflict='' AND NOT evidence.stale
          AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())))
    ))`;
}

// For proposal lists, correlate with the task row before applying LIMIT.
export const unavailableTaskKnowledge = unavailable(taskReferences("task.payload->'knowledge'"), 'task.project_id', 'TRUE');

// History may show a superseded version. A new run may not rely on it.
export async function checkReferences(job: SourceJob, client: PoolClient | typeof db = db, current = false) {
  const { sql, value } = referencesFor(job);
  const unreadable = await client.query(`SELECT 1 WHERE ${unavailable(sql, '$3', '$4')}`,
    [value, false, job.project_id, current]);
  if (unreadable.rowCount) throw changed();
}

// Call after lockReferences. A caller may wait for another lock before its
// final send or publication. Bind that final guard to the earliest deadline.
export async function referenceDeadline(client: PoolClient, job: SourceJob): Promise<string|null> {
  const {sql,value} = referencesFor(job);
  const {rows:[row]} = await client.query<{deadline:string|null}>(`WITH refs AS (${sql})
    SELECT min(r.expires_at)::text AS deadline FROM refs
    JOIN knowledge_revisions r ON r.entry_id=refs.entry_id AND r.version=refs.version`,[value]);
  return row.deadline;
}
