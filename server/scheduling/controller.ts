import { channel } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import type { LocalBudget } from './budget.js';

// Sampled process-level counters only, available to local diagnostics subscribers.
const admission = channel('ferae.scheduling.admission');

// Only authenticated reading requests reach this hook. Record a timestamp,
// never paths, content, identity or client-supplied priority.
const reading = /^\/api\/v1\/(?:search|reading\/recent|projects\/:id\/notes|documents\/:id(?:\/(?:blocks|position|file|structure|reading-activity|selections\/resolve|annotations))?)$/u;
// Count actual preparation and page fetches, never the status polling loop.
const readingPdf = /^\/api\/v1\/documents\/:id\/pdf\/(?:prepare|pages\/:page\/(?:prepare|text|image))$/u;
let busyUntil = 0;
export function foregroundBusy() { return performance.now() < busyUntil; }
export function foregroundActivity(route?: string): void {
  if (route === undefined || reading.test(route) || readingPdf.test(route)) busyUntil = performance.now() + 1250;
}

/** pg-pool hands idle clients to queued callbacks on the next tick. Those
 * requests already have a matching connection and do not signal pressure. */
export function connectionBacklog(pool: { waitingCount: number; idleCount: number }): number {
  return Math.max(0, pool.waitingCount - pool.idleCount);
}

export interface Pressure {
  now: number;
  foreground: boolean;
  waiting: number;
  heapRatio: number;
  freeMb: number;
  loopUtilization: number;
}

/** Compute a new admission ceiling. Lower limits never interrupt a lease. */
export class BatchController {
  #target: number;
  #changed: number;
  #healthySince: number | undefined;
  #loop = performance.eventLoopUtilization();
  #sampled = -Infinity;
  #lastReported?: number;
  #utilization = 0;
  #heapRatio = 0;
  #freeMb = Infinity;

  constructor(readonly budget: LocalBudget, start = performance.now()) {
    this.#target = budget.mode === 'auto' ? 1 : budget.batchSlots;
    this.#changed = this.#healthySince = start;
  }

  idle(): void {
    if (this.budget.mode === 'auto') {
      this.#target = 1;
      this.#healthySince = undefined;
    }
  }

  limit(active: number, waiting: number): number {
    const now = performance.now();
    const sampled = now - this.#sampled >= 250;
    if (sampled) {
      this.#utilization = performance.eventLoopUtilization(this.#loop).utilization;
      this.#loop = performance.eventLoopUtilization();
      const heap = getHeapStatistics();
      this.#heapRatio = heap.used_heap_size / heap.heap_size_limit;
      this.#freeMb = process.availableMemory() / (1024 * 1024);
      this.#sampled = now;
    }
    const pressure = {
      now, waiting, foreground: now < busyUntil,
      heapRatio: this.#heapRatio, freeMb: this.#freeMb, loopUtilization: this.#utilization,
    };
    const limit = this.update(active, pressure);
    if (admission.hasSubscribers && (sampled || limit !== this.#lastReported)) {
      this.#lastReported = limit;
      admission.publish({ ...pressure, active, limit, ceiling: this.budget.batchSlots,
        healthyMs: this.#healthySince === undefined ? 0 : now - this.#healthySince });
    }
    return limit;
  }

  update(active: number, pressure: Pressure): number {
    const { now, foreground, waiting, heapRatio, freeMb, loopUtilization } = pressure;
    const lowMemory = heapRatio >= 0.85 || freeMb < 128;
    // Do not enter a congested pool. Once the backlog clears, allow one job
    // even on a very small host so an old task can always make progress.
    if (this.budget.mode === 'fixed') return waiting ? 0 : lowMemory ? 1 : this.#target;
    // An empty poll can sleep a whole window. Begin the first quiet
    // interval only when actual work resumes.
    if (this.#healthySince === undefined) {
      if (!active) return waiting ? 0 : 1;
      this.#changed = this.#healthySince = now;
    }
    if (waiting || foreground || lowMemory) {
      this.#target = 1;
      this.#changed = this.#healthySince = now;
    } else if (heapRatio > 0.7 || freeMb < 256 || loopUtilization > 0.7) {
      this.#healthySince = now;
      if (loopUtilization >= 0.9 && now - this.#changed >= 500) {
        this.#target = Math.max(1, this.#target - 1);
        this.#changed = now;
      }
    } else if (active >= this.#target && now - this.#healthySince >= 1000) {
      this.#target = Math.min(this.budget.batchSlots, this.#target + 1);
      this.#changed = this.#healthySince = now;
    }
    return waiting ? 0 : this.#target;
  }
}
