/** Timer ticks and immediate completion requests share one upload worker. */
export function createUploadWorker(
  processNext: (signal: AbortSignal) => Promise<unknown>,
  cleanupUploads: () => Promise<void>,
  cleanupDrafts: () => Promise<void>,
  now = () => performance.now(),
) {
  const controller = new AbortController();
  const { signal } = controller;
  let pending: Promise<void> | undefined;
  let cleanupAt = 0;

  async function run() {
    if (signal.aborted) return;
    try {
      await processNext(signal);
    } catch { /* Retry uploads on the next tick, independently of cleanup. */ }
    if (now() < cleanupAt) return;
    for (const cleanup of [cleanupUploads, cleanupDrafts]) {
      if (signal.aborted) return;
      try {
        await cleanup();
      } catch { /* Retry each store next cycle. Errors may contain private paths. */ }
    }
    cleanupAt = now() + 30_000;
  }

  return {
    tick() {
      if (!pending && !signal.aborted) {
        pending = Promise.resolve().then(run).finally(() => { pending = undefined; });
      }
      return pending;
    },
    stop() {
      controller.abort();
      return pending;
    },
  };
}
