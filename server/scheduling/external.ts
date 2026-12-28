import { z } from 'zod';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { activeBudget, localBudget, lockBudget, type ResourceCost } from './budget.js';

// An operator may size a tool. A manifest, run or plugin cannot set these fields.
export const toolResources = z.strictObject({
  cpu_cores: z.int().min(1).max(64).optional(),
  memory_mb: z.int().min(16).max(2 ** 31 - 1).optional(),
  gpu_memory_mb: z.int().nonnegative().max(2 ** 31 - 1).optional(),
  io_class: z.enum(['normal', 'heavy']).optional(),
});
export type ToolResources = z.input<typeof toolResources>;

export function linuxToolCost(program: string, resources: ToolResources = {}): Readonly<ResourceCost> {
  const hints = toolResources.parse(resources);
  const solver = ['gmsh', 'calculix', 'ngspice'].includes(program);
  return Object.freeze({
    cpuCores: hints.cpu_cores ?? 1,
    memoryMb: hints.memory_mb ?? (solver ? 256 : 128),
    ioSlots: (hints.io_class ?? (solver ? 'heavy' : 'normal')) === 'heavy' ? 1 : 0,
    childSlots: 1,
    gpuMemoryMb: hints.gpu_memory_mb ?? 0,
  });
}

const dimensions = ['cpuCores', 'memoryMb', 'ioSlots', 'childSlots', 'gpuMemoryMb'] as const;

/** Use only while holding the job fence and before consuming a submit attempt.
 * A short transaction serializes admission with batch claims. Remote I/O runs
 * outside the transaction. Durable reservations survive lost responses. */
export async function reserveTool(client: PoolClient, job: string, demand?: Readonly<ResourceCost>): Promise<boolean> {
  if (!demand) return true;
  const budget = localBudget();
  const cost = { ...demand };
  for (const k of dimensions) {
    const minimum = k === 'cpuCores' || k === 'memoryMb' ? 1 : 0;
    if (!Number.isSafeInteger(cost[k]) || cost[k] < minimum || cost[k] > budget[k]) {
      throw new HttpError(409, 'resource_unavailable', '工具资源需求超过本机已配置的预算');
    }
  }
  await lockBudget(client);
  const used = await activeBudget(client, job);
  if (dimensions.some(k => used[k] + cost[k] > budget[k])) return false;
  await client.query(
    `INSERT INTO local_execution_reservations(job_id,cpu_cores,memory_mb,io_slots,child_slots,gpu_memory_mb)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(job_id) DO UPDATE SET
       cpu_cores=EXCLUDED.cpu_cores,memory_mb=EXCLUDED.memory_mb,io_slots=EXCLUDED.io_slots,
       child_slots=EXCLUDED.child_slots,gpu_memory_mb=EXCLUDED.gpu_memory_mb`,
    [job, cost.cpuCores, cost.memoryMb, cost.ioSlots, cost.childSlots, cost.gpuMemoryMb],
  );
  return true;
}

/** A completed or failed dispatch, or acknowledged cancellation, frees capacity.
 * Waiting, uncertain delivery and retry paths keep the original reservation. */
export async function releaseTool(client: PoolClient, job: string) {
  await client.query('DELETE FROM local_execution_reservations WHERE job_id=$1', [job]);
}
