import { transaction, type PoolClient } from '../../db.js';
import { HttpError } from '../../errors.js';
import { canonicalJson, digest } from '../../research/text.js';
import { lockWriter } from '../../runs/versions.js';
import type { User } from '../../types.js';
import { cancelTask, checkCapacity, lockAdmission, terminal } from './admission.js';
import { reconciliation, unresolvedModel } from './reconciliation.js';
import { sum } from './budget.js';
import { checkGraph, parseAction, rejectMemoryTransfer, requestsMemory } from './policy.js';
import {
  addTask, checkInputs, emit, lockGroup, pinInputs, prepare, readGroup, reconcile, retryBlock, taskRows,
  type TaskRow,
} from './store.js';
import type { AgentHost, TaskStatus } from './types.js';

const invalidTransition = () => new HttpError(409, 'invalid_agent_transition', '当前状态不允许这项操作');
const canPause = ['pending', 'ready', 'waiting_approval'];

async function resetPhase(client: PoolClient, task: TaskRow, phase: TaskStatus) {
  await client.query(`UPDATE agent_tasks SET phase=$2,finished_at=NULL,checks=0 WHERE job_id=$1`,
    [task.job_id, phase]);
  await client.query(`UPDATE research_jobs SET status='queued',cancel_requested=false,
    available_at=clock_timestamp(),error_code=NULL,error=NULL,updated_at=clock_timestamp(),progress=$2
    WHERE id=$1`, [task.job_id, { stage: phase }]);
}

export async function actOnGroup(
  host: AgentHost, user: User, id: string, input: unknown, guard?: (client: PoolClient) => Promise<void>,
) {
  const action = parseAction(input);
  const hash = digest(canonicalJson(action));
  // Every committed add advances the revision. A stale request can only
  // replay or conflict; never resolve its possibly revoked adapter again.
  // For concurrent requests pin outside the lock, but defer a pin failure
  // until after the locked ACL and receipt checks below.
  const snapshot = action.task ? await readGroup(user, id, host) : null;
  const added = action.task && snapshot?.revision === action.revision
    ? await prepare(host, user, snapshot.project_id, action.task).catch((error: unknown) => ({ error })) : null;
  await transaction(async client => {
    const group = await lockGroup(client, id);
    if (group.user_id !== user.id) throw new HttpError(404, 'agent_group_not_found', '找不到任务组');
    const actor = await lockWriter(client, user.id, group.project_id);
    await guard?.(client);
    if ((await client.query('SELECT 1 FROM agent_events WHERE group_id=$1 AND request_hash=$2', [id, hash])).rowCount) return;
    if (group.revision !== action.revision)
      throw new HttpError(409, 'revision_conflict', '任务组已由其他客户端修改，请刷新');
    if (added && 'error' in added) throw added.error;
    if (group.status === 'cancelled') throw invalidTransition();
    const tasks = await taskRows(client, group);
    const task = tasks.find(t => t.spec.key === action.task_key);
    if (action.task_key && !task) throw new HttpError(404, 'agent_task_not_found', '找不到子任务');
    if (action.action !== 'cancel') await checkInputs(client, actor, group.project_id, tasks);

    if (action.action === 'retry') {
      const settled = sum(tasks.map(item => item.charged));
      for (const item of task ? [task] : tasks) {
        const blocked = retryBlock(item, group, settled);
        if (blocked) throw new HttpError(409, blocked, blocked === 'retry_limit'
          ? '已达到重试上限' : '任务或任务组的剩余预算不足，无法重试');
        if (unresolvedModel(item))
          throw new HttpError(409, 'reconciliation_unavailable', '模型请求可能已送达，未收到可核对的回执，不能重复派发');
      }
    }
    if (['add', 'retry'].includes(action.action) && ['succeeded', 'partial', 'failed'].includes(group.status)) {
      await lockAdmission(client, user.id);
      await checkCapacity(client, user.id);
    }

    switch (action.action) {
      case 'cancel': {
        if (task && terminal.includes(task.phase)) throw invalidTransition();
        if (!task && tasks.every(t => terminal.includes(t.phase))) throw invalidTransition();
        for (const item of task ? [task] : tasks) await cancelTask(client, group, item);
        if (!task) group.status = 'cancelled';
        break;
      }
      case 'pause': {
        if (task) {
          if (!canPause.includes(task.phase)) throw invalidTransition();
          await resetPhase(client, task, 'paused');
        } else {
          if (!['running', 'unknown', 'waiting_approval'].includes(group.status)) throw invalidTransition();
          // A group pause stops admission. Already-running work can settle.
          group.status = 'paused';
        }
        break;
      }
      case 'resume': {
        if (task) {
          if (task.phase !== 'paused') throw invalidTransition();
          await resetPhase(client, task, 'pending');
        } else {
          if (group.status !== 'paused') throw invalidTransition();
          group.status = 'running';
        }
        break;
      }
      case 'approve': {
        if (!task || task.phase !== 'waiting_approval') throw invalidTransition();
        await host.authorize({
          user: actor, project_id: group.project_id, task: task.spec, pin: task.pin, run_id: task.job_id, client,
        });
        await client.query('UPDATE agent_tasks SET approved_at=clock_timestamp() WHERE job_id=$1', [task.job_id]);
        break;
      }
      case 'retry': {
        const selected = (task ? [task] : tasks).filter(t => ['failed', 'unknown'].includes(t.phase));
        if (!selected.length) throw invalidTransition();
        for (const item of selected) {
          if (item.phase === 'unknown') {
            const { mode } = reconciliation(host, item);
            if (mode === 'expired' || mode === 'unavailable')
              throw new HttpError(409, 'reconciliation_unavailable', mode === 'expired'
                ? '原执行预算已到期，请在执行端核对结果后取消原任务'
                : '当前运行没有可查询的回执，请在执行端核对后取消原任务');
          }
          if (item.cancel_after && item.spec.installation_id)
            throw new HttpError(409, 'cancellation_pending', '执行环境尚未确认上次取消');
          await host.authorize({
            user: actor, project_id: group.project_id, task: item.spec, pin: item.pin, run_id: item.job_id, client,
          });
          // Unknown operations retain their reservation. Only lookup is permitted.
          await resetPhase(client, item, item.phase === 'unknown' ? 'unknown' : 'pending');
        }
        break;
      }
      case 'amend': {
        if (!task || task.submissions || ![...canPause, 'blocked', 'paused'].includes(task.phase))
          throw invalidTransition();
        const spec = { ...task.spec, goal: action.goal! };
        await host.authorize({
          user: actor, project_id: group.project_id, task: spec, pin: task.pin, run_id: task.job_id, client,
        });
        await client.query('UPDATE agent_tasks SET spec=$2,approved_at=NULL WHERE job_id=$1', [task.job_id, spec]);
        break;
      }
      case 'add': {
        if (!added || tasks.some(t => t.spec.kind === 'plan' && t.phase !== 'succeeded')) throw invalidTransition();
        checkGraph([...tasks.map(t => t.spec), added.spec]);
        if ((group.mode === 'dynamic' && requestsMemory(added.spec)) ||
            tasks.some(t => t.progress.private_memory && added.spec.share_from?.includes(t.spec.key)))
          rejectMemoryTransfer();
        await pinInputs(client, actor, group.project_id, added);
        await addTask(client, group, actor, added, tasks.length, host);
        break;
      }
    }
    await client.query('UPDATE agent_groups SET status=$2,revision=revision+1 WHERE id=$1', [id, group.status]);
    await emit(client, group, action.action, action.task_key ?? added?.spec.key, undefined, hash);
    await reconcile(client, group, action.action === 'cancel');
  });
  return readGroup(user, id, host);
}
