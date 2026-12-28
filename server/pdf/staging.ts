import { transaction } from '../db.js';

/**
 * Only queued/running attempts can resume. Terminal attempts release staging at
 * maintenance passes (at startup and every five minutes, 100 jobs per batch).
 * An explicit retry after cleanup starts at page one; published indexes remain.
 */
export async function cleanupPdfIndexStaging(): Promise<void> {
  await transaction(async client => {
    await client.query(`WITH terminal AS (
      SELECT j.id FROM research_jobs j WHERE j.status IN ('failed','cancelled','succeeded')
        AND EXISTS(SELECT 1 FROM pdf_index_pages p WHERE p.job_id=j.id)
      ORDER BY j.updated_at LIMIT 100 FOR UPDATE OF j SKIP LOCKED
    ) DELETE FROM pdf_index_pages p USING terminal WHERE p.job_id=terminal.id`);
  });
}
