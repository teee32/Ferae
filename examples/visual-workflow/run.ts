import { setting, outputName } from '../lib/settings.mjs';
import { pathToFileURL } from 'node:url';
import type { WorkflowApproval } from '../../domain-sdk/reading.js';
import { projectSession } from '../project-session.js';

type Client = ReturnType<typeof projectSession>;
type Job = Awaited<ReturnType<Client['workflows']['start']>>;

/** Keep run-specific data out of the reusable diagram. A human can also edit
 * this template in the visual editor while a pinned v1 continues running. */
export async function reviewCalculation(client: Client, value: number, threshold: number) {
  const { workflows } = client;
  const plan = await workflows.create({
    name: '计算平方并复核',
    visual: {
      concurrency: 1,
      nodes: [
        { id: 'n1', x: 0, y: 0, op: { kind: 'input' } },
        { id: 'n2', x: 240, y: 0, op: { kind: 'tool', tool: 'square' } },
        { id: 'n3', x: 480, y: 0, op: { kind: 'validate', cmp: 'lte' } },
        { id: 'n4', x: 720, y: 0, op: { kind: 'approval', mode: 'manual' } },
        { id: 'n5', x: 960, y: 0, op: { kind: 'report' } },
      ],
      edges: [
        { source: 'n1', target: 'n2' },
        { source: 'n2', target: 'n3' },
        { source: 'n3', target: 'n4' },
        { source: 'n4', target: 'n5' },
      ],
    },
  });
  return workflows.start({
    template_id: plan.id,
    version: plan.version,
    bindings: [
      { node: 'n1', kind: 'input', value },
      { node: 'n3', kind: 'validate', threshold },
      { node: 'n4', kind: 'approval', automatic: false },
    ],
  });
}

const stopped = (job: Job) =>
  !['queued', 'running'].includes(job.status) ||
  ['waiting_approval', 'paused'].includes(job.progress?.stage ?? '');

export async function inspect(client: Client, id: string, signal?: AbortSignal) {
  const { workflows } = client;
  const { job } = await workflows.status(id);
  if (stopped(job)) return job;
  for await (const event of workflows.subscribe(id, job.event_cursor, signal)) {
    if (stopped(event)) {
      const current = await workflows.status(id);
      if (stopped(current.job)) return current.job;
    }
  }
  return (await workflows.status(id)).job;
}

const confirmation = (review: WorkflowApproval) => review.event_cursor + ':' + review.operation_hash;

export async function confirmOnce(client: Client, id: string, marker: string) {
  const { workflows } = client;
  const pending = workflows.pendingApproval((await workflows.status(id)).job);
  if (!pending || pending.job_id !== id || confirmation(pending) !== marker)
    throw new Error('审批已变化，请去掉 --approve 后重新核对当前操作');
  await workflows.approve(pending);
}

function showReview(review: WorkflowApproval) {
  const labels = { approval: '复核输入', agent: '发送资料给研究模型', executor: '执行程序', publish: '发布项目报告' };
  console.log('待确认 · ' + labels[review.preview.op.kind] + '。请核对操作、输入和策略摘要。');
  // JSON escapes terminal controls in filenames and questions. Never print
  // the whole job payload, other nodes' parameters or the session.
  console.log(JSON.stringify(review, null, 2));
  const permit = review.preview.execution_approval;
  if (permit) {
    console.log('此节点需要项目许可。请在工作流中申请并等待负责人批准，再确认本次操作。');
    if (!permit.request_id) return;
  }
  console.log('可在浏览器复核。若同意本次操作，也可以执行一次以下命令。');
  console.log(outputName('WORKFLOW_RUN') + '=' + review.job_id +
    ' node --import tsx examples/visual-workflow/run.ts --approve ' + confirmation(review));
}

async function main(args: string[]) {
  const existing = setting('WORKFLOW_RUN');
  if (args.length && (!existing || args.length !== 2 || args[0] !== '--approve' ||
    !/^[1-9][0-9]*:[0-9a-f]{64}$/.test(args[1])))
    throw new Error('请指定已有的 FERAE_WORKFLOW_RUN（旧名 VIBE_WORKFLOW_RUN） 和本次完整的 --approve 游标:操作摘要');
  const client = projectSession();
  const id = existing ?? (await reviewCalculation(client, 3, 10)).id;
  console.log(outputName('WORKFLOW_RUN') + '=' + id);
  if (args.length) await confirmOnce(client, id, args[1]);
  const job = await inspect(client, id, AbortSignal.timeout(60_000));
  console.log(job.status, job.progress?.stage, job.error_code ?? '');
  const pending = client.workflows.pendingApproval(job);
  if (pending) showReview(pending);
  if (job.status === 'succeeded') console.log((await client.workflows.steps(id)).items.at(-1)?.output);
  if (job.status === 'failed') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : '工作流操作失败');
    process.exitCode = 1;
  });
}
