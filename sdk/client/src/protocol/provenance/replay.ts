import type { connectReading } from '../../domain/reading.js';
import type { Graph, Step, planReplay } from './lineage.js';

type Client = ReturnType<typeof connectReading>;
type Run = Awaited<ReturnType<Client['run']>>;

async function waitForRun(client: Client, run: Run, signal: AbortSignal, update: (run: Run) => void) {
  signal.throwIfAborted();
  update(run);
  if (run.status === 'queued' || run.status === 'running' || run.status === 'unknown') {
    for await (const event of client.subscribe(run.id, '', signal)) {
      update(event);
      if (event.status === 'succeeded' || event.status === 'failed' || event.status === 'cancelled') return event;
    }
    signal.throwIfAborted();
    const snapshot = await client.task(run.id);
    update(snapshot);
    return snapshot;
  }
  return run;
}

function sameTool(binding: Step['run'], catalog: Awaited<ReturnType<Client['catalog']>>['items'][number]) {
  return binding.tool === catalog.tool && binding.version === catalog.version && binding.environment === catalog.environment;
}

/** Each step uses the normal project run admission, approval and publication
 * fences. A repeated attempt ID retrieves existing jobs after a disconnect.
 * Never move an existing head or replay a historical approval. */
export async function replay(
  client: Client, project: Graph['project_id'], plan: ReturnType<typeof planReplay>,
  attempt: string, signal: AbortSignal, update: (run: Run) => void,
) {
  const { items } = await client.catalog();
  const resolved = new Map(plan.changes);
  for (const step of plan.steps) {
    if (!items.some(item => sameTool(step.run, item))) throw new Error('工具或运行环境已不可用，历史版本仍可查看');
  }
  for (const step of plan.steps) {
    signal.throwIfAborted();
    const input_version_ids = step.input_version_ids.map(id => resolved.get(id) ?? id);
    const queued = await client.run(step.run, { kind: step.kind, input_version_ids }, 'replay.' + attempt + '.' + step.id);
    const run = await waitForRun(client, queued, signal, update);
    signal.throwIfAborted();
    if (run.status !== 'succeeded' || !run.result) {
      throw new Error('重跑未完成，已停止后续步骤 · ' + (run.error_code ?? run.status));
    }
    const output = await client.version(run.result.version_id);
    if (run.id !== queued.id || run.project_id !== project || !sameTool(step.run, run.input) ||
      output.id !== run.result.version_id || output.project_id !== project || !output.sealed_at || output.run_id !== run.id ||
      output.artifact_id !== run.result.artifact_id || output.kind !== step.kind ||
      output.input_version_ids.length !== input_version_ids.length ||
      output.input_version_ids.some((id, i) => id !== input_version_ids[i])) {
      throw new Error('返回版本与提交的计算不匹配，已停止后续步骤');
    }
    resolved.set(step.id, output.id);
  }
  return resolved;
}
