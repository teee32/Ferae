import { WorkAvailable } from '../research/availability.js';
import type { Executor } from './executor.js';

/**
 * One dispatch slot. Check a just-queued tool without sleeping through all
 * the inactive bindings. At least every other turn still visits the next
 * binding, even if local requests keep arriving for the same tool.
 */
export class ExecutorRotation {
  readonly changes = new WorkAvailable();
  readonly #pending = new Set<Executor>();
  #index = 0;
  #preferred = false;

  constructor(readonly executors: readonly Executor[]) {}

  queued(executor: Executor) {
    this.#pending.add(executor);
    this.changes.notify();
  }

  take(): Executor {
    const preferred = this.#preferred ? undefined : this.#pending.values().next().value;
    this.#preferred = !!preferred;
    const executor = preferred ?? this.executors[this.#index++ % this.executors.length]!;
    this.#pending.delete(executor);
    return executor;
  }

  async idle(observed: number, signal: AbortSignal) {
    if (this.#pending.size === 0) await this.changes.wait(observed, 400, signal);
  }
}
