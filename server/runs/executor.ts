import { checkChildReview, lockChildScope } from '../research/workflows/visual/parent.js';
import { artifactRules } from '../edits/artifacts.js';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { db, transaction, type PoolClient } from '../db.js';
import { mayHaveWork } from '../scheduling/idle.js';
import { HttpError } from '../errors.js';
import { checkFrontendRun } from '../platform/plugin-grants.js';
import { trackComponent } from '../plugins/inflight.js';
import { authorizeRun, checkRunExpiry, type RunGrant } from '../constraints/approvals.js';
import { recheckEvidence } from '../constraints/enforce.js';
import { cancelOwnedJob, checkpoint, claimJob, heartbeat } from '../research/jobs.js';
import { digest } from '../research/text.js';
import type { ResearchJob } from '../research/types.js';
import { uploadConfig } from '../uploads/config.js';
import { externalCancelRequested } from './cancellation.js';
import { authorizationFailures, checkDispatchEnabled, DispatchRefused } from './dispatch-refusal.js';
import { ExecutorRotation } from './rotation.js';
import type { RunInput } from './store.js';
import { reserveTool, releaseTool } from '../scheduling/external.js';
import type { ResourceCost } from '../scheduling/budget.js';
import { lockExecutor } from './bindings.js';
import {
  beginOutput,
  chunks,
  discardDrafts,
  insertChunk,
  lockWriter,
  outputFits,
  parseContent,
  readVersion,
  seal,
  type Version,
  type Content,
} from './versions.js';

export interface Handle {
  user_id: string;
  project_id: string;
  run_id: string;
  external_id: string | null;
  signal: AbortSignal;
  /** Slow outbound adapters call this after staging and immediately before sending. */
  authorize?: () => Promise<void>;
}
export interface Dispatch extends Handle {
  boundaries: Awaited<ReturnType<typeof artifactRules>>;
  input: RunInput;
  describe: (versionId: string) => Promise<Version>;
  read: (versionId: string) => AsyncIterable<Buffer>;
}
export type Report =
  | { status: 'unknown' | 'missing' | 'failed' | 'running'; external_id?: string }
  | {
      status: 'succeeded';
      external_id?: string;
      content: Content;
      bytes: AsyncIterable<Uint8Array>;
      execution_ms?: number;
      tool_calls?: number;
    };
/** Trusted adapter. Lookup and cancel must also accept run_id after a lost submit response. */
export interface Executor {
  tool: string;
  version: string;
  environment: string;
  /** Personal Linux bindings must be scoped, even when a client guesses their environment ID. */
  binding?: { user_id: string; project_id: string; environment_id?: string; configuration_hash?: string };
  /** Pinned measurements to recheck under current rules when publishing derived files. */
  evidenceInputs?: (input: RunInput) => readonly number[];
  /** Operator-provided local resource cost. Never sourced from input or a domain package. */
  readonly resources?: Readonly<ResourceCost>;
  enabled(): boolean;
  idempotent: boolean;
  lookup(handle: Handle): Promise<Report>;
  submit(request: Dispatch): Promise<Report>;
  cancel(handle: Handle): Promise<void>;
}
const lost = () => new HttpError(409, 'lease_lost', '租约已失效');
async function fence(client: PoolClient, job: ResearchJob) {
  if (job.parent_workflow_id) await lockChildScope(client, job);
  const held = await client.query(
    `WITH held AS MATERIALIZED (
      SELECT lease_until FROM research_jobs WHERE id=$1 AND status='running'
        AND NOT cancel_requested AND lease_owner=$2 FOR UPDATE
    ) SELECT 1 FROM held WHERE lease_until>clock_timestamp()`,
    [job.id, job.lease_owner],
  );
  if (!held.rowCount) throw lost();
}
async function closeAttempt(
  client: PoolClient,
  job: ResearchJob,
  status: string,
  code: string | null = null,
  result: unknown = null,
  progress: { stage: string; bytes_needed?: number } = { stage: status },
) {
  // fence() holds the job. Wait for the attempt before testing the
  // deadline on the job itself. A lost lease rolls back both writes.
  await client.query(
    `UPDATE research_job_attempts SET finished_at=clock_timestamp(),status=$3,error_code=$4
    WHERE job_id=$1 AND lease_owner=$2 AND finished_at IS NULL`,
    [job.id, job.lease_owner, status, code],
  );
  // An external action may still be running after we lose permission to
  // poll it. Record the stop request in the same fenced update as the error.
  // A lost submit reply can leave a reservation without an external ID.
  const revoked = progress.stage === 'dispatch_refused' || code === 'plugin_not_enabled' || (code !== null && authorizationFailures.includes(code));
  const closed = await client.query(
    `UPDATE research_jobs SET status=$3,error_code=$4,result=$5,progress=$6::jsonb,
    cancel_requested=($7::boolean AND EXISTS (
      SELECT 1 FROM executor_runs WHERE job_id=$1 AND dispatched_at IS NOT NULL AND cancel_sent_at IS NULL
    )), lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp(),available_at=clock_timestamp()+
      interval '1 second' * least(60,2*power(2,least(5,(attempts-1)/3)))
    WHERE id=$1 AND lease_owner=$2 AND status='running' AND NOT cancel_requested AND lease_until>clock_timestamp()`,
    [job.id, job.lease_owner, status, code, result, progress, status === 'failed' && revoked],
  );
  if (!closed.rowCount) throw lost();
  // A failure after dispatch can withdraw authority without terminating
  // an already-running solver. Keep its reservation until cleanup is confirmed.
  const stopRequired = revoked || code === 'tool_unavailable';
  if ((status === 'failed' && !stopRequired) || status === 'succeeded') await releaseTool(client, job.id);
  if (status === 'failed' && code === 'tool_unavailable') {
    // The deletion route clears both fields only after the broker confirms
    // there are no live processes. Retiring that exact workspace needs no cancel.
    await client.query(
      `WITH stopped AS (
       UPDATE executor_runs x SET cancel_sent_at=clock_timestamp(),cancel_due_at=NULL
       FROM research_environments e
       WHERE x.job_id=$1 AND x.bound_environment_id=e.id AND x.environment_id=e.id
         AND e.owner_id=$2 AND e.project_id=$3 AND e.deleted_at IS NOT NULL AND e.target='' AND e.directory=''
         AND x.dispatched_at IS NOT NULL AND (x.external_id IS NULL OR x.external_id=x.job_id::text)
       RETURNING x.job_id
      ) DELETE FROM local_execution_reservations WHERE job_id IN (SELECT job_id FROM stopped)`,
      [job.id, job.user_id, job.project_id],
    );
  }
}
async function settle(job: ResearchJob, stage: string, code?: string) {
  await transaction(async (client) => {
    await fence(client, job);
    await discardDrafts(client, 'run', job.id);
    // Membership loss stops the whole workflow. A child can see the loss on
    // its heartbeat before the parent wakes up to cancel it. Close the same
    // attempt either way. A rejected tool or an expired grant alone remains
    // a failed attempt that the user can inspect and explicitly retry.
    if (job.parent_workflow_id && code === 'access_changed') {
      try {
        await lockWriter(client, job.user_id, job.project_id!);
      } catch (error) {
        if (!(error instanceof HttpError) || ![403, 404].includes(error.statusCode)) throw error;
        await fence(client, job);
        return cancelOwnedJob(client, job.user_id, job.id);
      }
    }
    await closeAttempt(client, job, code ? 'failed' : 'queued', code ?? null, null, { stage });
  });
}

function waitForCapacity(client: PoolClient, job: ResearchJob, bytes: number) {
  return closeAttempt(client, job, 'queued', null, null, { stage: 'waiting_capacity', bytes_needed: bytes });
}

function verifyTool(executor: Executor, job: Pick<ResearchJob, 'user_id'>, input: RunInput) {
  const binding = executor.binding;
  if (
    !executor.enabled() ||
    executor.tool !== input.tool ||
    executor.version !== input.version ||
    executor.environment !== input.environment ||
    (binding && (binding.user_id.toLowerCase() !== job.user_id || binding.project_id.toLowerCase() !== input.project_id))
  )
    throw new HttpError(409, 'tool_unavailable', '所需工具版本或环境不可用');
}

// Transport replies may omit an ID when keyed by run_id. Once pinned, a
// conflicting ID is evidence neither of success nor of permission to retry.
function boundReply(handle: Handle, report: Report): Report {
  if (handle.external_id != null && report.external_id != null && report.external_id !== handle.external_id)
    return { status: 'unknown' };
  return report;
}

// The adapter may edit its own copy. Never share the manifest used by the
// input readers or publication checks. Recheck after the asynchronous checkpoint.
async function submitBound(executor: Executor, request: Dispatch) {
  verifyTool(executor, request, request.input);
  const reply = await executor.submit({ ...request, input: structuredClone(request.input) });
  return boundReply(request, reply);
}

async function publish(
  job: ResearchJob,
  input: RunInput,
  executor: Executor,
  report: Extract<Report, { status: 'succeeded' }>,
  signal: AbortSignal,
) {
  const content = parseContent(report.content);
  const draft = await transaction(async (client) => {
    await fence(client, job);
    await lockWriter(client, job.user_id, input.project_id);
    await checkFrontendRun(client, job.id);
    await discardDrafts(client, 'run', job.id);
    verifyTool(executor, job, input);
    const version = await beginOutput(client, job.user_id, input, content, job.id);
    if (!version) await waitForCapacity(client, job, content.byte_size);
    return version;
  });
  if (!draft) return;
  await checkpoint(job, { stage: 'uploading' });
  signal.throwIfAborted();
  const hash = createHash('sha256');
  let offset = 0,
    index = 0;
  const block = Buffer.alloc(Math.min(uploadConfig.chunkBytes, content.byte_size));
  for await (const part of report.bytes) {
    signal.throwIfAborted();
    if (offset + part.length > content.byte_size) throw new HttpError(422, 'invalid_output', '输出大小不匹配');
    hash.update(part);
    for (let i = 0; i < part.length; ) {
      const pos = offset % block.length;
      const n = Math.min(block.length - pos, part.length - i);
      block.set(part.subarray(i, i + n), pos);
      i += n;
      offset += n;
      if (pos + n === block.length || offset === content.byte_size) {
        const bytes = block.subarray(0, pos + n);
        await insertChunk(db, draft.id, index++, digest(bytes), bytes);
      }
    }
  }
  if (offset !== content.byte_size || hash.digest('hex') !== content.sha256)
    throw new HttpError(422, 'invalid_output', '输出校验失败');
  await checkpoint(job, { stage: 'publishing' });
  const started = performance.now();
  await transaction(async (client) => {
    await fence(client, job);
    await lockWriter(client, job.user_id, input.project_id);
    await checkFrontendRun(client, job.id);
    await lockExecutor(client, executor, job.user_id, input.project_id);
    signal.throwIfAborted();
    verifyTool(executor, job, input);
    const published = await seal(client, draft);
    if (executor.evidenceInputs)
      await recheckEvidence(client, input, published.id, executor.evidenceInputs(input));
    const grants = await client.query(
      `UPDATE executor_runs SET execution_ms=$2,publication_ms=$3,tool_calls=$4,output_bytes=$5 WHERE job_id=$1 RETURNING external_client_id,approval_id`,
      [
        job.id,
        report.execution_ms == null ? null : Math.round(report.execution_ms),
        Math.round(performance.now() - started),
        report.tool_calls ?? null,
        offset,
      ],
    );
    // Wait for upstream evidence locks while the lease is still checked
    // by closeAttempt. Check time-sensitive grants again after the write.
    if (job.parent_workflow_id) await checkChildReview(job, client);
    await closeAttempt(client, job, 'succeeded', null, {
      artifact_id: published.artifact_id,
      version_id: published.id,
    });
    if (job.parent_workflow_id) await checkChildReview(job, client);
    await checkRunExpiry(client, grants.rows[0]);
    verifyTool(executor, job, input);
    signal.throwIfAborted();
  });
}

// Use the existing heartbeat to recheck long-lived adapters in flight.
// Keep the lease and all grant checks identical to those immediately before send.
type InFlight = Pick<Handle, 'authorize'> & { frontend?: boolean };
const reviewIntervalMs = 2_000;

async function admission(job: ResearchJob, executor: Executor) {
  const input = job.payload as unknown as RunInput;
  async function authorizeDispatch(client: PoolClient, grant: RunGrant) {
    try {
      await checkFrontendRun(client, job.id);
      await lockExecutor(client, executor, job.user_id, input.project_id);
      await authorizeRun(client, job.user_id, input, grant, 'dispatch');
    } catch (error) {
      // A competing writer can invalidate an outstanding remote operation.
      // Conflicts raised later by publish() concern an already returned result.
      if (error instanceof HttpError &&
        ['constraint_violation', 'constraint_unverified', 'version_conflict', 'tool_unavailable'].includes(error.code))
        throw new DispatchRefused(error.statusCode, error.code, error.message);
      throw error;
    }
    if (job.parent_workflow_id) {
      await checkChildReview(job, client);
      // A workflow may wait for a knowledge row after checking its grant.
      await checkRunExpiry(client, grant);
    }
    // A locked row cannot be cancelled or renewed by another transaction,
    // but the worker's lease can expire while it waits on other locks.
    await fence(client, job);
  }
  return transaction(async (client) => {
    await fence(client, job);
    const user = await lockWriter(client, job.user_id, input.project_id);
    const installation = await checkFrontendRun(client, job.id);
    const state = (
      await client.query('SELECT dispatched_at,external_id,submit_reservations,external_client_id,approval_id,environment_id,bound_environment_id FROM executor_runs WHERE job_id=$1', [
        job.id,
      ])
    ).rows[0];
    if (state.bound_environment_id !== state.environment_id || state.environment_id !== (executor.binding?.environment_id?.toLowerCase() ?? null)) {
      throw new DispatchRefused(409, 'tool_unavailable', '不能将已有运行转交给其他环境');
    }
    if (state.dispatched_at) await authorizeDispatch(client, state);
    // Output size is unknown on first submit, but a user with no free
    // upload slots cannot stage even an empty result. Avoid running a tool
    // just to throw that result away. Never block reconciliation of running
    // jobs on a new slot unless we already know their result is waiting.
    const pending = job.progress?.stage === 'waiting_capacity' ? job.progress.bytes_needed : undefined;
    const needed = state.dispatched_at ? pending : 0;
    if (!state.dispatched_at) verifyTool(executor, job, input);
    if (typeof needed === 'number' && !(await outputFits(client, job.user_id, needed))) {
      await waitForCapacity(client, job, needed);
      return null;
    }
    return { input, state, user, installation, authorizeDispatch };
  });
}

async function dispatch(
  job: ResearchJob, executor: Executor, signal: AbortSignal, flight: InFlight,
  { input, state, user, installation, authorizeDispatch }: NonNullable<Awaited<ReturnType<typeof admission>>>,
) {
  signal.throwIfAborted();
  const handle: Handle = {
    user_id: job.user_id,
    project_id: input.project_id,
    run_id: job.id,
    external_id: state.external_id,
    signal,
    authorize: async () => {
      signal.throwIfAborted();
      await transaction(async client => {
        await fence(client,job);
        await lockWriter(client,job.user_id,input.project_id);
        await authorizeDispatch(client, state);
        checkDispatchEnabled(executor.enabled());
        signal.throwIfAborted();
      });
    },
  };
  const delegated = state.external_client_id || state.approval_id || job.parent_workflow_id || installation;
  if (state.dispatched_at) {
    checkDispatchEnabled(executor.enabled());
    flight.authorize = handle.authorize;
  }
  let report: Report = state.dispatched_at
    ? boundReply(handle, await executor.lookup({ ...handle }))
    : { status: 'missing' };
  if (report.status === 'missing') {
    delete flight.authorize;
    verifyTool(executor, job, input);
    // A non-idempotent action, or one with unknown historical reservations,
    // can only be reconciled by lookup. Never turn an outage into a submit loop.
    if (
      state.dispatched_at &&
      (!executor.idempotent || state.submit_reservations == null || state.submit_reservations >= 3)
    )
      return settle(job, 'unknown');
    const boundaries = await transaction(async (client) => {
      await fence(client, job);
      await lockWriter(client, job.user_id, input.project_id);
      verifyTool(executor, job, input);
      await authorizeDispatch(client, state);
      if (!await reserveTool(client, job.id, executor.resources)) {
        await closeAttempt(client, job, 'queued', null, null, { stage: 'waiting_resources' });
        return null;
      }
      await client.query(
        'UPDATE executor_runs SET submit_reservations=submit_reservations+1,dispatched_at=coalesce(dispatched_at,clock_timestamp()) WHERE job_id=$1',
        [job.id],
      );
      const rules = input.artifact_id ? await artifactRules(client, input.artifact_id, job.id) : [];
      // Writer, environment, admission and rule locks can outlast a lease.
      await fence(client, job);
      return rules;
    });
    if (boundaries === null) return;
    await checkpoint(job, { stage: 'executing' });
    signal.throwIfAborted();
    const describe = async (id: string) => {
      signal.throwIfAborted();
      if (!input.input_version_ids.includes(id)) throw new HttpError(403, 'input_forbidden', '输入未绑定');
      const row = await readVersion(user, id);
      if (row.project_id !== input.project_id) throw new HttpError(403, 'input_forbidden', '输入不属于当前项目');
      return row;
    };
    if (delegated) {
      await handle.authorize!();
    }
    flight.authorize = handle.authorize;
    checkDispatchEnabled(executor.enabled());
    report = await submitBound(executor, {
      ...handle,
      boundaries,
      input,
      describe,
      async *read(id) {
        const row = await describe(id);
        for await (const bytes of chunks(row, user)) {
          signal.throwIfAborted();
          if (state.external_client_id || installation) await handle.authorize!();
          yield bytes;
        }
      },
    });
  }
  delete flight.authorize;
  signal.throwIfAborted();
  await transaction(async (client) => {
    await fence(client, job);
    await client.query(
      `UPDATE executor_runs SET external_id=coalesce(external_id,$2),last_checked_at=clock_timestamp() WHERE job_id=$1`,
      [job.id, report.external_id ?? null],
    );
  });
  if (report.status === 'failed') return settle(job, 'failed', 'executor_failed');
  if (report.status === 'succeeded') return publish(job, input, executor, report, signal);
  return settle(job, report.status === 'running' ? 'waiting_external' : 'unknown');
}

interface PendingCancellation {
  job_id: string;
  external_id: string | null;
  user_id: string;
  project_id: string;
}

async function pendingCancellation(executor: Executor) {
  // A lost submit reply may leave only the run ID. Stop an already reserved
  // operation without issuing a new grant or changing its durable failure code.
  // Retry missing receipts with backoff, including across worker restarts.
  // A task cancelled before the first reservation never left this server.
  const row = (
    await db.query<PendingCancellation>(
      `WITH candidate AS (
        SELECT x.job_id,j.user_id,j.project_id,j.updated_at FROM executor_runs x JOIN research_jobs j ON j.id=x.job_id
        WHERE x.cancel_due_at<=now() AND x.cancel_sent_at IS NULL AND x.dispatched_at IS NOT NULL
          AND j.queue='external' AND ${externalCancelRequested}
          AND x.bound_environment_id IS NOT DISTINCT FROM $6::uuid
          AND x.environment_id IS NOT DISTINCT FROM $6::uuid
          AND j.payload->>'tool'=$1 AND j.payload->>'version'=$2
          AND j.payload->>'environment'=$3 AND ($4::uuid IS NULL OR (j.user_id=$4 AND j.project_id=$5))
        ORDER BY x.cancel_due_at,x.job_id LIMIT 1 FOR UPDATE OF x SKIP LOCKED
      )
      UPDATE executor_runs AS x SET last_checked_at=now(),
        cancel_due_at=now()+least(interval '5 minutes',interval '5 seconds'+greatest(interval '0',now()-c.updated_at))
      FROM candidate c WHERE x.job_id=c.job_id
      RETURNING x.job_id,x.external_id,c.user_id,c.project_id`,
      [
        executor.tool, executor.version, executor.environment,
        executor.binding?.user_id, executor.binding?.project_id, executor.binding?.environment_id ?? null,
      ],
    )
  ).rows[0];
  // The claim commits before remote IO. A crashed worker leaves a bounded
  // retry time rather than a lock or a completed acknowledgement.
  return row;
}

async function sendCancellation(executor: Executor, row: PendingCancellation) {
  const signal = AbortSignal.timeout(3000);
  await bounded(
    executor.cancel({
      user_id: row.user_id,
      project_id: row.project_id,
      run_id: row.job_id,
      external_id: row.external_id,
      signal,
    }),
    signal,
  );
  await transaction(async (client) => {
    await discardDrafts(client, 'run', row.job_id);
    await client.query('UPDATE executor_runs SET cancel_sent_at=clock_timestamp(),cancel_due_at=NULL WHERE job_id=$1', [row.job_id]);
    await releaseTool(client, row.job_id);
  });
}
async function bounded<T>(promise: Promise<T>, signal: AbortSignal) {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** One bounded dispatch or reconciliation. Remote waiting returns the slot to the pool. */
export async function processRun(executor: Executor, stop = new AbortController().signal, onCheckpoint?: (id: string) => void) {
  const job = await claimJob(executor);
  if (!job) return false;
  const controller = new AbortController();
  const signal = AbortSignal.any([stop, controller.signal, AbortSignal.timeout(30_000)]);
  const flight: InFlight = {};
  let nextReview = performance.now() + reviewIntervalMs;
  let checking = false;
  const timer = setInterval(() => {
    if (checking || signal.aborted) return;
    checking = true;
    void heartbeat(job)
      .then(async () => {
        const check = flight.authorize;
        if (signal.aborted) return;
        // Installation changes on another server cannot reach our local
        // abort signal. Keep checking through streamed output publication.
        if (!check && flight.frontend) {
          return transaction(async client => {
            await fence(client, job);
            await lockWriter(client, job.user_id, job.project_id!);
            await checkFrontendRun(client, job.id);
          });
        }
        if (!check || (!flight.frontend && performance.now() < nextReview)) return;
        nextReview = performance.now() + reviewIntervalMs;
        try {
          await check();
        } catch (error) {
          // An adapter can finish while this check is waiting for a lock.
          // Publication has its own checks under the final transaction.
          if (flight.authorize === check) controller.abort(error);
        }
      })
      .catch((error: unknown) => controller.abort(error))
      .finally(() => {
        checking = false;
      });
  }, 500);
  try {
    const scope = await bounded(admission(job, executor), signal);
    if (scope) {
      flight.frontend = !!scope.installation;
      const run = (active: AbortSignal) => bounded(dispatch(job, executor, active, flight, scope), active);
      if (scope.installation) await trackComponent(scope.installation, signal, run);
      else await run(signal);
    }
  } catch (failure) {
    // An adapter can reject with its own abort error. Keep the permission
    // failure from our lease check when deciding how to settle the run.
    const error = signal.aborted ? signal.reason : failure;
    // Only explicit, safe categories are exposed. A transport failure says nothing about execution.
    const code =
      error instanceof HttpError && error.statusCode < 500 && ![408, 429].includes(error.statusCode) && !['interrupted', 'call_timeout'].includes(error.code)
        ? error.statusCode === 403 || error.statusCode === 404
          ? authorizationFailures.includes(error.code) ? error.code : 'access_changed'
          : ['plugin_not_enabled', 'invalid_output', 'version_conflict', 'edit_blocked', 'artifact_too_large', 'invalid_csv', 'invalid_number', 'tool_unavailable', 'resource_unavailable', 'constraint_violation', 'constraint_unverified'].includes(error.code)
            ? error.code
            : 'executor_failed'
        : undefined;
    try {
      const stage = error instanceof DispatchRefused ? 'dispatch_refused' : code ? 'failed' : 'unknown';
      await settle(job, stage, code);
    } catch (settlementError) {
      if (!(settlementError instanceof HttpError && settlementError.code === 'lease_lost')) throw settlementError;
    }
  } finally {
    delete flight.authorize;
    clearInterval(timer);
  }
  // A wakeup carries no state. A reader still needs a newly authorized snapshot.
  onCheckpoint?.(job.id);
  return true;
}
export function startExecutors(executors: readonly Executor[], rotation = new ExecutorRotation(executors), onCheckpoint?: (id: string) => void) {
  const stop = new AbortController();
  let cancelling: Promise<void> | undefined;
  let emptyAt: number | undefined;
  const loop = (async () => {
    while (!stop.signal.aborted) {
      const observed = rotation.changes.generation;
      const executor = rotation.take();
      try {
        if (emptyAt === observed && !await mayHaveWork('external')) {
          await rotation.idle(observed, stop.signal);
          continue;
        }
        if (stop.signal.aborted) break;
        // Keep one bounded cancellation in flight independently of dispatch.
        // Only a confirmed receipt marks it sent. On a timeout or disconnect
        // the next eligible turn rechecks the original binding and retries.
        if (!cancelling) {
          const pending = await pendingCancellation(executor);
          if (pending) {
            cancelling = sendCancellation(executor, pending)
              .catch(() => undefined)
              .finally(() => { cancelling = undefined; });
          }
        }
        if (!stop.signal.aborted && (await processRun(executor, stop.signal, onCheckpoint))) {
          // A burst can coalesce into one notification. Probe again until empty.
          emptyAt = undefined;
          rotation.queued(executor);
          continue;
        }
        emptyAt = observed;
        await rotation.idle(observed, stop.signal);
      } catch {
        // Back off even if a notification arrives during a database outage.
        await delay(400, undefined, { signal: stop.signal }).catch(() => undefined);
      }
    }
  })();
  return async () => {
    stop.abort();
    await loop;
    await cancelling;
  };
}
