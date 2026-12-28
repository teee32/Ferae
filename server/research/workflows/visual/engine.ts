import { isDeepStrictEqual } from 'node:util';
import { db } from '../../../db.js';
import { lockWorkflow } from '../../../external/guard.js';
import { inProject } from '../../science/evidence.js';
import { HttpError } from '../../../errors.js';
import type { Executor } from '../../../runs/executor.js';
import type { User } from '../../../types.js';
import { getJob } from '../../jobs.js';
import { TaskLedger } from '../../task-ledger.js';
import type { ResearchJob, WorkerContext } from '../../types.js';
import { workflowSettled } from '../execute.js';
import { approved, park, reviewCheckpoint } from './control.js';
import { bindingsFor, downstream, effects, isGate, layers, type Binding, type Graph, type Node } from './definition.js';
import { hash, perform, type Output } from './operations.js';
import { policyHash } from './parent.js';
import { finishDiagram, type Publication } from './publication.js';
import { checkReferences } from '../../../knowledge/references.js';
import { visualJob, type VisualJob } from './store.js';

interface RecordRow { node: string; input: unknown; output: Output }

async function succeeded(id: string) {
  const rows = await db.query<RecordRow>(`SELECT pins->>'node' AS node,input,output FROM task_steps
    WHERE job_id=$1 AND status='succeeded' ORDER BY seq,attempt`, [id]);
  return new Map(rows.rows.map(row => [row.node, row]));
}

// Sequence numbers depend only on the immutable graph. Invoke ledger.run in
// this order even when a branch skips or multiple operations run together.
export function* batches(plan: Graph) {
  for (const layer of layers(plan)) {
    let batch: Node[] = [];
    for (const node of layer) {
      const serial = effects.has(node.op.kind) || node.op.kind === 'approval';
      if (batch.length && (serial || batch.length === plan.concurrency)) {
        yield batch;
        batch = [];
      }
      if (serial) yield [node];
      else batch.push(node);
    }
    if (batch.length) yield batch;
  }
}

function inputsOf(plan: Graph, node: Node, outputs: Map<string, Output>) {
  const edges = plan.edges.filter(e => e.target === node.id);
  const conditions = edges.filter(e => isGate(node.op.kind, e)).map(e => ({
    source: e.source, required: e.when, observed: outputs.get(e.source)?.branch ?? null,
  }));
  const incoming = edges.filter(e => !isGate(node.op.kind, e));
  const inputs = incoming.flatMap(e => {
    const output = outputs.get(e.source)!;
    return output.skipped || (e.when && output.branch !== e.when) ? [] : [{ source: e.source, output }];
  });
  const skip = conditions.some(c => c.required !== c.observed) ||
    (incoming.length > 0 && (!inputs.length || (node.op.kind === 'executor' && inputs.length < incoming.length)));
  return { inputs, skip, conditions };
}

function manual(node: Node, binding: Binding | undefined, outsideRestart: boolean) {
  if (node.op.kind === 'approval') {
    return node.op.mode === 'manual' || binding?.kind !== 'approval' || !binding.automatic;
  }
  // A previous run may have stopped before this sibling was ever started.
  // A grant supplied for it is checked and charged by submitRun only after
  // the user has confirmed that the partial restart should also dispatch it.
  if (node.op.kind === 'executor' && binding?.kind === 'executor' && binding.approval_id) return outsideRestart;
  return effects.has(node.op.kind);
}

async function childResult(user: User, job: VisualJob, node: Node, output: Output, reused: boolean) {
  if (!output.child_id || !['executor', 'agent'].includes(node.op.kind)) return output;
  const child = await getJob(user, output.child_id) as ResearchJob & { result?: { version_id?: string } };
  if (child.project_id !== job.project_id || (!reused && child.parent_workflow_id !== job.id)) {
    throw new HttpError(403, 'workflow_child_denied', '子任务与运行范围不符');
  }
  if (child.status === 'succeeded') {
    return child.result?.version_id ? { ...output, version_id: child.result.version_id } : output;
  }
  if (reused || child.status === 'cancelled' || child.status === 'failed') {
    throw new HttpError(409, 'workflow_child_failed', '子任务未完成，检查执行记录后从该节点新建运行');
  }
  await park(job, { stage: 'waiting_job', child: child.id, node: node.id, status: child.status });
  return null;
}

async function retryReason(job: VisualJob, node: Node, error: unknown) {
  const reason = error instanceof HttpError ? error.code : 'transport_error';
  if (!node.retries || !['call_timeout', 'tool_unavailable', 'transport_error'].includes(reason)) return;
  const { rows } = await db.query<{ failures: number; current: boolean }>(
    `SELECT count(*)::int AS failures,bool_or(attempt=$3) AS current FROM task_steps
      WHERE job_id=$1 AND pins->>'node'=$2 AND status IN ('timed_out','failed')`,
    [job.id, node.id, job.attempts]);
  if (rows[0].current && rows[0].failures <= node.retries) return reason;
}

export async function runDiagram(user: User, raw: ResearchJob, context: WorkerContext, executors: readonly Executor[]) {
  const job = raw as VisualJob;
  const plan = job.payload;
  const p = (job as VisualJob & { progress?: { stage: string; node: string; child: string } }).progress;
  if (p?.stage === 'waiting_job') {
    // The worker has just checked the parent ACLs. While the same child is
    // pending no earlier ledger records need to be replayed on each wake.
    const child = await getJob(user, p.child);
    if (child.parent_workflow_id !== job.id || child.project_id !== job.project_id) {
      throw new HttpError(403, 'workflow_child_denied', '子任务与运行范围不符');
    }
    if (['queued', 'running', 'waiting_authorization'].includes(child.status)) {
      await park(job, { stage: 'waiting_job', node: p.node, child: child.id, status: child.status });
      return workflowSettled;
    }
  }
  const bindings = bindingsFor(plan.visual, plan.bindings);
  const affected = plan.restart ? downstream(plan.visual, plan.restart.node) : null;
  const outputs = new Map<string, Output>();
  const earlier = await succeeded(job.id);
  const source = plan.restart ? await visualJob(user, plan.restart.job_id, job.project_id) : null;
  const previous = source ? await succeeded(source.id) : null;
  const ledger = new TaskLedger(job, {
    model_calls: 0, input_tokens: 0, output_tokens: 0, tool_calls: 128, wall_seconds: 300, egress_bytes: 0,
  });
  const artifacts: { node: string; hash: string; skipped: boolean }[] = [];
  let publication: Publication | undefined;
  const knowledge = plan.visual.nodes.some(n => n.op.kind === 'knowledge');

  for (const batch of batches(plan.visual)) {
    await context.assertActive();
    const clientId=plan.external_client_id;
    if (clientId) await inProject(user,job.project_id,true,({client}) =>
      lockWorkflow(client,clientId,user.id,job.project_id,plan));
    const operations = batch.map(node => {
      const { inputs, skip, conditions } = inputsOf(plan.visual, node, outputs);
      const binding = bindings.get(node.id);
      const reuse = plan.reuse.includes(node.id);
      const prior = reuse && previous?.get(node.id);
      const input = { inputs, binding: binding ?? null, ...(conditions.length && { conditions }) };
      if (reuse && (!prior || !isDeepStrictEqual(input, prior.input))) {
        throw new HttpError(409, 'step_changed', '上游输入已改变，不能沿用旧步骤');
      }
      return { node, inputs, skip, binding, input, reuse, prior };
    });
    const { node, binding, skip, reuse, input } = operations[0];
    let policy: string | undefined, operation: string | undefined, permit: string | undefined;
    // A completed approval step only carries its input forward. Recheck the
    // decision itself after a stop, expiry or policy change. Completed child
    // admissions stay in the ledger to avoid repeating an external operation.
    if (!skip && !reuse && manual(node, binding, !!affected && !affected.has(node.id)) &&
      (!earlier.has(node.id) || node.op.kind === 'publish' || node.op.kind === 'approval')) {
      policy = await policyHash(job.project_id);
      operation = hash({ job: job.id, project: job.project_id, actor: user.id, plan, node, input, policy,
        ...await reviewCheckpoint(job, node.id) });
      const decision = await approved(job, node.id, operation);
      if (!decision) {
        await park(job, { stage: 'waiting_approval', node: node.id, operation_hash: operation,
          preview: { op: node.op, ...input, policy } });
        return workflowSettled;
      }
      permit = decision.approval_id ?? undefined;
      if (node.op.kind === 'publish') publication = { output: input.inputs[0].output, node: node.id, operation, policy };
    }
    if (knowledge && effects.has(node.op.kind)) await checkReferences(job, db, true);
    if (operations.some(o => !earlier.has(o.node.id))) {
      await context.checkpoint({ stage: 'executing', nodes: batch.map(n => n.id),
        completed: outputs.size, total: plan.visual.nodes.length });
    }
    const settled = await Promise.allSettled(operations.map(({ node, inputs, input, skip, binding, prior }) => {
      const id = node.id;
      // Only admission is recorded here for external operations. Both APIs
      // bind an immutable idempotency key to this job and this exact node.
      // A runtime permission is audited in workflow_decisions and executor_runs.
      // The ledger replays the original plan, independent of the current review.
      return ledger.run<Output>({
        kind: 'tool', tool: 'workflow.' + node.op.kind, input, idempotent: true, evidence: 'none',
        pins: { node: id, op: node.op, template_id: plan.template_id, version: plan.version,
          file: plan.files[id], provider_revision_id: plan.providers[id],
          reused_from: prior ? source?.id : undefined, subflow: plan.subflows[id]?.version },
      }, () => ({ tool_calls: 1 }), async () => {
        context.signal.throwIfAborted();
        if (prior) return { output: prior.output };
        if (skip) return { output: { skipped: true } };
        const authorized = permit && binding?.kind === 'executor' ? { ...binding, approval_id: permit } : binding;
        return { output: await perform(user, job, node, authorized, inputs, executors, context.signal, policy, operation) };
      });
    }));
    // Reopening a batch replays successful steps but re-invokes every failed
    // one. A sibling with no retry allowance must therefore stop the batch.
    let retry: { node: string; reason: string } | undefined;
    for (const [i, result] of settled.entries()) {
      const { node, reuse } = operations[i];
      if (result.status === 'rejected') {
        const reason = await retryReason(job, node, result.reason);
        if (reason) {
          retry ??= { node: node.id, reason };
          continue;
        }
        if (result.reason instanceof HttpError) {
          throw new HttpError(result.reason.statusCode, result.reason.code, node.id + ' · ' + result.reason.message);
        }
        throw result.reason;
      }
      const output = await childResult(user, job, node, result.value, reuse);
      if (!output) return workflowSettled;
      outputs.set(node.id, output);
      artifacts.push({ node: node.id, hash: hash(output), skipped: !!output.skipped });
    }
    if (retry) {
      await park(job, { stage: 'retrying', ...retry });
      return workflowSettled;
    }
  }
  await context.assertActive();
  await finishDiagram(user, job, artifacts, publication);
  return workflowSettled;
}
