import type { AgentEvent, AgentGroup, AgentTask } from '../../../domain/agent-types.js';

type Task = Pick<AgentTask, 'key' | 'status' | 'attempts' | 'depends_on' | 'started_at' | 'finished_at'>;
type Entry = Pick<AgentEvent, 'cursor' | 'task_key' | 'kind' | 'created_at'>;
type Span = { key: string; start: number; end: number; intent: bigint; settled: bigint };
type Overlap = { left: string; right: string; ms: number };

export function timestamp(value: string | null) {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

export function duration(ms: number) {
  return ms < 1000 ? ms + ' 毫秒' : ms / 1000 + ' 秒';
}

function strongestOverlap(spans: Span[]) {
  let best: Overlap | undefined;
  for (const [i, left] of spans.entries()) {
    for (let j = i + 1; j < spans.length; ++j) {
      const right = spans[j]!;
      // A server clock adjustment can make sequential events appear to overlap.
      if (left.settled < right.intent || right.settled < left.intent) continue;
      const ms = Math.min(left.end, right.end) - Math.max(left.start, right.start);
      // A shared millisecond boundary doesn't establish overlap.
      if (ms > (best?.ms ?? 0)) best = { left: left.key, right: right.key, ms };
    }
  }
  return best;
}

// started_at is the first claim, even after retry. attempts counts durable
// dispatch intents, not leases, remote receipts, or model calls. Never fill
// missing endpoints from the browser clock or another task's events.
export function timing(group: Pick<AgentGroup, 'event_cursor'> & { tasks: Task[] }, events: Entry[]) {
  const cursor = BigInt(group.event_cursor);
  // SSE can run ahead of the snapshot. The history is also capped at 1,000
  // events, so don't infer an uneventful run from the absence of a retry.
  const history = events.filter(event => BigInt(event.cursor) <= cursor);
  const complete = BigInt(history.length) === cursor
    && history.every((event, i) => event.cursor === String(i + 1));
  const byTask = new Map<string, Entry[]>();
  for (const entry of history) if (entry.task_key) {
    const log = byTask.get(entry.task_key) ?? [];
    log.push(entry);
    byTask.set(entry.task_key, log);
  }
  const points: number[] = [];
  const spans: Span[] = [];
  const tasks = new Map(group.tasks.map(t => [t.key, t]));
  const rows = group.tasks.map(task => {
    const log = byTask.get(task.key) ?? [];
    const has = (kind: string) => log.some(entry => entry.kind === kind);
    const claims = log.filter(entry => entry.kind === 'started');
    const intents = log.filter(entry => entry.kind === 'dispatched');
    const start = timestamp(task.started_at);
    const end = ['succeeded', 'failed', 'cancelled'].includes(task.status)
      ? timestamp(task.finished_at) : undefined;
    const elapsed = start !== undefined && end !== undefined && end >= start ? end - start : undefined;
    const latest = intents.length === task.attempts ? timestamp(intents.at(-1)?.created_at ?? null) : undefined;
    const dispatch = start !== undefined && latest !== undefined && start <= latest && (end === undefined || latest <= end)
      ? latest : undefined;
    for (const point of [start, dispatch, end]) if (point !== undefined) points.push(point);

    const notes: string[] = [];
    if (has('retry')) notes.push('有重试或核对请求');
    if (claims.length > 1) notes.push('多次认领');
    if (has('interrupted')) notes.push('执行曾中断');
    if (has('reconciling')) notes.push('有回执核对记录');
    if (has('waiting_external')) notes.push('曾等待外部结果');
    if (has('unknown')) notes.push('曾缺少回执');
    if (has('pause')) notes.push('有暂停记录');
    if (start !== undefined && end !== undefined && elapsed === undefined) notes.push('时间顺序异常');
    if (task.status === 'cancelled' && task.attempts) notes.push('取消时间不能确认外部程序已退出');
    const settled = log.find(entry => entry.kind === 'succeeded');
    if (complete && settled && task.status === 'succeeded' && task.attempts === 1 && claims.length === 1
      && !notes.length && dispatch !== undefined && end !== undefined) {
      const intent = BigInt(intents[0]!.cursor);
      if (BigInt(claims[0]!.cursor) < intent && intent < BigInt(settled.cursor))
        spans.push({ key: task.key, start: dispatch, end, intent, settled: BigInt(settled.cursor) });
    }

    const dependencies = (task.depends_on ?? []).map(key => tasks.get(key));
    const finishes = dependencies.map(dep => dep?.status === 'succeeded' ? timestamp(dep.finished_at) : undefined);
    const after = start !== undefined && finishes.length && finishes.every(t => t !== undefined)
      ? start - Math.max(...finishes) : undefined;
    return { task, start, end, elapsed, dispatch, notes, after };
  });
  if (!rows.some(row => row.start !== undefined)) return;
  return { rows, complete, overlap: strongestOverlap(spans), comparable: spans.length,
    first: Math.min(...points), last: Math.max(...points) };
}
