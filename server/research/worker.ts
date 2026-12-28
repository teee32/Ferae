import { consumeMemory } from '../memory/worker.js';
import { localQueues, WorkAvailable } from './availability.js';
import { localBudget } from '../scheduling/budget.js';
import { mayHaveWork } from '../scheduling/idle.js';
import { BatchController, connectionBacklog, foregroundActivity } from '../scheduling/controller.js';
import { setTimeout as delay } from 'node:timers/promises';
import { withProcessingContext, legacyProcessingPlan } from '../processing/context.js';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { assertSourceJobActive, assertWorkerActive, checkpoint, claimJob, finishJob, heartbeat, releaseInterruptedJob } from './jobs.js';
import { runParse, runEmbedding } from './indexer.js';
import { runAnalysis } from './analysis.js';
import { runCompile } from './latex.js';
import { runSuggestions } from './graphs.js';
import type { ResearchJob, WorkerContext } from './types.js';
import { runReadingAction } from './reading-actions.js';
import { isReadingAction } from './reading-action-definitions.js';
import type { Executor } from '../runs/executor.js';
import { runWorkflow, workflowSettled } from './workflows/execute.js';
import { runResearchTask } from './task.js';
import { runReadingPath } from './reading-paths.js';
import { finishPublishedSource } from './publication-lease.js';
import { runEnrichment, reconcileEnrichments } from './enrichment.js';

async function execute(job: ResearchJob, stop: AbortSignal, executors: readonly Executor[]): Promise<void> {
  const controller = new AbortController();
  const signal = AbortSignal.any([stop, controller.signal]);
  const sourceJob = job.document_id && job.revision_id && ['parse', 'index_enrichment', 'compile', 'vibe'].includes(job.kind);
  let source: string | undefined;
  let published = false;
  const user = sourceJob ? undefined : (await db.query<User>('SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND active=true', [job.user_id])).rows[0];
  let heartbeatRunning = false;
  const timer = setInterval(() => {
    if (heartbeatRunning) return;
    heartbeatRunning = true;
    void heartbeat(job).catch((error: unknown) => controller.abort(error)).finally(() => { heartbeatRunning = false; });
  }, 2000);
  const context: WorkerContext = {
    signal,
    checkpoint: (progress) => checkpoint(job, progress),
    async completeSource(client, result) {
      await context.assertActive(client);
      await finishPublishedSource(client, job, result);
      signal.throwIfAborted();
      published = true;
    },
    async assertActive(client) {
      signal.throwIfAborted();
      if (sourceJob) {
        const hash = await assertSourceJobActive(job, client, source !== undefined);
        if (source !== undefined && source !== hash) throw new HttpError(409, 'source_revision_changed', '任务的原文修订已变化');
        source = hash;
        signal.throwIfAborted();
        return;
      }
      if (!user) throw new HttpError(403, 'requester_inactive', '任务请求用户已停用');
      await assertWorkerActive(user, job);
    },
  };
  try {
    await context.assertActive();
    if (!sourceJob && job.revision_id) source = (await db.query<{ hash: string }>('SELECT hash FROM document_revisions WHERE id=$1', [job.revision_id])).rows[0]?.hash;
    const result = await withProcessingContext(job.attempts, source ?? job.id, async () => {
      let result: unknown;
      if (isReadingAction(job.kind) || job.payload.scope === 'selection') {
        result = await runReadingAction(job, context);
      } else {
      switch (job.kind) {
        case 'index_enrichment': result = await runEnrichment(job, context); break;
        case 'workflow':
          if (!user) throw new HttpError(403, 'requester_inactive', '用户已停用');
          result = await runWorkflow(user, job, context, executors); break;
        case 'research_task':
          if (!user) throw new HttpError(403, 'requester_inactive', '用户已停用');
          result = await runResearchTask(user, job, context); break;
        case 'reading_path': {
          if (!user) throw new HttpError(403, 'requester_inactive', '用户已停用');
          result = await runReadingPath(user, job, context); break;
        }
        case 'parse': result = await runParse(job, context); break;
        case 'compile': result = await runCompile(job, context); break;
        case 'embed': result = await runEmbedding(job, context); break;
        case 'suggestions': {
          if (!user) throw new HttpError(403, 'requester_inactive', '任务请求用户已停用');
          result = await runSuggestions(user, job, context); break;
        }
        case 'vibe': {
          const parsed = await db.query('SELECT revision_id FROM document_indexes WHERE revision_id=$1', [job.revision_id]);
          if (!parsed.rowCount) await runParse(job, context);
          const embedding = await runEmbedding(job, context);
          const summary = await runAnalysis(job, context, 'summary');
          const tree = await runAnalysis(job, context, 'thought_tree');
          const concepts = await runAnalysis(job, context, 'concepts');
          result = { embedding, summary, tree, concepts }; break;
        }
        case 'summary': case 'thought_tree': case 'concepts': case 'translation': result = await runAnalysis(job, context, job.kind); break;
        default: throw new HttpError(400, 'unknown_job', '不支持的任务类型');
      }
      }
      return result;
    }, job.processing_plan ?? legacyProcessingPlan());
    if (result === workflowSettled) return;
    if (!published) {
      await context.assertActive();
      await finishJob(job, 'succeeded', result);
    }
    if (job.kind === 'index_enrichment') await reconcileEnrichments(job);
  } catch (error) {
    if (stop.aborted) { await releaseInterruptedJob(job); return; }
    const code = error instanceof HttpError ? error.code : signal.aborted ? 'job_interrupted' : 'processing_failed';
    const message = ['research_task','workflow'].includes(job.kind) && !(error instanceof HttpError) ? '工具任务失败' : error instanceof Error ? error.message : '处理失败';
    const waiting = ['authorization_required', 'provider_required', 'provider_configuration_required'].includes(code);
    const status = code === 'job_cancelled' ? 'cancelled' : waiting ? 'waiting_authorization' : 'failed';
    await finishJob(job, status, null, code, message.slice(0, 2000));
    if (job.kind === 'index_enrichment') {
      const revoked = ['requester_inactive','DOCUMENT_READ_ONLY','DOCUMENT_NOT_FOUND','PROJECT_NOT_FOUND','job_scope_changed'].includes(code);
      if (revoked || code === 'source_index_changed') await reconcileEnrichments(job, revoked);
    }
  } finally { clearInterval(timer); }
}

function reportFailure(error: unknown): void {
  process.stderr.write(`Research worker: ${error instanceof Error ? error.message : 'database failure'}\n`);
}

async function consumeInteractive(signal: AbortSignal, executors: readonly Executor[]): Promise<void> {
  const available = localQueues.interactive;
  let emptyAt: number | undefined;
  while (!signal.aborted) {
    try {
      const observed = available.generation;
      const idle = emptyAt === observed && !await mayHaveWork('interactive');
      const job = idle || signal.aborted ? null : await claimJob('interactive', undefined, signal);
      if (job) {
        if (signal.aborted) { await releaseInterruptedJob(job); break; }
        emptyAt = undefined;
        foregroundActivity();
        await execute(job, signal, executors);
      } else {
        emptyAt = observed;
        await available.wait(observed, 1000, signal);
      }
    } catch (error) {
      if (signal.aborted) break;
      reportFailure(error);
      await delay(2000, undefined, { signal }).catch(() => undefined);
    }
  }
}

/** One dispatcher per worker even at eight slots. An empty queue still has
 * one polling timer, and a notification never fans out into eight claims. */
async function consumeBatch(controller: BatchController, signal: AbortSignal, executors: readonly Executor[]): Promise<void> {
  const available = localQueues.batch;
  const completed = new WorkAvailable();
  const running = new Set<Promise<void>>();
  let waitingForWork = false;
  let emptyAt: number | undefined;
  while (!signal.aborted) {
    try {
      const finished = completed.generation;
      const limit = controller.limit(running.size, connectionBacklog(db));
      if (running.size >= limit) {
        await completed.wait(finished, limit === 0 ? 50 : 250, signal);
        continue;
      }
      const observed = available.generation;
      const idle = emptyAt === observed && !await mayHaveWork('batch');
      const job = idle || signal.aborted ? null : await claimJob('batch', { budget: controller.budget, limit }, signal);
      if (!job) {
        // A running job can release a resource or enqueue new enrichment
        // while the SQL probe is in flight. Do not lose that wakeup.
        if (completed.generation === finished) {
          if (!running.size) {
            emptyAt = observed;
            controller.idle();
          }
          waitingForWork = true;
          await available.wait(observed, 1000, signal);
          waitingForWork = false;
        }
        continue;
      }
      emptyAt = undefined;
      if (signal.aborted) { await releaseInterruptedJob(job); break; }
      const work = execute(job, signal, executors).catch(reportFailure).finally(() => {
        running.delete(work);
        completed.notify();
        if (waitingForWork) available.notify();
      });
      running.add(work);
    } catch (error) {
      if (signal.aborted) break;
      reportFailure(error);
      await delay(2000, undefined, { signal }).catch(() => undefined);
    }
  }
  await Promise.all(running);
}

/** Shutdown aborts active work and waits for all interrupted leases to return. */
export async function startResearchWorker(executors: readonly Executor[] = []): Promise<() => Promise<void>> {
  const stop = new AbortController();
  const controller = new BatchController(localBudget());
  const loops = Promise.all([consumeBatch(controller, stop.signal, executors), consumeInteractive(stop.signal, executors), consumeMemory(stop.signal)]);
  return async () => { stop.abort(); await loops; };
}
