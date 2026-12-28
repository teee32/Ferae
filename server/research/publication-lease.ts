import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { ResearchJob } from './types.js';

export const sourceLease = `j.id=$1 AND j.lease_owner=$2 AND j.status='running' AND NOT j.cancel_requested
  AND j.user_id=$3 AND j.workspace_id=$4 AND j.document_id=$5 AND j.revision_id=$6
  AND j.project_id IS NOT DISTINCT FROM $7 AND j.kind=$8`;
export const sourceIdentity = (job: ResearchJob) => [
  job.id, job.lease_owner, job.user_id, job.workspace_id, job.document_id, job.revision_id, job.project_id, job.kind,
];

/** Acquire the publishing fence and recheck the same owner and input immediately
 * before commit. Check the database clock after any wait on a locked row. */
export async function assertPublishLease(client: PoolClient, job: ResearchJob, lock = false): Promise<void> {
  const valid = await client.query(`WITH held AS MATERIALIZED (
    SELECT j.lease_until FROM research_jobs j WHERE ${sourceLease} ${lock ? 'FOR UPDATE' : ''}
  ) SELECT 1 FROM held WHERE lease_until>clock_timestamp()`, sourceIdentity(job));
  if (!valid.rowCount) throw new HttpError(409, 'job_cancelled', '任务已取消或租约已失效');
}

/** Close only a top-level, complete source result while its publication
 * transaction holds the job, grants and revision. A locked or missing attempt
 * must not turn an expired lease into a new visible index. */
export async function finishPublishedSource(client: PoolClient, job: ResearchJob, result: unknown): Promise<void> {
  if (job.kind !== 'parse' && job.kind !== 'index_enrichment') throw new Error('Not a source publication');
  const closed = await client.query(`WITH held AS MATERIALIZED (
      SELECT j.id,j.lease_until FROM research_jobs j JOIN research_job_attempts a
        ON a.job_id=j.id AND a.attempt=j.attempts AND a.lease_owner=j.lease_owner AND a.finished_at IS NULL
      WHERE ${sourceLease} AND j.attempts=$9 FOR UPDATE OF j,a
    ), finished AS (
      UPDATE research_jobs j SET status='succeeded', result=$10::jsonb, error=NULL, error_code=NULL,
        lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp(),available_at=clock_timestamp()+interval '30 seconds'
      FROM held h WHERE j.id=h.id AND h.lease_until>clock_timestamp() RETURNING j.id,h.lease_until
    ), attempt AS (
      UPDATE research_job_attempts a SET status='succeeded',finished_at=clock_timestamp(),error_code=NULL
      FROM finished f WHERE a.job_id=f.id AND a.attempt=$9 AND a.lease_owner=$2 AND a.finished_at IS NULL
      RETURNING f.lease_until
    ) SELECT 1 FROM attempt WHERE lease_until>clock_timestamp()`, [...sourceIdentity(job), job.attempts, JSON.stringify(result)]);
  if (closed.rowCount !== 1) throw new HttpError(409, 'job_cancelled', '任务已取消或租约已失效');
}

/** Record the exact publishing job even when the source bytes are identical.
 * Use the publication clock, not the start of a long staging transaction. Never infer authority from a hash. */
export async function publishSourceIndex(client: PoolClient, job: ResearchJob, parser: string, fingerprint: string,
  count: number, warnings: string[]): Promise<void> {
  await client.query(`WITH published AS (
    INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count,warnings,indexed_at)
    VALUES($1,$2,$3,$4,$5,clock_timestamp()) ON CONFLICT(revision_id) DO UPDATE
    SET parser_version=$2,fingerprint=$3,block_count=$4,warnings=$5,indexed_at=clock_timestamp()
    RETURNING revision_id,fingerprint,indexed_at
  ) INSERT INTO document_index_publishers(revision_id,publish_job_id,source_fingerprint,indexed_at)
    SELECT revision_id,$6,fingerprint,indexed_at FROM published
    ON CONFLICT(revision_id) DO UPDATE SET publish_job_id=excluded.publish_job_id,
      source_fingerprint=excluded.source_fingerprint,indexed_at=excluded.indexed_at`,
  [job.revision_id, parser, fingerprint, count, JSON.stringify(warnings), job.id]);
}
