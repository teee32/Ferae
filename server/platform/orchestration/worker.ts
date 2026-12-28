import { db } from '../../db.js';
import { mayHaveWork } from '../../scheduling/idle.js';
import { HttpError } from '../../errors.js';
import { withProcessingContext } from '../../processing/context.js';
import { TaskLedger } from '../../research/task-ledger.js';
import { retireInaccessibleGroups } from './admission.js';
import { maxAttempts, sharedResult } from './policy.js';
import { hasReceiptChannel, receivedModelResponse } from './reconciliation.js';
import {
  authorize, claimTasks, fence, markDispatch, mayUseMemory, releaseClaim, renew, reservePrivateReply, type Claim,
} from './scheduler.js';
import { defer, fail, succeed } from './settlement.js';
import type { AgentHandle, AgentHost, AgentReport, AgentRequest, ModelCheckpoint } from './types.js';

function bounded<T>(operation: Promise<T>, signal: AbortSignal) {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  return Promise.race([operation, cancelled]).finally(() => signal.removeEventListener('abort', abort));
}

// Never expose adapter messages, provider payloads or process diagnostics here.
function publicCode(value: unknown) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/i.test(value) ? value : 'agent_failed';
}

function failureCode(error: unknown) {
  if (!(error instanceof HttpError)) return 'agent_failed';
  if (error.code === 'approval_required') return error.code;
  if ([401, 403, 404].includes(error.statusCode)) return 'access_changed';
  return publicCode(error.code);
}

const leaseLost = (error: unknown) => error instanceof HttpError && error.code === 'lease_lost';

async function runClaim(host: AgentHost, claim: Claim, stop: AbortSignal) {
  const { group, task, reservation } = claim;
  const queryable = hasReceiptChannel(host, task);
  const remaining = claim.reservedAt + reservation.wall_seconds * 1000 - Date.now();
  const deadline = AbortSignal.timeout(Math.max(0, Math.floor(remaining)));
  const abort = new AbortController();
  const signal = AbortSignal.any([stop, abort.signal, deadline]);
  let checking = false;
  let dispatched = claim.dispatched || !!claim.prepared;
  let receipt: AgentReport | undefined;
  let checkpoint: ModelCheckpoint | undefined;
  // Revocation stops the adapter immediately. Never wait for its response
  // or accept late counters from an aborted or superseded attempt.
  // A planner may already have returned a valid receipt when a child
  // grant fails its transactional recheck. Reject the entire plan, retaining
  // only that earlier, bounded usage. Never wait for a later response.
  const revokedUsage = (code: string) => task.spec.provider_id &&
    ['authorization_required', 'access_changed', 'plugin_not_enabled', 'plugins_disabled'].includes(code)
    ? receipt?.usage ?? checkpoint : undefined;
  // Expiration alone cannot prove that an already dispatched operation
  // failed. Another task may refund enough budget to allow a duplicate.
  const unconfirmed = () => dispatched && !task.pin.idempotent
    && receipt?.status !== 'succeeded' && receipt?.status !== 'failed';
  const heartbeat = setInterval(() => {
    if (checking || signal.aborted) return;
    checking = true;
    void renew(claim, host).catch(error => abort.abort(error)).finally(() => { checking = false; });
  }, 500);
  try {
    if (remaining <= 0) {
      if (unconfirmed()) return await defer(claim, 'unknown', 'expired');
      return await fail(claim, 'budget_exhausted', dispatched, undefined, true);
    }
    const user = claim.prepared ?? await renew(claim, host);
    const ledger = (task.spec.model_tools || task.spec.skill) && new TaskLedger({
      id: task.job_id, attempts: claim.attempt, lease_owner: claim.owner,
    }, { ...reservation, egress_bytes: 0 }, {
      async guard(client) {
        signal.throwIfAborted();
        await fence(client, claim);
        await authorize(client, host, claim);
        signal.throwIfAborted();
      },
    });
    const request: AgentRequest = {
      user, user_id: user.id, group_id: group.id, project_id: group.project_id,
      task: structuredClone(task.spec), pin: structuredClone(task.pin), run_id: task.job_id, signal,
      // Never give an adapter a mutable reference to the scheduler's meter.
      budget: { ...reservation },
      ...(mayUseMemory(claim) && {
        // A renewal can revoke access while the adapter is still checking
        // private context. Only a live, explicitly unsent checkpoint refunds
        // the single turn. Drop it as soon as transport may start.
        checkpointModelUsage(value: ModelCheckpoint) {
          if (!signal.aborted) checkpoint = value.pending_model ? undefined : { ...value };
        },
        async beforeMemorySend(context) {
          signal.throwIfAborted();
          await reservePrivateReply(host, claim, context);
          signal.throwIfAborted();
        },
      }),
      ...(ledger && {
        steps: { run: ledger.run.bind(ledger) },
        checkpointModelUsage(value: ModelCheckpoint) {
          if (!signal.aborted) checkpoint = { ...value };
        },
      }),
      upstream: (task.spec.share_from ?? []).map(key => ({
        key, result: sharedResult(claim.tasks.find(t => t.spec.key === key)!.result!),
      })),
      ...task.spec.kind === 'plan' ? {
        agents: claim.agents.map(({ spec: { key, goal, depends_on, share_from } }) => ({
          key, goal, depends_on, share_from,
        })),
      } : {},
      async assertActive() {
        signal.throwIfAborted();
        await renew(claim, host);
        signal.throwIfAborted();
      },
      async progress(stage) {
        signal.throwIfAborted();
        if (!/^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$/.test(stage))
          throw new HttpError(400, 'invalid_stage', '进度标识无效');
        await renew(claim, host, stage);
      },
    };
    signal.throwIfAborted();
    if (claim.dispatched && (task.pin.external || !task.pin.idempotent
      || task.phase === 'unknown' || task.phase === 'waiting_external')) {
      if (!queryable) return await defer(claim, 'unknown', 'manual');
      receipt = await bounded(host.lookup(request), signal);
      if (receipt.status === 'missing' && (!task.pin.idempotent || task.submissions >= maxAttempts))
        return await defer(claim, 'unknown', 'manual');
    }
    if (!receipt || receipt.status === 'missing') {
      signal.throwIfAborted();
      if (!claim.prepared) await markDispatch(host, claim);
      dispatched = true;
      signal.throwIfAborted();
      receipt = await bounded(withProcessingContext(claim.attempt, task.job_id,
        () => host.execute(request), task.processing_plan), signal);
    }
    signal.throwIfAborted();
    if (receipt.status === 'succeeded') return await succeed(host, claim, request, receipt);
    if (receipt.status === 'failed') {
      const code = publicCode(receipt.error_code);
      // A definitive but unmetered response cannot have run a subsequent
      // local tool. Retain the model reservation and prior verified counts.
      const partial = task.spec.model_tools && checkpoint?.pending_model && receivedModelResponse(code)
        ? checkpoint : revokedUsage(code);
      return await fail(claim, code, dispatched, receipt.usage ?? partial, false, { host, request, report: receipt });
    }
    const waiting = receipt.status === 'running' && queryable;
    return await defer(claim, waiting ? 'waiting_external' : 'unknown', queryable ? 'poll' : 'manual');
  } catch (error) {
    const cause = signal.aborted ? signal.reason : error;
    if (leaseLost(cause)) return;
    if (stop.aborted) return releaseClaim(claim);
    if (deadline.aborted && unconfirmed()) return defer(claim, 'unknown', 'expired');
    const code = deadline.aborted ? 'budget_exhausted' : failureCode(cause);
    if (['access_changed', 'authorization_required', 'tool_unavailable', 'budget_exhausted',
      'approval_required', 'approval_changed', 'constraint_violation', 'constraint_unverified',
      'plugin_not_enabled', 'plugins_disabled', 'plugin_timeout'].includes(code)
      || abort.signal.aborted) {
      // A rejected final output is different from losing permission while
      // an external process may still be running. Only the latter needs a stop.
      const terminal = receipt?.status === 'succeeded' || receipt?.status === 'failed';
      return fail(claim, code, dispatched, terminal ? receipt?.usage : revokedUsage(code), !terminal);
    }
    if (task.spec.installation_id && ['plugin_runner_unavailable', 'plugin_output_limit', 'plugin_sensitive_output', 'plugin_missing_output',
      'plugin_package_invalid', 'plugin_stdio_unsupported', 'run_conflict', 'input_too_large'].includes(code))
      return fail(claim, code, dispatched);
    if ((task.pin.external || !task.pin.idempotent) && dispatched && (!receipt || receipt.status === 'missing'))
      return defer(claim, 'unknown', queryable ? 'poll' : 'manual');
    return fail(claim, code, dispatched, receipt?.usage);
  } finally {
    clearInterval(heartbeat);
    abort.abort();
  }
}

/** Claim cancellation by ID independently of the worker that dispatched the
 * operation. A lost cancel receipt must be safe to replay against the same ID. */
async function cancelPending(host: AgentHost, stop: AbortSignal) {
  if (!host.cancel) return;
  const row = (await db.query<Omit<AgentHandle, 'signal'> & { due: string }>(`WITH candidate AS (
      SELECT job_id FROM agent_tasks WHERE cancel_after<=clock_timestamp()
      ORDER BY cancel_after LIMIT 1 FOR UPDATE SKIP LOCKED)
    UPDATE agent_tasks t SET cancel_after=clock_timestamp()+interval '10 seconds'
      FROM candidate c,agent_groups g WHERE t.job_id=c.job_id AND g.id=t.group_id
    RETURNING t.job_id AS run_id,t.group_id,t.spec AS task,t.pin,g.user_id,g.project_id,t.cancel_after::text AS due`)).rows[0];
  if (!row) return;
  const signal = AbortSignal.any([stop, AbortSignal.timeout(3000)]);
  const { due, ...handle } = row;
  await bounded(host.cancel({ ...handle, signal }), signal);
  await db.query('UPDATE agent_tasks SET cancel_after=NULL WHERE job_id=$1 AND cancel_after=$2', [row.run_id, due]);
}

/** Run one dispatch in a worker or a deterministic integration test. */
export async function processAgentTask(host: AgentHost, stop = new AbortController().signal) {
  const claims = await claimTasks(host, 1);
  if (!claims) return false;
  for (const claim of claims) {
    try { await runClaim(host, claim, stop); }
    catch (error) { if (!leaseLost(error)) throw error; }
  }
  return true;
}

export interface WorkerOptions {
  concurrency?: number;
  pollMs?: number;
}

/** One polling loop per process, not one per slot. In-process admission wakes
 * it immediately. Remote workers observe committed work on their next poll. */
const listeners = new Set<() => void>();
export function wakeAgentWorkers() {
  for (const notify of listeners) notify();
}

export function startAgentWorker(host: AgentHost, options: WorkerOptions = {}) {
  const concurrency = options.concurrency ?? 8;
  const pollMs = options.pollMs ?? 500;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32
    || !Number.isInteger(pollMs) || pollMs < 10 || pollMs > 60_000)
    throw new Error('Invalid agent worker settings');
  const stop = new AbortController();
  const active = new Set<Promise<void>>();
  let cancelling: Promise<void> | undefined;
  let maintenance: Promise<void> | undefined;
  let nextMaintenance = 0;
  let wake: (() => void) | undefined;
  let notified = true;
  function notify() { notified = true; wake?.(); }
  listeners.add(notify);
  const loop = (async () => {
    while (!stop.signal.aborted) {
      const idle = !notified && !active.size;
      notified = false;
      try {
        if (!maintenance && Date.now() >= nextMaintenance) {
          nextMaintenance = Date.now() + 60_000;
          maintenance = retireInaccessibleGroups()
            .catch(() => undefined)
            .finally(() => { maintenance = undefined; });
        }
        // Outbound cancellation has its own bounded lane. A disconnected
        // executor must not block dispatch of unrelated, authorized work.
        const poll = !idle || await mayHaveWork('agent');
        if (poll && !stop.signal.aborted) {
          cancelling ??= cancelPending(host, stop.signal)
            .catch(() => undefined)
            .finally(() => { cancelling = undefined; });
        }
        while (poll && !stop.signal.aborted && active.size < concurrency) {
          const claims = await claimTasks(host, concurrency - active.size);
          if (!claims) break;
          for (const claim of claims) {
            const running = runClaim(host, claim, stop.signal)
              // A database outage leaves the lease recoverable. No private errors in logs.
              .catch(() => undefined)
              .finally(() => { active.delete(running); notify(); });
            active.add(running);
          }
        }
      } catch { /* Retry a failed claim on the next poll. */ }
      if (!notified && !stop.signal.aborted) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, pollMs);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
    }
  })();
  return async () => {
    listeners.delete(notify);
    stop.abort(new HttpError(409, 'agent_worker_stopping', '工作进程正在交接'));
    notify();
    await loop;
    await Promise.all([...active, cancelling, maintenance]);
  };
}
