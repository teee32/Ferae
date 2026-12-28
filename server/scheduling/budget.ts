import { externalCancelRequested } from '../runs/cancellation.js';
import { databasePoolSize, feraeSetting } from '../environment.js';
import { availableParallelism, totalmem } from 'node:os';
import type { PoolClient } from '../db.js';

export interface ResourceCost {
  cpuCores: number;
  memoryMb: number;
  ioSlots: number;
  childSlots: number;
  gpuMemoryMb: number;
}
export interface LocalBudget extends ResourceCost {
  mode: 'auto' | 'fixed';
  batchSlots: number;
}
export interface ActiveBudget extends ResourceCost {
  batchCount: number;
}

function setting(name: string, fallback: number, min: number, max: number): number {
  const value = feraeSetting(name);
  if (value === undefined) return fallback;
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
    throw new Error(`FERAE_${name} or VIBE_${name} must be an integer from ${min} to ${max}`);
  }
  return Number(value);
}

const mib = 1024 * 1024;
const smallMemory = 48;
const heavyMemory = 256;

/** Host settings, never job payloads. These are reservations, not OS limits. */
export function localBudget(): LocalBudget {
  // libuv accounts for CPU affinity and, on Linux, cgroup quotas.
  const cores = availableParallelism();
  const memory = Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / mib);
  const cpuCores = Math.min(cores, setting('LOCAL_CPU_CORES', cores, 1, 65536));
  const memoryMb = Math.min(memory, setting('LOCAL_MEMORY_MB', Math.max(smallMemory, Math.floor(memory / 2)), smallMemory, 2 ** 31 - 1));
  const mode = feraeSetting('BATCH_SLOTS') === 'auto' ? 'auto' : 'fixed';
  const requested = mode === 'auto'
    ? Math.min(cpuCores, setting('BATCH_MAX_SLOTS', 4, 1, 8))
    : setting('BATCH_SLOTS', 1, 1, 8);
  // A staging transaction can need a second client. Leave headroom for
  // heartbeats and foreground work, including at the two-connection minimum.
  const pool = databasePoolSize();
  const batchSlots = Math.max(1, Math.min(requested, cpuCores * 2, Math.floor(memoryMb / smallMemory), pool - 2));
  return {
    mode, batchSlots, cpuCores, memoryMb,
    ioSlots: setting('LOCAL_IO_SLOTS', 1, 1, 64),
    childSlots: setting('LOCAL_CHILD_SLOTS', Math.min(4, cpuCores), 1, 64),
    gpuMemoryMb: setting('LOCAL_GPU_MEMORY_MB', 0, 0, 2 ** 31 - 1),
  };
}

const lockSql = "SELECT pg_advisory_xact_lock(7631042,'research_jobs'::regclass::int)";

/** Serialize the snapshot and reservation only, never the work itself. */
export async function lockBudget(client: PoolClient): Promise<void> {
  await client.query(lockSql);
}

/** Piggyback a bounded depth hint on the existing batch reservation lock.
 * This snapshot may predate a lock wait. It only picks the cheaper query
 * shape. Both claims take a fresh snapshot and check every eligibility rule. */
export async function lockBatchBudget(client: PoolClient): Promise<boolean> {
  // Match research_jobs_queue_claim. Without the ordered prefix, a long
  // deferred backlog can lead PostgreSQL to scan the whole table on idle polls.
  const { rows } = await client.query<{ deep: boolean }>(`${lockSql}, EXISTS(
    SELECT 1 FROM research_jobs WHERE queue='batch' AND status='queued'
      AND available_at<=statement_timestamp()
    ORDER BY available_at,created_at OFFSET 128 LIMIT 1
  ) AS deep`);
  return rows[0]!.deep;
}

// The same estimate is used for candidates and for running leases. The
// immutable revision, pinned processor plan and server-defined job kind
// determine the class. A user-supplied cost or priority has no effect.
// Office conversion can launch LibreOffice on even a tiny input. Small TeX
// archives can expand or resolve to a compiled PDF. Only plain-text parsers
// can safely use the lighter reservation based on the original byte count.
// 0 = small, 1 = small with a processing child, 2 = I/O- or compute-heavy.
export const batchClass = `CASE
  WHEN r.kind IN ('compile','workflow','research_task','vibe')
    OR d.byte_size>=262144 OR d.mime IN ('application/pdf','application/epub+zip')
    OR (r.kind='parse' AND d.mime NOT IN ('text/markdown','text/csv','text/plain'))
    OR r.payload->>'parser' IN ('ocr','docling') THEN 2
  WHEN (r.kind='parse' AND r.processing_plan#>>'{processors,text}'='rust')
    OR (r.kind='index_enrichment' AND r.payload->>'target'='structure'
        AND r.processing_plan#>>'{processors,structure}'='rust') THEN 1
  ELSE 0 END`;

/** Call after lockBudget() in a READ COMMITTED transaction. Reconciliation
 * of a previously dispatched tool excludes its own durable reservation. */
async function usage(client: PoolClient, skipJob?: string) {
  const { rows } = await client.query<{
    small: number; child: number; heavy: number;
    cpu: number; memory: number; io: number; children: number; gpu: number;
  }>(`WITH running AS MATERIALIZED (
    SELECT ${batchClass} AS cost FROM research_jobs r
    LEFT JOIN document_revisions d ON d.id=r.revision_id
    WHERE r.queue='batch' AND r.status='running' AND r.lease_until>statement_timestamp()
      AND r.id IS DISTINCT FROM $1::uuid
  ), tools AS (
    SELECT COALESCE(sum(l.cpu_cores),0)::float8 AS cpu, COALESCE(sum(l.memory_mb),0)::float8 AS memory,
      COALESCE(sum(l.io_slots),0)::float8 AS io, COALESCE(sum(l.child_slots),0)::float8 AS children,
      COALESCE(sum(l.gpu_memory_mb),0)::float8 AS gpu
    FROM local_execution_reservations l
    JOIN research_jobs j ON j.id=l.job_id JOIN executor_runs x ON x.job_id=j.id
    WHERE l.job_id IS DISTINCT FROM $1::uuid AND
      (j.status IN ('queued','running') OR (x.cancel_sent_at IS NULL AND ${externalCancelRequested}))
  )
  SELECT tools.*, b.* FROM tools CROSS JOIN (
    SELECT count(*) FILTER (WHERE cost=0)::int AS small,
      count(*) FILTER (WHERE cost=1)::int AS child, count(*) FILTER (WHERE cost=2)::int AS heavy
    FROM running
  ) b`, [skipJob ?? null]);
  const { small, child, heavy, cpu, memory, io, children, gpu } = rows[0]!;
  const total: ActiveBudget = {
    batchCount: small + child + heavy,
    cpuCores: cpu + (small + child) / 2 + heavy,
    memoryMb: memory + (small + child) * smallMemory + heavy * heavyMemory,
    ioSlots: io + heavy,
    childSlots: children + child + heavy,
    gpuMemoryMb: gpu,
  };
  const tools: ActiveBudget = {
    batchCount: 0, cpuCores: cpu, memoryMb: memory, ioSlots: io, childSlots: children, gpuMemoryMb: gpu,
  };
  return { total, tools };
}

export async function activeBudget(client: PoolClient, skipJob?: string): Promise<ActiveBudget> {
  return (await usage(client, skipJob)).total;
}

/** Largest class that can start with the remaining resources. A single
 * large job can consume the entire memory allowance on a small host. */
export function admittedClass(budget: LocalBudget, active: ActiveBudget, limit: number): number {
  if (active.batchCount >= Math.min(budget.batchSlots, limit) ||
      active.cpuCores + 0.5 > budget.cpuCores || active.memoryMb + smallMemory > budget.memoryMb) return -1;
  if (active.childSlots >= budget.childSlots) return 0;
  if (active.ioSlots >= budget.ioSlots || active.cpuCores + 1 > budget.cpuCores ||
      active.memoryMb + Math.min(heavyMemory, budget.memoryMb) > budget.memoryMb) return 1;
  return 2;
}

/** Draining only releases batch leases. Preserve long-lived tool reservations
 * in both projections of the same snapshot, including unconfirmed stops. */
export async function batchCapacity(client: PoolClient, budget: LocalBudget, limit: number) {
  const { total, tools } = await usage(client);
  const capacity = admittedClass(budget, total, limit);
  const afterDrain = total.batchCount && capacity >= 0 && capacity < 2
    ? admittedClass(budget, tools, limit) : capacity;
  return { capacity, afterDrain };
}
