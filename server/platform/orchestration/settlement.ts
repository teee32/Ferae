import { checkRunExpiry } from '../../constraints/approvals.js';
import { transaction, type PoolClient } from '../../db.js';
import { HttpError } from '../../errors.js';
import { saveMemoryUse } from '../../memory/bridge.js';
import { validateTarget } from '../../runs/versions.js';
import { intentMeter, reportUsage, settleUsage, sum, zero } from './budget.js';
import { parseResult, planTasks, rejectMemoryTransfer } from './policy.js';
import { missingModelReceipt } from './reconciliation.js';
import { authorize, checkLeaseDeadline, closeAttempt, fence, maxUnknownChecks, type Claim } from './scheduler.js';
import { addTask, emit, reconcile } from './store.js';
import type { AgentBudget, AgentHost, AgentReport, AgentRequest, AgentResult, AgentSuccess, ModelCheckpoint } from './types.js';

async function verifyResult(client: PoolClient, claim: Claim, result: AgentResult) {
  const ids = new Set(result.version_ids);
  if (result.version_id) ids.add(result.version_id);
  if (ids.size > 64) throw new HttpError(409, 'invalid_agent_output', '任务输出版本过多');
  if (ids.size) {
    await validateTarget(client, {
      project_id: claim.group.project_id, kind: '', input_version_ids: [...ids],
      artifact_id: null, expected_version_id: null,
    });
  }
  if (result.artifact_id && (!result.version_id || !(await client.query(
    'SELECT 1 FROM work_versions WHERE id=$1 AND artifact_id=$2', [result.version_id, result.artifact_id],
  )).rowCount)) throw new HttpError(409, 'invalid_agent_output', '输出版本与产物不匹配');
}

/** Revocation can race a metered response. The ledger guard correctly
 * prevents the response from being stored. Under the existing lease fence
 * retain only the bounded difference from this attempt's verified totals. */
async function pendingModelMeter(client: PoolClient, claim: Claim, usage: Partial<AgentBudget>) {
  if (!claim.task.spec.model_tools || !usage.model_calls || usage.tool_calls == null
    || usage.input_tokens == null || usage.output_tokens == null) return;
  const { rows } = await client.query<{
    seq: number; kind: string; status: string; usage: Partial<AgentBudget>; reserved: Partial<AgentBudget>;
  }>(`SELECT seq,kind,status,usage,reserved FROM task_steps
    WHERE job_id=$1 AND attempt=$2 AND seq>1 ORDER BY seq`, [claim.task.job_id, claim.attempt]);
  const last = rows.pop();
  if (!last || last.kind !== 'model' || last.status !== 'started' || last.reserved.model_calls !== 1
    || rows.some(step => step.status !== 'succeeded')) return;
  const prior = sum(rows.map(step => step.usage));
  if (usage.model_calls !== prior.model_calls + 1 || usage.tool_calls !== prior.tool_calls) return;
  const input_tokens = usage.input_tokens - prior.input_tokens;
  const output_tokens = usage.output_tokens - prior.output_tokens;
  if (!Number.isSafeInteger(input_tokens) || !Number.isSafeInteger(output_tokens)
    || input_tokens < 0 || input_tokens > (last.reserved.input_tokens ?? -1)
    || output_tokens < 0 || output_tokens > (last.reserved.output_tokens ?? -1)) return;
  return { seq: last.seq, meter: { model_calls: 1, input_tokens, output_tokens } };
}

async function settleTask(
  client: PoolClient, claim: Claim, state: 'failed' | 'succeeded',
  bill: AgentBudget, usage: Partial<AgentBudget>, result?: AgentResult, code?: string,
) {
  const { task } = claim;
  await client.query(`UPDATE agent_tasks SET phase=$2,usage=$3,charged=$4,
    finished_at=clock_timestamp(),reservation=NULL,reserved_at=NULL WHERE job_id=$1`,
  [task.job_id, state, reportUsage(task.usage, usage), sum([task.charged, bill])]);
  const meter = intentMeter(task.spec, bill);
  const pending = state === 'failed' && (code === 'authorization_required' || code === 'access_changed')
    ? await pendingModelMeter(client, claim, usage) : undefined;
  // A private reply may echo its background. Keep only one revocable copy
  // in the job result. The step retains its receipt and measured usage.
  await client.query(`UPDATE task_steps SET status=$2,reason_code=$3,
    usage=CASE WHEN seq=1 THEN $4::jsonb WHEN attempt=$6 AND seq=$7 THEN $8::jsonb ELSE reserved END,
    output=CASE WHEN seq=1 THEN $5::jsonb END,
    finished_at=clock_timestamp() WHERE job_id=$1 AND status='started'`,
  [task.job_id, state, code, meter, claim.memory ? null : result, claim.attempt, pending?.seq, pending?.meter]);
  // Use this attempt's counts only. An earlier, definitively refused turn
  // may already have spent a conservative reservation without any metering.
  const unconfirmedModel = state === 'failed' && task.spec.provider_id && !task.pin.idempotent
    ? missingModelReceipt(bill, usage, code) : undefined;
  await closeAttempt(client, claim, state, code, result, { unconfirmedModel });
}

function roleReceipt(claim: Claim, planned: Claim['agents'], selected: string[]) {
  const chosen = new Set(selected);
  const expanded = new Set(planned.map(({ spec }) => spec.key));
  return {
    selected: [...chosen],
    prerequisites: [...expanded].filter(key => !chosen.has(key)),
    omitted: claim.agents.map(({ spec }) => spec.key).filter(key => !expanded.has(key)),
  };
}

export async function succeed(
  host: AgentHost, claim: Claim, request: AgentRequest, report: AgentSuccess,
) {
  const { task } = claim;
  const selecting = task.spec.kind === 'plan' && task.spec.plan_format === 'select_roles';
  if ((report.proposals !== undefined && (task.spec.kind !== 'plan' || selecting)) ||
      (report.selected_roles !== undefined && !selecting))
    throw new HttpError(409, 'delegation_forbidden', '协调者只能按已授权的规划方式派发子任务');
  const planned = task.spec.kind === 'plan'
    ? planTasks(task.spec, claim.agents, selecting ? report.selected_roles : report.proposals) : [];
  // Freeze the initial selection in the same transaction as its expanded
  // tasks. A manual addition or cancellation must never rewrite this receipt.
  const receipt = report.selected_roles && roleReceipt(claim, planned, report.selected_roles);
  if ((report.output || report.outputs) && !host.publish)
    throw new HttpError(409, 'publisher_required', '宿主不支持发布产物');
  if (claim.memory && (report.output || report.outputs || report.execution ||
      Object.keys(report.result).some(key => key !== 'text'))) rejectMemoryTransfer();
  parseResult(report.result);
  await transaction(async client => {
    const { group, deadline } = await fence(client, claim);
    const actor = await authorize(client, host, claim);
    request.signal.throwIfAborted();
    if (planned.length) {
      // An invalid grant, graph or permission expansion rejects the entire plan.
      for (const [i, prepared] of planned.entries())
        await addTask(client, group, actor, prepared, i + 1, host);
      // Both a concurrent manual pause and a review request stop admission.
      // Advancing the revision invalidates any pre-plan resume, even when
      // the group was already paused. Individual approvals stay independent.
      if (task.spec.review_plan) group.status = 'paused';
      await client.query('UPDATE agent_groups SET revision=revision+1,status=$2 WHERE id=$1', [group.id, group.status]);
    }
    const result = parseResult(host.publish && !claim.memory
      ? await host.publish(client, request, report) : report.result, receipt);
    await verifyResult(client, claim, result);
    if (report.execution) await host.record?.(client, request, report);
    const { bill, usage } = settleUsage(claim.reservation, report.usage,
      (Date.now() - claim.reservedAt) / 1000, true);
    request.signal.throwIfAborted();
    await settleTask(client, claim, 'succeeded', bill, usage, result);
    await emit(client, group, 'succeeded', task.spec.key);
    await reconcile(client, group, true);
    if (planned.length && task.spec.review_plan) await emit(client, group, 'plan_review', task.spec.key, 'paused');
    if (claim.memory) {
      await saveMemoryUse(client, actor, claim.memory, [{ kind: 'agent_job', id: task.job_id }]);
      await authorize(client, host, claim);
    }
    await checkRunExpiry(client, task.spec);
    await checkLeaseDeadline(client, deadline);
    request.signal.throwIfAborted();
  });
}

export async function fail(
  claim: Claim, code: string, dispatched: boolean, actual?: Partial<AgentBudget> | ModelCheckpoint, cancel = false,
  receipt?: { host: AgentHost; request: AgentRequest; report: AgentReport },
) {
  await transaction(async client => {
    const { group, deadline } = await fence(client, claim);
    if (receipt?.report.execution && receipt.host.record) {
      await authorize(client, receipt.host, claim);
      receipt.request.signal.throwIfAborted();
      await receipt.host.record(client, receipt.request, receipt.report);
      receipt.request.signal.throwIfAborted();
    }
    const seconds = (Date.now() - claim.reservedAt) / 1000;
    // Invalid host telemetry cannot buy back quota or trap the row in a retry loop.
    let accounting;
    try {
      accounting = dispatched ? settleUsage(claim.reservation, actual, seconds, false) : { bill: zero, usage: {} };
      if (dispatched && (claim.task.spec.model_tools || claim.task.spec.skill) &&
          actual && 'pending_model' in actual && actual.pending_model) {
        // Tool calls are serial and locally counted. A pending model call
        // cannot spend any of them, but may still consume its model budget.
        const { model_calls, input_tokens, output_tokens } = claim.reservation;
        accounting.bill = { ...accounting.bill, model_calls, input_tokens, output_tokens };
        if (!actual.model_calls) {
          accounting.usage = { tool_calls: actual.tool_calls, wall_seconds: accounting.bill.wall_seconds };
        }
      }
    } catch {
      accounting = { bill: claim.reservation, usage: {} };
    }
    await settleTask(client, claim, 'failed', accounting.bill, accounting.usage, undefined, code);
    if (cancel && dispatched && claim.task.pin.external)
      await client.query('UPDATE agent_tasks SET cancel_after=clock_timestamp() WHERE job_id=$1', [claim.task.job_id]);
    await emit(client, group, 'failed', claim.task.spec.key, code);
    await reconcile(client, group, true);
    await checkLeaseDeadline(client, deadline);
  });
}

/** A missing response is not a failed operation. Keep the original run ID,
 * one pending step and its entire reservation for later receipt reconciliation. */
export async function defer(
  claim: Claim, state: 'unknown' | 'waiting_external', mode: 'poll' | 'manual' | 'expired' = 'poll',
) {
  return transaction(async client => {
    const { group, deadline } = await fence(client, claim);
    const checks = mode !== 'poll' ? maxUnknownChecks : state === 'unknown' ? claim.task.checks + 1 : 0;
    await client.query(`UPDATE agent_tasks SET phase=$2,checks=$3,
        cancel_after=CASE WHEN $4 THEN clock_timestamp() ELSE cancel_after END WHERE job_id=$1`,
    [claim.task.job_id, state, checks, mode === 'expired' && claim.task.pin.external]);
    await closeAttempt(client, claim, state, state === 'unknown' ? 'outcome_unknown' : undefined,
      undefined, { delayMs: Math.min(10_000, 500 * 2 ** checks) });
    if (claim.task.phase !== state) await emit(client, group, state, claim.task.spec.key);
    await reconcile(client, group);
    await checkLeaseDeadline(client, deadline);
  });
}
