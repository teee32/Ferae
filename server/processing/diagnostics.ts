import { channel } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';

/** Opt-in, content-free measurements. Node CPU is process-wide and can overlap other requests. */
export const transportDiagnostics = channel('ferae.processing.transport');
type Metrics = { bytes?: number; files?: number; inline?: boolean; reused?: boolean };
export function measure(operation: string, phase: string) {
  if (!transportDiagnostics.hasSubscribers) return;
  const started = performance.now();
  const first = process.cpuUsage();
  return (metrics?: Metrics) => {
    const elapsedMs = performance.now() - started;
    const cpu = process.cpuUsage(first);
    transportDiagnostics.publish({ operation, phase, elapsedMs, cpuMs: (cpu.system + cpu.user) / 1000, ...metrics });
  };
}

/** Never forward arbitrary fields (in particular paths or source text) from the child. */
export function nativeTimings(operation: string, timings: unknown): void {
  if (!transportDiagnostics.hasSubscribers || !timings || typeof timings !== 'object') return;
  for (const phase of ['rust_input', 'rust_decode', 'rust_kernel', 'rust_output', 'rust_sync', 'rust_other']) {
    const ns = (timings as Record<string, unknown>)[phase];
    if (typeof ns === 'number' && Number.isSafeInteger(ns) && ns >= 0) {
      transportDiagnostics.publish({ operation, phase, elapsedMs: ns / 1e6 });
    }
  }
}
