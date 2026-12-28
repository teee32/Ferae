import { feraeSetting } from '../environment.js';
import { digest } from '../research/text.js';

type Entry = { bytes: Buffer; sha256: string; expires: number };
type Computation = { promise: Promise<Buffer>; signal: AbortSignal };

// A process-local cache of deterministic chart bytes only. No access grants,
// sessions, version handles or paths are stored. Never cache a publication.
export class ChartResults {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Computation>();
  private bytes = 0;
  private hits = 0;
  private joins = 0;
  private computes = 0;
  private invalid = 0;
  constructor(private readonly maxBytes: number, private readonly ttlMs = 300_000) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * 1024 ** 2 ||
        !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 3600_000) {
      throw new RangeError('Invalid chart cache budget or lifetime');
    }
  }
  stats() {
    return { hits: this.hits, joins: this.joins, computes: this.computes, invalid: this.invalid,
      entries: this.entries.size, bytes: this.bytes, pending: this.pending.size };
  }
  clear() {
    this.entries.clear();
    this.pending.clear(); // In-flight owners can still publish, but cannot refill the cache.
    this.bytes = 0;
  }
  private drop(key: string, entry: Entry) {
    this.entries.delete(key);
    this.bytes -= entry.bytes.length;
  }
  private store(key: string, bytes: Buffer) {
    if (!bytes.length || bytes.length > Math.min(this.maxBytes, 1024 ** 2)) return;
    const now = performance.now();
    for (const [key, entry] of this.entries) {
      if (entry.expires <= now || this.entries.size >= 256 || this.bytes + bytes.length > this.maxBytes) {
        this.drop(key, entry);
      }
    }
    this.entries.set(key, { bytes: Buffer.from(bytes), sha256: digest(bytes), expires: now + this.ttlMs });
    this.bytes += bytes.length;
  }
  async get(key: string, signal: AbortSignal, render: () => Promise<Buffer>): Promise<{ bytes: Buffer; reused: boolean }> {
    signal.throwIfAborted();
    const entry = this.entries.get(key);
    if (entry) {
      if (entry.expires > performance.now() && digest(entry.bytes) === entry.sha256) {
        this.entries.delete(key);
        this.entries.set(key, entry);
        this.hits++;
        return { bytes: Buffer.from(entry.bytes), reused: true };
      }
      this.invalid++;
      this.drop(key, entry);
    }
    const current = this.pending.get(key);
    if (current) {
      // Never let a joining run cancel the owner, or inherit its cancellation.
      let abort!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      try {
        const value = await Promise.race([current.promise, cancelled]);
        signal.throwIfAborted();
        this.joins++;
        return { bytes: Buffer.from(value), reused: true };
      } catch (err) {
        signal.throwIfAborted();
        if (!current.signal.aborted) throw err;
        if (this.pending.get(key) === current) this.pending.delete(key);
        return this.get(key, signal, render);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    this.computes++;
    // Only share the pure calculation. Authorize, hash and publish in each run.
    const op = { signal, promise: Promise.resolve().then(render).then(bytes => {
      signal.throwIfAborted();
      return Buffer.from(bytes);
    }) };
    if (this.pending.size < 32) this.pending.set(key, op);
    try {
      const bytes = await op.promise;
      signal.throwIfAborted();
      if (this.pending.get(key) === op) this.store(key, bytes);
      return { bytes: Buffer.from(bytes), reused: false };
    } finally {
      if (this.pending.get(key) === op) this.pending.delete(key);
    }
  }
}

export function configuredResults() {
  const value = feraeSetting('LOCAL_RESULT_CACHE_MB') ?? '0';
  if (!/^\d+$/u.test(value)) throw new RangeError('FERAE_LOCAL_RESULT_CACHE_MB or VIBE_LOCAL_RESULT_CACHE_MB must be an integer from 0 to 64');
  const mb = Number(value);
  return mb === 0 ? undefined : new ChartResults(mb * 1024 ** 2);
}
