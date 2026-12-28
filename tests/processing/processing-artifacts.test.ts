import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createUtf16Pool, openUtf16Pool, readArtifactRows } from '../../server/processing/artifacts.js';
import { ProcessingWorker } from '../../server/processing/client.js';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('task artifacts preserve UTF-16, deduplicate shared strings and reject corrupt references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-'));
  try {
    const writer = await createUtf16Pool(root); const text = '中文😀\ud800\0\r\n\udfff';
    const ref = await writer.append(text); assert.deepEqual(await writer.append(text), ref);
    const artifact = await writer.finish(); assert.equal(artifact.bytes, text.length * 2);
    const reader = await openUtf16Pool(artifact, root);
    try { assert.equal(await reader.read(ref), text); await assert.rejects(reader.read({ offset: 1, length: 1 })); await assert.rejects(reader.read({ offset: artifact.bytes, length: 1 })); } finally { await reader.close(); }
    await assert.rejects(openUtf16Pool({ ...artifact, sha256: '0'.repeat(64) }, root));
    await assert.rejects(openUtf16Pool({ ...artifact, bytes: artifact.bytes + 2 }, root));
    await assert.rejects(openUtf16Pool({ ...artifact, path: join(root, 'missing') }, root), (error: unknown) => {
      const value = error as { code: string; message: string }; assert.equal(value.code, 'processing_output_invalid'); assert.ok(!value.message.includes(root)); return true;
    });
    const outside = await mkdtemp(join(tmpdir(), 'ferae-artifact-outside-'));
    try { const path = join(outside, 'escaped'); await writeFile(path, await readFile(artifact.path)); await assert.rejects(openUtf16Pool({ ...artifact, path }, root)); } finally { await rm(outside, { recursive: true, force: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('prepared work observes cancellation and deadlines during both host phases, closes handles and recovers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-deadline-'));
  const script = join(root, 'worker.mjs');
  await writeFile(script, `import {createInterface} from 'node:readline';import {createHash} from 'node:crypto';
const send=f=>process.stdout.write(JSON.stringify(f)+'\\n');send({kind:'ready',protocol_version:1,engine_version:'vibe-processing-1',operations:['split_utf16']});
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.operation==='cancel')return;const f={protocol_version:1,engine_version:'vibe-processing-1',request_id:r.request_id,attempt:r.attempt,source_fingerprint:r.source_fingerprint,source_identity:r.source_identity};const payload=[{start:0,end:5}];send({...f,kind:'batch',sequence:0,payload});send({...f,kind:'complete',sequence:1,payload:{count:1,batch_count:1,result_count:1,result_sha256:createHash('sha256').update(JSON.stringify(payload)+'\\n').digest('hex')}});});`);
  const worker = new ProcessingWorker(root, process.execPath, [script]);
  try {
    for (const phase of ['prepare', 'consume']) for (const cause of ['abort', 'timeout']) await t.test(`${phase}-${cause}`, async tt => {
      let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; }); let closed = false;
      const controller = new AbortController();
      async function pending(directory: string, signal: AbortSignal) {
        const file = await open(join(directory, 'held-open'), 'wx');
        try {
          entered(); signal.throwIfAborted();
          await new Promise<void>((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
        } finally { await file.close(); closed = true; }
      }
      if (cause === 'timeout') tt.mock.timers.enable({ apis: ['setTimeout'] });
      const work = worker.runPrepared('split_utf16', async (directory, signal) => { if (phase === 'prepare') await pending(directory, signal); return Buffer.from('hello', 'utf16le'); }, async (rows, directory, signal) => { if (phase === 'consume') await pending(directory, signal); return rows; }, controller.signal);
      const rejected = assert.rejects(work, cause === 'timeout' ? { code: 'processing_timeout' } : { name: 'AbortError' });
      await ready; if (cause === 'timeout') tt.mock.timers.tick(120_000); else controller.abort(); await rejected;
      assert.equal(closed, true); assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.processing-')), []);
      tt.mock.timers.reset(); assert.deepEqual((await worker.run('split_utf16', Buffer.from('hello', 'utf16le'))).flat(), [{ start: 0, end: 5 }]);
    });
    const controller = new AbortController(); const pool = await createUtf16Pool(root, 'cancelled.utf16', controller.signal);
    try { const work = pool.append('x'.repeat(16 * 1024 * 1024)); const rejected = assert.rejects(work, { name: 'AbortError' }); setImmediate(() => controller.abort()); await rejected; } finally { await pool.close(); }
  } finally { worker.close(); await rm(root, { recursive: true, force: true }); }
});

test('artifact rows validate full digests, row budgets and manifests before decoding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-rows-'));
  try {
    const writer = await createUtf16Pool(root); const ref = await writer.append('shared\ud800😀'); const strings = await writer.finish();
    const bytes = Buffer.from(JSON.stringify({ title: { $utf16: ref }, quote: { $utf16: ref } }) + '\n');
    const path = join(root, 'rows.jsonl'); await writeFile(path, bytes);
    const manifest = { format: 'artifact-rows-v1', count: 1, rows: { path, bytes: bytes.length, sha256: hash(bytes) }, strings };
    const collect = async (value: unknown, maxRowBytes = 1024) => { const out: unknown[] = []; for await (const row of readArtifactRows([value], root, { maxRecords: 2, maxRowBytes })) out.push(row); return out; };
    assert.deepEqual(await collect(manifest), [{ title: 'shared\ud800😀', quote: 'shared\ud800😀' }]);
    await assert.rejects(collect({ ...manifest, count: 3 }));
    await assert.rejects(collect({ ...manifest, count: 2 }));
    await assert.rejects(collect({ ...manifest, rows: { ...manifest.rows, sha256: '0'.repeat(64) } }));
    await assert.rejects(collect(manifest, 8));
    await writeFile(strings.path, Buffer.alloc(strings.bytes));
    await assert.rejects(collect(manifest));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('verified artifacts reject odd UTF-16 lengths and changes through the final consumption fence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-mutation-'));
  try {
    const path = join(root, 'strings'); const initial = Buffer.from('AB', 'utf16le'); await writeFile(path, initial);
    const pool = await openUtf16Pool({ path, bytes: initial.length, sha256: hash(initial) }, root);
    await writeFile(path, Buffer.from('CD', 'utf16le'));
    await assert.rejects(pool.read({ offset: 0, length: 2 }), { code: 'processing_output_invalid' });
    await assert.rejects(pool.close(), { code: 'processing_output_invalid' });
    const odd = Buffer.from([65, 0, 255]); await writeFile(path, odd);
    await assert.rejects(openUtf16Pool({ path, bytes: odd.length, sha256: hash(odd) }, root), { code: 'processing_output_invalid' });
    const rows = Buffer.from('{"value":1}\n{"value":2}\n'); const rowPath = join(root, 'rows'); await writeFile(rowPath, rows);
    const manifest = { format: 'artifact-rows-v1', count: 2, rows: { path: rowPath, bytes: rows.length, sha256: hash(rows) } };
    const iterator = readArtifactRows([manifest], root, { maxRecords: 2, maxRowBytes: 100 });
    assert.equal((await iterator.next()).done, false);
    await writeFile(rowPath, Buffer.from('{"value":3}\n{"value":4}\n'));
    await iterator.next();
    await assert.rejects(iterator.next(), { code: 'processing_output_invalid' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('artifact pages detect equal-length writes even when file metadata stays unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-pages-'));
  const path = join(root, 'pool');
  const text = 'a'.repeat(4095) + '😀' + '中'.repeat(8193) + 'z';
  const bytes = Buffer.from(text, 'utf16le');
  const file = await open(path, 'wx+');
  try {
    await file.writeFile(bytes);
    // Reproduce a filesystem that delays mtime and ctime until last close.
    const stat = await file.stat({ bigint: true });
    const mock = t.mock.method(Object.getPrototypeOf(file), 'stat', async () => stat);
    try {
      const artifact = { path, bytes: bytes.length, sha256: hash(bytes) };
      const pool = await openUtf16Pool(artifact, root);
      const span = { offset: 4094 * 2, length: 5 };
      assert.equal(await pool.read(span), text.slice(4094, 4099));
      assert.equal(await pool.read({ offset: 0, length: text.length }), text);
      assert.equal(await pool.read({ offset: bytes.length, length: 0 }), '');
      await file.write(Buffer.from('Q', 'utf16le'), 0, 2, 8192);
      await assert.rejects(pool.read(span), { code: 'processing_output_invalid' });
      await assert.rejects(pool.close(), { code: 'processing_output_invalid' });

      await file.write(bytes, 0, bytes.length, 0);
      const partial = await openUtf16Pool(artifact, root);
      assert.equal(await partial.read(span), text.slice(4094, 4099));
      await file.write(Buffer.from('Y', 'utf16le'), 0, 2, bytes.length - 2);
      await assert.rejects(partial.close(), { code: 'processing_output_invalid' });
    } finally { mock.mock.restore(); }
  } finally { await file.close(); await rm(root, { recursive: true, force: true }); }
});

test('the rows reader verifies bytes before yielding from a modified second page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-row-pages-'));
  const path = join(root, 'rows');
  try {
    const border = 64 * 1024;
    const first = 'x'.repeat(border - 3);
    const rows = Buffer.from(JSON.stringify(first) + '\n1\n');
    assert.equal(rows.length, border + 2);
    await writeFile(path, rows);
    const manifest = { format: 'artifact-rows-v1', count: 2, rows: { path, bytes: rows.length, sha256: hash(rows) } };
    const values = readArtifactRows([manifest], root, { maxRecords: 2, maxRowBytes: border });
    assert.equal((await values.next()).value, first);
    const other = await open(path, 'r+');
    try { await other.write(Buffer.from('2'), 0, 1, border); } finally { await other.close(); }
    await assert.rejects(values.next(), { code: 'processing_output_invalid' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('prepared operations fail closed without native capabilities and remove owned scratch files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-capability-'));
  const script = join(root, 'old-worker.mjs');
  await writeFile(script, `process.stdout.write(JSON.stringify({kind:'ready',protocol_version:1,engine_version:'vibe-processing-1',operations:['split_utf16']})+'\\n');process.stdin.resume();`);
  const worker = new ProcessingWorker(root, process.execPath, [script]);
  try {
    let prepared = false;
    await assert.rejects(worker.runPrepared('epub_artifacts_v1', async () => { prepared = true; return Buffer.from('{}'); }, async rows => rows), { code: 'processing_capability_unavailable' });
    assert.equal(prepared, false);
    await assert.rejects(worker.runPrepared('split_utf16', async directory => { await writeFile(join(directory, 'owned'), 'temporary'); throw new Error('preparation failed'); }, async rows => rows));
    assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.processing-')), []);
  } finally { worker.close(); await rm(root, { recursive: true, force: true }); }
});

test('explicit close cancels artifact consumption and fences queued tasks without restarting a child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-close-')); const marker = join(root, 'starts'); const script = join(root, 'worker.mjs');
  await writeFile(script, `import {appendFileSync} from 'node:fs';import {createInterface} from 'node:readline';import {createHash} from 'node:crypto';appendFileSync(${JSON.stringify(marker)},'x');
const send=f=>process.stdout.write(JSON.stringify(f)+'\\n');send({kind:'ready',protocol_version:1,engine_version:'vibe-processing-1',operations:['split_utf16']});
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.operation==='cancel')return;send({protocol_version:1,engine_version:'vibe-processing-1',request_id:r.request_id,attempt:r.attempt,source_fingerprint:r.source_fingerprint,source_identity:r.source_identity,kind:'complete',sequence:0,payload:{count:0,batch_count:0,result_count:0,result_sha256:createHash('sha256').digest('hex')}});});`);
  const worker = new ProcessingWorker(root, process.execPath, [script]); let entered!: () => void; const consuming = new Promise<void>(resolve => { entered = resolve; }); let closed = false;
  try {
    const current = worker.runPrepared('split_utf16', async () => Buffer.alloc(0), async (_rows, directory, signal) => {
      const file = await open(join(directory, 'held-open'), 'wx');
      try { entered(); signal.throwIfAborted(); await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); }
      finally { await file.close(); closed = true; }
    });
    const rejected = assert.rejects(current, { code: 'processing_worker_closed' }); await consuming;
    const queued = assert.rejects(worker.run('split_utf16', Buffer.alloc(0)), { code: 'processing_worker_closed' });
    worker.close(); await rejected; await queued;
    assert.equal(closed, true); assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.processing-')), []);
    await assert.rejects(worker.run('split_utf16', Buffer.alloc(0)), { code: 'processing_worker_closed' });
    assert.equal(await readFile(marker, 'utf8'), 'x');
  } finally { worker.close(); await rm(root, { recursive: true, force: true }); }
});

test('explicit close rejects an unfinished native handshake immediately', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-artifact-handshake-')); const script = join(root, 'worker.mjs');
  await writeFile(script, 'process.stdin.resume();');
  const worker = new ProcessingWorker(root, process.execPath, [script]);
  try {
    const rejected = assert.rejects(worker.run('split_utf16', Buffer.alloc(0)), { code: 'processing_worker_closed' });
    while (!(worker as unknown as { child: unknown }).child) await new Promise(resolve => setImmediate(resolve));
    worker.close(); await rejected;
    await assert.rejects(worker.run('split_utf16', Buffer.alloc(0)), { code: 'processing_worker_closed' });
    assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.processing-')), []);
  } finally { worker.close(); await rm(root, { recursive: true, force: true }); }
});
