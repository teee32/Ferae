import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';

export const versionConflict = () => new HttpError(409, 'version_conflict', '产物已修改，请获取当前版本后合并');

// Cancellation is usable by research without loading any executor, project
// tool registry, package parser or publication adapter.
export async function discardDrafts(
  client: PoolClient,
  filter: 'expired' | 'user' | 'run',
  id?: string,
  user?: string,
) {
  const predicate =
    filter === 'expired'
      ? "created_at<now()-interval '24 hours'"
      : filter === 'user'
        ? 'id=$1 AND author_id=$2 AND run_id IS NULL'
        : 'run_id=$1';
  const deleted = await client.query(
    `DELETE FROM work_versions WHERE sealed_at IS NULL AND ${predicate} RETURNING artifact_id`,
    filter === 'expired' ? [] : filter === 'user' ? [id, user] : [id],
  );
  if (!deleted.rowCount && filter === 'user') throw versionConflict();
  if (deleted.rowCount)
    await client.query(
      `DELETE FROM work_artifacts a WHERE a.id=ANY($1::uuid[]) AND head_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM work_versions WHERE artifact_id=a.id)`,
      [deleted.rows.map((row) => row.artifact_id)],
    );
}
