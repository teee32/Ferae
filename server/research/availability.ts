/**
 * A local hint, never a source of work or authority. Sample the generation
 * BEFORE claiming so a commit during an empty SELECT cannot cost a whole poll.
 * Keep polling for other processes, expired leases and delayed retries.
 */
export class WorkAvailable {
  #generation = 0;
  readonly #waiting = new Set<() => void>();

  get generation() {
    return this.#generation;
  }

  notify(): void {
    this.#generation++;
    for (const wake of this.#waiting) wake();
  }

  wait(observed: number, fallbackMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || observed !== this.#generation) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.#waiting.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      const timer = setTimeout(wake, fallbackMs);
      this.#waiting.add(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }
}

export const localQueues = { batch: new WorkAvailable(), interactive: new WorkAvailable() };
