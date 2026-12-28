import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ApiError } from '../src/api.js';
import { digestFile } from '../src/uploads/hash-core.js';
import { UploadStore } from '../src/uploads/store.js';
import { retryAfter, UploadHttpError, withUploadRetry } from '../src/uploads/transport.js';
import type { UploadCapabilities, UploadSession, UploadSnapshot } from '../src/uploads/types.js';

const capabilities: UploadCapabilities = { max_file_bytes: 2 * 1024 ** 3, chunk_bytes: 4, max_parallel_chunks: 2, max_active_uploads: 2, expires_after_hours: 24, legacy_max_file_bytes: 256 * 1024 ** 2 };
const fastWait = async (_ms: number, signal: AbortSignal): Promise<void> => { signal.throwIfAborted(); };
const request = (run: (path: string, options: RequestInit) => Promise<unknown>) => async <T>(path: string, options: RequestInit = {}): Promise<T> => await run(path, options) as T;
const hash = (file: File, bytes: number, progress: (bytes: number) => void, signal: AbortSignal) => digestFile(file, bytes, progress, signal);
const fixture = new File(['abcdefghijkl'], 'fixture.pdf');
function session(overrides: Partial<UploadSession> = {}): UploadSession {
  return { id: 'session', filename: fixture.name, byte_size: fixture.size, sha256: createHash('sha256').update('abcdefghijkl').digest('hex'), chunk_bytes: 4, total_chunks: 3,
    received_chunks: [], received_bytes: 0, status: 'uploading', project_id: null, document_id: null,
    created_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-02T00:00:00Z', error: null, result: null, ...overrides };
}
function completed(value: UploadSession): UploadSession {
  return { ...value, status: 'completed', result: { id: 'document', revision_id: 'revision', job_id: 'parse', parse_status: 'queued' } };
}
function until(store: UploadStore, predicate: (snapshot: UploadSnapshot) => boolean): Promise<void> {
  if (predicate(store.snapshot())) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { unsubscribe(); reject(new Error(`Timed out: ${JSON.stringify(store.snapshot())}`)); }, 3000);
    const unsubscribe = store.subscribe(() => { if (predicate(store.snapshot())) { clearTimeout(timeout); unsubscribe(); resolve(); } });
  });
}

test('upload hashing reads bounded slices and produces complete and per-chunk SHA256', async () => {
  const file = new Blob(['abcdefghijk']);
  const slices: number[] = [];
  const slice = file.slice.bind(file);
  file.arrayBuffer = async () => { throw new Error('Full-file read forbidden'); };
  file.slice = (start, end, type) => { slices.push(Number(end) - Number(start)); return slice(start, end, type); };
  const progress: number[] = [];
  const result = await digestFile(file, 4, bytes => progress.push(bytes));
  assert.deepEqual(slices, [4, 4, 4]);
  assert.deepEqual(progress, [4, 8, 11]);
  assert.equal(result.sha256, createHash('sha256').update('abcdefghijk').digest('hex'));
  assert.deepEqual(result.chunks, ['abcd', 'efgh', 'ijk'].map(value => createHash('sha256').update(value).digest('hex')));
});

test('upload queue survives listener removal and sends at most two bounded blocks concurrently', async () => {
  let current = session(); let active = 0; let maximum = 0; let completions = 0;
  const progress: number[] = [];
  const store = new UploadStore(request(async (path, options) => {
    if (path.endsWith('/capabilities')) return capabilities;
    if (path === '/uploads' && !options.method) return { items: [] };
    if (path === '/uploads') { assert.equal(new Headers(options.headers).get('Idempotency-Key'), 'one-key'); return structuredClone(current); }
    if (options.method === 'PUT') {
      const index = Number(path.split('/').at(-1)); active++; maximum = Math.max(maximum, active);
      assert.ok(options.body instanceof Blob); assert.ok(options.body.size <= 4);
      const bytes = await options.body.arrayBuffer();
      assert.equal(new Headers(options.headers).get('X-Chunk-SHA256'), createHash('sha256').update(new Uint8Array(bytes)).digest('hex'));
      await new Promise(resolve => setTimeout(resolve, index === 0 ? 15 : 1));
      current = { ...current, received_chunks: [...current.received_chunks, index], received_bytes: current.received_bytes + bytes.byteLength };
      active--; return structuredClone(current);
    }
    if (path.endsWith('/complete')) { completions++; current.status = 'assembling'; return structuredClone(current); }
    current = completed(current); return current;
  }), hash, fastWait, () => 'one-key');
  const unsubscribe = store.subscribe(() => progress.push(store.snapshot().entries[0]?.receivedBytes ?? 0));
  try {
    await store.start(fixture, { project_id: 'project' });
    unsubscribe(); // The project view can unmount while the transfer continues.
    await until(store, snapshot => snapshot.entries[0]?.stage === 'completed');
    assert.equal(maximum, 2); assert.equal(completions, 1);
    assert.equal(store.snapshot().entries[0]?.receivedBytes, fixture.size);
    assert.ok(progress.every((value, index) => index === 0 || value >= progress[index - 1]!));
  } finally { unsubscribe(); store.clear(); }
});

test('resuming after a failed block queries server state and skips confirmed blocks', async () => {
  let current = session(); let fail = true; let reads = 0;
  const writes = new Map<number, number>();
  const store = new UploadStore(request(async (path, options) => {
    if (path.endsWith('/capabilities')) return capabilities;
    if (path === '/uploads') return options.method ? structuredClone(current) : { items: [] };
    if (options.method === 'PUT') {
      const index = Number(path.split('/').at(-1)); writes.set(index, (writes.get(index) ?? 0) + 1);
      if (index === 1 && fail) throw new TypeError('Connection interrupted');
      current.received_chunks = [...new Set([...current.received_chunks, index])]; current.received_bytes = current.received_chunks.length * 4;
      return structuredClone(current);
    }
    if (path.endsWith('/complete')) { current = completed(current); return current; }
    reads++; return structuredClone(current);
  }), hash, fastWait, () => 'resume-key');
  try {
    const key = await store.start(fixture, {});
    await until(store, snapshot => snapshot.entries[0]?.stage === 'error');
    assert.equal(writes.get(1), 4, 'initial attempt plus exactly three retries');
    const received = [...current.received_chunks]; const prior = new Map(writes);
    fail = false; await store.resume(key);
    await until(store, snapshot => snapshot.entries[0]?.stage === 'completed');
    for (const index of received) assert.equal(writes.get(index), prior.get(index), `confirmed block ${index} must not be resent`);
    assert.equal(reads, 1);
  } finally { store.clear(); }
});

test('reload after a lost final chunk receipt rechecks the file and completes without resending', async () => {
  const stop = new AbortController();
  let current = session({ received_chunks: [0, 1], received_bytes: 8 });
  const writes: number[] = [];
  let completions = 0;
  const transport = request(async (path, options) => {
    if (path.endsWith('/capabilities')) return capabilities;
    if (path === '/uploads') return { items: [structuredClone(current)] };
    if (options.method === 'PUT') {
      writes.push(Number(path.split('/').at(-1)));
      current = session({ received_chunks: [0, 1, 2], received_bytes: fixture.size });
      // The service committed the block, but the page was stopped before the response arrived.
      stop.abort();
    }
    if (path.endsWith('/complete')) { completions++; current = completed(current); }
    return structuredClone(current);
  });
  const first = new UploadStore(transport, hash, fastWait);
  const restored = new UploadStore(transport, hash, fastWait);
  try {
    await first.initialize();
    await first.resume('session', fixture);
    await assert.rejects(first.waitForResult('session', stop.signal), { name: 'AbortError' });
    const paused = first.snapshot().entries[0]!;
    assert.equal(paused.stage, 'paused');
    assert.equal(paused.checkedBytes, fixture.size);
    assert.equal(paused.receivedBytes, 8);
    assert.equal(completions, 0);
    first.clear();

    await restored.initialize();
    const pending = restored.snapshot().entries[0]!;
    assert.equal(pending.stage, 'needs_file');
    assert.equal(pending.checkedBytes, 0);
    assert.equal(pending.receivedBytes, fixture.size);
    await restored.resume('session', fixture);
    const saved = await restored.waitForResult('session');
    assert.equal(saved.revision_id, 'revision');
    const finished = restored.snapshot().entries[0]!;
    assert.equal(finished.stage, 'completed');
    assert.equal(finished.checkedBytes, fixture.size);
    assert.equal(finished.receivedBytes, fixture.size);
    assert.deepEqual(writes, [2]);
    assert.equal(completions, 1);
  } finally { first.clear(); restored.clear(); }
});

test('a restored upload requires matching contents before any missing block is sent', async () => {
  let writes = 0; const current = session({ received_chunks: [0], received_bytes: 4 });
  const store = new UploadStore(request(async (path, options) => {
    if (options.method) { writes++; throw new Error('No writes permitted'); }
    if (path.endsWith('/capabilities')) return capabilities;
    return path === '/uploads' ? { items: [current] } : current;
  }), hash, fastWait);
  try {
    await store.initialize(); assert.equal(store.snapshot().entries[0]?.stage, 'needs_file');
    await store.resume('session', new File(['ABCDEFGHIJKL'], 'fixture.pdf'));
    await until(store, snapshot => snapshot.entries[0]?.error?.includes('文件内容') === true);
    assert.equal(writes, 0); assert.equal(store.snapshot().entries[0]?.stage, 'needs_file');
  } finally { store.clear(); }
});

test('logout rejects late hash completion and leaves no file or upload metadata in the store', async () => {
  let release!: () => void; let writes = 0;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const store = new UploadStore(request(async (path, options) => {
    if (options.method) writes++;
    return path.endsWith('/capabilities') ? capabilities : { items: [] };
  }), async (file, size, progress) => { await waiting; return digestFile(file, size, progress); }, fastWait, () => 'logout-key');
  await store.start(fixture, {});
  store.clear(); release(); await waiting; await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(writes, 0); assert.deepEqual(store.snapshot().entries, []); assert.equal(store.snapshot().capabilities, null);
});

test('upload retry honors Retry-After and never repeats authorization or content conflicts', async () => {
  const delays: number[] = []; let attempts = 0;
  const value = await withUploadRetry(async () => {
    if (++attempts < 3) throw new UploadHttpError(new ApiError(429, 'rate_limited', 'wait'), 1200);
    return 'ok';
  }, new AbortController().signal, async delay => { delays.push(delay); });
  assert.equal(value, 'ok'); assert.deepEqual(delays, [1200, 1200]);
  for (const status of [401, 403, 409, 413, 422]) {
    let count = 0;
    await assert.rejects(withUploadRetry(async () => { count++; throw new ApiError(status, 'rejected', 'reject'); }, new AbortController().signal, fastWait));
    assert.equal(count, 1);
  }
  assert.equal(retryAfter('2'), 2000); assert.equal(retryAfter('Thu, 01 Jan 1970 00:00:05 GMT', 1000), 4000);
});

test('cancel recovers a lost create response with its original key before deleting the server session', async () => {
  let creates = 0; let deletes = 0; const keys: string[] = [];
  const store = new UploadStore(request(async (path, options) => {
    if (path.endsWith('/capabilities')) return capabilities;
    if (path === '/uploads' && !options.method) return { items: [] };
    if (options.method === 'POST') {
      creates++; keys.push(new Headers(options.headers).get('Idempotency-Key')!);
      if (creates <= 4) throw new TypeError('Server accepted but response was lost');
      return session();
    }
    if (options.method === 'DELETE') { deletes++; return session({ status: 'cancelled' }); }
    throw new Error('Unexpected request');
  }), hash, fastWait, () => 'uncertain-key');
  try {
    const key = await store.start(fixture, {});
    await until(store, snapshot => snapshot.entries[0]?.stage === 'error');
    await store.cancel(key);
    assert.equal(deletes, 1); assert.deepEqual(new Set(keys), new Set(['uncertain-key']));
    assert.equal(store.snapshot().entries[0]?.stage, 'cancelled');
  } finally { store.clear(); }
});

test('a busy block accepted by an earlier request is recovered by checking server state', async () => {
  let current = session({ received_chunks: [0, 1], received_bytes: 8 });
  let puts = 0;
  const store = new UploadStore(request(async (path, options) => {
    if (path.endsWith('/capabilities')) return capabilities;
    if (path === '/uploads') return { items: [structuredClone(current)] };
    if (options.method === 'PUT') {
      puts++; current = { ...current, received_chunks: [0, 1, 2], received_bytes: 12 };
      throw new ApiError(409, 'CHUNK_BUSY', 'Previous transfer still finishing');
    }
    if (path.endsWith('/complete')) return completed(current);
    return structuredClone(current);
  }), hash, fastWait);
  try {
    await store.initialize(); await store.resume('session', fixture);
    await until(store, snapshot => snapshot.entries[0]?.stage === 'completed');
    assert.equal(puts, 1, 'do not retransmit a block the status endpoint already confirms');
  } finally { store.clear(); }
});

test('the browser rejects files above 2 GiB before hashing or sending content', async () => {
  let hashes = 0; let writes = 0;
  const store = new UploadStore(request(async (path, options) => {
    if (options.method) writes++;
    return path.endsWith('/capabilities') ? capabilities : { items: [] };
  }), async (...args) => { hashes++; return hash(...args); }, fastWait);
  const tooLarge = new File(['x'], 'large.pdf');
  Object.defineProperty(tooLarge, 'size', { value: 2 * 1024 ** 3 + 1 });
  try {
    await assert.rejects(store.start(tooLarge, {}), /2048 MiB/u);
    assert.equal(hashes, 0); assert.equal(writes, 0); assert.deepEqual(store.snapshot().entries, []);
  } finally { store.clear(); }
});

test('aborting one upload does not wait for or cancel shared initialization', async () => {
  const metadata = Promise.withResolvers<UploadCapabilities>();
  let reads = 0;
  const store = new UploadStore(request(async path => {
    reads++;
    return path === '/uploads/capabilities' ? metadata.promise : { items: [] };
  }), hash, fastWait);
  const controller = new AbortController();
  const aborting = store.start(fixture, {}, controller.signal);
  const shared = store.initialize();
  controller.abort();
  await assert.rejects(aborting, { name: 'AbortError' });
  assert.equal(store.snapshot().loading, true);
  metadata.resolve(capabilities);
  await shared;
  assert.equal(reads, 2);
  assert.equal(store.snapshot().entries.length, 0);
  assert.equal(store.snapshot().capabilities, capabilities);
});
