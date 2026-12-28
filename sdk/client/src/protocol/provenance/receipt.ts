import type { connectReading } from '../../domain/reading.js';
import { planReplay, type Graph } from './lineage.js';

type Plan = ReturnType<typeof planReplay>;
export type Receipt = { attempt: string; created: number; changes: [string, string][]; digest: string };
const fresh = (created: number) => Number.isSafeInteger(created) && created <= Date.now() && Date.now() - created < 86_400_000;
const id = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

/** Store only the idempotency attempt and exact replacement pins. The
 * fingerprint detects plan drift. It grants no permission or approval. */
export function replayReceipt(user: string, project: string, target: string, storage = () => window.sessionStorage) {
  const key = `vibe:replay:1:${user}:${project}:${target}`;
  function read(): Receipt | undefined {
    try {
      const raw = storage().getItem(key);
      if (!raw) return;
      const entry: Receipt = JSON.parse(raw);
      if (id(entry.attempt) && fresh(entry.created) && typeof entry.digest === 'string' && /^[a-f0-9]{64}$/.test(entry.digest)
        && Array.isArray(entry.changes) && entry.changes.length <= 512
        && entry.changes.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(id))) return entry;
    } catch { /* Browser storage is optional. */ }
    return undefined;
  }

  async function bind(plan: Plan, existing?: Receipt): Promise<Receipt> {
    const attempt = existing?.attempt ?? crypto.randomUUID();
    const created = existing?.created ?? Date.now();
    if (!fresh(created)) throw new Error('续接已过期，请先在任务记录中核对上次进度。');
    const changes = [...plan.changes];
    const steps = plan.steps.map(({ id, kind, input_version_ids, run }) =>
      [id, kind, input_version_ids, run.id, run.tool, run.version, run.environment]);
    const data = JSON.stringify([key, attempt, created, changes, steps]);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
    const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    if (existing && (existing.digest !== digest || existing.changes.length !== changes.length)) {
      throw new Error('重跑计划与上次不一致，请核对任务记录和输入版本。');
    }
    return { attempt, created, changes, digest };
  }

  function save(entry: Receipt) {
    const previous = read();
    if (previous && previous.attempt !== entry.attempt) throw new Error('已有其他重跑进度，请刷新来源面板。');
    try { storage().setItem(key, JSON.stringify(entry)); return read()?.attempt === entry.attempt; }
    catch { return false; }
  }

  function clear(entry: Receipt) {
    try { if (read()?.attempt === entry.attempt) storage().removeItem(key); }
    catch { /* A blocked store cannot affect server-side tasks. */ }
  }

  return { read, bind, save, clear };
}

/** Rebuild the plan from the authenticated graph, preserving an earlier
 * selection even when its artifact has since advanced again. */
export function resumePlan(graph: Graph, target: string, receipt: Receipt) {
  const selected = new Map(receipt.changes);
  const nodes = graph.nodes.map(row => ({ ...row, head_id: selected.get(row.id) ?? row.head_id }));
  return planReplay({ ...graph, nodes }, target, new Set(selected.keys()));
}

export async function verifyPins(
  client: Pick<ReturnType<typeof connectReading>, 'version'>, graph: Graph, plan: Plan, signal: AbortSignal,
) {
  for (const [id, pin] of plan.changes) {
    const original = graph.nodes.find(row => row.id === id);
    if (original?.head_id === pin) continue;
    signal.throwIfAborted();
    const version = await client.version(pin);
    if (!original || version.id !== pin || version.project_id !== graph.project_id || !version.sealed_at ||
      version.artifact_id !== original.artifact_id || version.kind !== original.kind) {
      throw new Error('无法核对上次选定的输入版本，请检查原始产物。');
    }
  }
}
