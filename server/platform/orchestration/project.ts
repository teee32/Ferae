import type { PoolClient } from '../../db.js';
import { HttpError } from '../../errors.js';

const busy = () => new HttpError(409, 'PROJECT_HAS_AGENT_TASKS',
  '项目中的协作任务仍在进行或等待处理。请先完成任务、核对取消结果，或归档项目。');

/**
 * The caller holds the project FOR UPDATE until the cascade commits. New
 * groups take a shared project lock on admission. Existing groups can also
 * be re-opened, and their action handlers lock the group *before* checking
 * project access. Do not wait on that inverse order or skip a locked group.
 */
export async function guardAgentProjectDeletion(client: PoolClient, project: string) {
  try {
    // Include the terminal rows. A pending retry or add can re-open one.
    await client.query(`SELECT count(*) FROM (
      SELECT id FROM agent_groups WHERE project_id=$1 FOR UPDATE NOWAIT
    ) locked`, [project]);
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') throw busy();
    throw error;
  }

  // Use a fresh snapshot after acquiring the locks. Even an already
  // cancelled group may own the only durable stop request for a remote run.
  const pending = await client.query(`SELECT 1 FROM agent_groups g
    WHERE g.project_id=$1 AND (
      g.status NOT IN ('succeeded','failed','partial','cancelled') OR EXISTS (
        SELECT 1 FROM agent_tasks t WHERE t.group_id=g.id AND t.cancel_after IS NOT NULL
      )
    ) LIMIT 1`, [project]);
  if (pending.rowCount) throw busy();
}
