import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createUtf16Pool, PIPE_LIMIT, readArtifactRows } from '../../server/processing/artifacts.js';
import { ProcessingWorker } from '../../server/processing/client.js';
import { splitText } from '../../server/research/text.js';

const enabled = process.env.FERAE_RUST_TESTS === '1';
const binary = resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/debug/ferae-processing-worker');
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const split = 'split_utf16_source_v1';

test('a bounded UTF-16 pool spills once and keeps exact reference offsets across the boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-pool-spill-'));
  try {
    const prefix = ['', 'A\ud800B\udfff', '0'.repeat(63), '0'.repeat(64), '中文😀'.repeat(15_000)];
    const tail = 'Z'.repeat(PIPE_LIMIT / 2 - prefix.join('').length);
    for (const spill of [false, true]) {
      const pool = await createUtf16Pool(root, 'strings', undefined, true);
      try {
        const texts = [...prefix, tail, ...(spill ? ['😀'] : [])];
        let offset = 0;
        const refs = [];
        for (const text of texts) {
          const ref = await pool.append(text);
          assert.deepEqual(ref, { offset, length: text.length });
          refs.push(ref);
          offset += text.length * 2;
        }
        for (const [index, text] of texts.entries()) assert.deepEqual(await pool.append(text), refs[index]);
        const { artifact, data } = await pool.finishInput();
        const expected = Buffer.from(texts.join(''), 'utf16le');
        assert.equal(artifact.bytes, expected.length);
        assert.equal(artifact.sha256, hash(expected));
        if (spill) {
          assert.equal(data, undefined);
          assert.deepEqual(await readFile(artifact.path), expected);
        } else {
          assert.equal(artifact.path, '');
          assert.deepEqual(data, expected);
          assert.deepEqual(await readdir(root), []);
        }
        await assert.rejects(pool.append('closed'), { code: 'processing_output_invalid' });
      } finally { await pool.close(); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rows crossing read boundaries keep exact byte budgets and reject a missing final newline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-row-fragments-'));
  const path = join(root, 'rows.jsonl');
  try {
    const rows = ['a'.repeat(65_534), '😀'.repeat(65_536), 'x', '中'.repeat(30_000)];
    const contents = Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''));
    const maxRowBytes = Math.max(...rows.map(row => Buffer.byteLength(JSON.stringify(row))));
    async function read(bytes: Buffer, limit: number) {
      await writeFile(path, bytes);
      const manifest = { format: 'artifact-rows-v1', count: rows.length, rows: { path, bytes: bytes.length, sha256: hash(bytes) } };
      const actual = [];
      for await (const value of readArtifactRows([manifest], root, { maxRecords: rows.length, maxRowBytes: limit })) actual.push(value);
      return actual;
    }
    assert.deepEqual(await read(contents, maxRowBytes), rows);
    await assert.rejects(read(contents, maxRowBytes - 1), { code: 'processing_output_invalid' });
    await assert.rejects(read(contents.subarray(0, -1), maxRowBytes), { code: 'processing_output_invalid' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('inline result rows require opt-in and validate the complete byte budget, digest and format', async () => {
  const text = JSON.stringify({ value: '中😀' }) + '\n';
  const base = { inline_utf8: text, sha256: hash(Buffer.from(text)), bytes: Buffer.byteLength(text) };
  async function read(rows: unknown, inlineRows = true, maxRowBytes = 1024) {
    const manifest = { format: 'artifact-rows-v1', count: 1, rows, strings: null };
    const results = [];
    for await (const row of readArtifactRows([manifest], tmpdir(), { maxRecords: 1, maxRowBytes, inlineRows })) results.push(row);
    return results;
  }
  assert.deepEqual(await read(base), [{ value: '中😀' }]);
  for (const key of ['$utf16', '\\u0024utf16', '$u\\u0074f16']) {
    const row = '{"outer":[{"' + key + '":{"offset":0,"length":1}}]}\n';
    await assert.rejects(read({ inline_utf8: row, sha256: hash(Buffer.from(row)), bytes: row.length }), { code: 'processing_output_invalid' });
  }
  const prototypeRow = '{"__proto__":{"hidden":1}}\n';
  const [decoded] = await read({ inline_utf8: prototypeRow, sha256: hash(Buffer.from(prototypeRow)), bytes: prototypeRow.length });
  assert.ok(Object.hasOwn(decoded as object, '__proto__'));
  assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
  await assert.rejects(read(base, false), { code: 'processing_output_invalid' });
  await assert.rejects(read({ ...base, path: '' }), { code: 'processing_output_invalid' });
  await assert.rejects(read({ ...base, bytes: text.length }), { code: 'processing_output_invalid' });
  await assert.rejects(read({ ...base, sha256: '0'.repeat(64) }), { code: 'processing_output_invalid' });
  await assert.rejects(read(base, true, 2), { code: 'processing_output_invalid' });
  const long = JSON.stringify('z'.repeat(65_534)) + '\n';
  await assert.rejects(read({ inline_utf8: long, sha256: hash(Buffer.from(long)), bytes: long.length }, true, 100_000), { code: 'processing_output_invalid' });
});

test('an interrupt between numeric rows stops the inline decoder before the next result', async () => {
  const signal = new AbortController();
  const text = '{"index":0}\n{"index":1}\n';
  const rows = { inline_utf8: text, bytes: text.length, sha256: hash(Buffer.from(text)) };
  const manifest = { format: 'artifact-rows-v1', count: 2, rows };
  const stream = readArtifactRows([manifest], tmpdir(), { maxRecords: 2, maxRowBytes: 32, inlineRows: true }, signal.signal);
  assert.deepEqual(await stream.next(), { value: { index: 0 }, done: false });
  signal.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
});

test('a worker without pipe support keeps its file contract and the same processor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-old-file-worker-'));
  const script = join(root, 'old.mjs');
  const worker = new ProcessingWorker(root, process.execPath, [script]);
  try {
    await writeFile(script, `
      import { readFileSync, appendFileSync } from 'node:fs';
      import { createHash } from 'node:crypto';
      import { createInterface } from 'node:readline';
      appendFileSync(${JSON.stringify(join(root, 'starts'))}, 'x');
      const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
      const hash = data => createHash('sha256').update(data).digest('hex');
      send({kind:'ready', protocol_version:1, engine_version:'vibe-processing-1', operations:['split_utf16_source_v1','bind_structure_artifacts_v1']});
      createInterface({ input:process.stdin }).on('line', line => {
        const r = JSON.parse(line);
        if (!['split_utf16_source_v1','bind_structure_artifacts_v1'].includes(r.operation) || 'input_bytes' in r || 'strings_bytes' in r || 'inline_rows' in r) process.exit(2);
        const bytes = readFileSync(r.input);
        if (hash(bytes) !== r.source_fingerprint) process.exit(3);
        const payload = r.operation === 'bind_structure_artifacts_v1'
          ? {format:'artifact-rows-v1',count:0,rows:{inline_utf8:'',bytes:0,sha256:hash('')}}
          : [{start:0, end:bytes.length/2}];
        send({...r, kind:'batch', sequence:0, payload});
        send({...r, kind:'complete', sequence:1, payload:{count:1,batch_count:1,result_count:1,result_sha256:hash(JSON.stringify(payload)+'\\n')}});
      });`);
    await Promise.all([worker.capabilities(), worker.capabilities()]);
    assert.equal(await readFile(join(root, 'starts'), 'utf8'), 'x');
    // Even a correctly digested result cannot opt itself into a new transport.
    await assert.rejects(worker.runPrepared('bind_structure_artifacts_v1', async () => ({
      manifest: Buffer.from('{}'), inlineRows: true,
    }), async (results, directory, signal, inlineRows) => {
      assert.equal(inlineRows, false);
      return readArtifactRows(results, directory, { maxRecords: 1, maxRowBytes: 64, inlineRows }, signal).next();
    }), { code: 'processing_output_invalid' });
    for (const text of ['中文😀\udfff', 'a'.repeat(PIPE_LIMIT)]) {
      assert.deepEqual((await worker.run(split, { utf16: text })).flat(), [{ start: 0, end: text.length }]);
      assert.deepEqual((await readdir(root)).sort(), ['old.mjs', 'starts']);
    }
  } finally { worker.close(); await rm(root, { recursive: true, force: true }); }
});

test('pipe framing, source digests, fallback and cleanup use the actual native process', { skip: !enabled, timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-transport-'));
  const worker = new ProcessingWorker(root, binary);
  const events: { operation: string; phase: string; elapsedMs: number; bytes?: number; files?: number; inline?: boolean }[] = [];
  const diagnostics = channel('ferae.processing.transport');
  const record = (event: unknown) => { events.push(event as typeof events[number]); };
  diagnostics.subscribe(record);
  try {
    assert.ok((await worker.capabilities()).includes(split));
    await t.test('embedded command lines, empty input, exact frame size and streamed surrogate boundaries', async () => {
      const prefix = 'x'.repeat(32_767) + '😀\ud800\udfff\n{"operation":"cancel"}\r\n\0中文\ud800';
      for (const text of ['', prefix, prefix.padEnd(PIPE_LIMIT / 2, '。'), prefix.padEnd(PIPE_LIMIT / 2 + 1, 'A')]) {
        events.length = 0;
        const output = (await worker.run(split, { utf16: text })).flat();
        assert.deepEqual(output, splitText(text).map(({ start, end }) => ({ start, end })));
        const inline = text.length * 2 <= PIPE_LIMIT;
        assert.equal(events.find(event => event.phase === 'ipc')?.inline, inline);
        assert.equal(events.some(event => event.phase === 'scratch'), !inline);
        assert.equal(events.some(event => event.phase === 'cleanup'), !inline);
        assert.ok(events.some(event => event.phase === 'rust_kernel'));
        assert.ok(events.every(event => event.operation === split && event.elapsedMs >= 0));
        assert.ok(!JSON.stringify(events).includes(root));
        assert.deepEqual(await readdir(root), []);
      }
      await assert.rejects(worker.run(split, Buffer.from([1])), { code: 'input_encoding' });
      await assert.rejects(worker.run(split, Buffer.alloc(PIPE_LIMIT + 1)), { code: 'input_encoding' });
      assert.deepEqual(await worker.run(split, Buffer.alloc(0)), []);
    });
    await t.test('the rightmost eligible separator matches the TypeScript lookahead exactly', async () => {
      for (const separator of ['。', '. ', '\n', '\u0085', '\udfff']) {
        const text = [899, 900, 901, 1799, 1800, 1801].map(n => 'z'.repeat(n) + separator + 'X'.repeat(1802 - n)).join('');
        assert.deepEqual((await worker.run(split, { utf16: text })).flat(), splitText(text).map(({ start, end }) => ({ start, end })));
      }
    });
    await t.test('cancellation immediately after dispatch leaves the next binary request aligned', async () => {
      const controller = new AbortController();
      const cancel = (message: unknown) => {
        if ((message as { phase: string }).phase === 'prepare') queueMicrotask(() => controller.abort());
      };
      diagnostics.subscribe(cancel);
      try {
        await assert.rejects(worker.run(split, { utf16: '中'.repeat(PIPE_LIMIT / 2) }, controller.signal), { name: 'AbortError' });
      } finally { diagnostics.unsubscribe(cancel); }
      assert.deepEqual((await worker.run(split, { utf16: 'again' })).flat(), [{ start: 0, end: 5 }]);
      assert.deepEqual(await readdir(root), []);
    });
    await t.test('a changed or oversized inline pool never falls back to an arbitrary path', async () => {
      const bytes = Buffer.from('AB', 'utf16le');
      const run = (data: Uint8Array, path = '') => worker.runPrepared('bind_structure_artifacts_v1', async (_directory, _signal, inline) => {
        assert.ok(inline);
        const ref = { offset: 0, length: 2 };
        const strings = { path, bytes: bytes.length, sha256: hash(bytes) };
        const ranges = [{ key: ref, parent: null, group: ref, start: 0, end: 2, quote: ref }];
        const blocks = [{ id: ref, group: ref, start: 0, end: 2, text: ref }];
        return { manifest: Buffer.from(JSON.stringify({ strings, ranges, blocks })), strings: data, inlineRows: true };
      }, async (results, directory, signal) => {
        assert.deepEqual(await readdir(directory), []);
        assert.equal(typeof (results[0] as { rows: { inline_utf8: string } }).rows.inline_utf8, 'string');
        const rows = [];
        for await (const row of readArtifactRows(results, directory, { maxRecords: 1, maxRowBytes: 256, inlineRows: true }, signal)) rows.push(row);
        return rows;
      });
      await assert.rejects(run(Buffer.from('CD', 'utf16le')), { code: 'source_changed' });
      await assert.rejects(run(Buffer.alloc(1)), { code: 'input_limit' });
      await assert.rejects(run(bytes, join(root, 'other')), { code: 'input_limit' });
      await assert.rejects(run(Buffer.alloc(PIPE_LIMIT + 1)), { code: 'processing_input_invalid' });
      assert.deepEqual(await run(bytes), [{ range_index: 0, depth: 0, block_spans: [{ block_index: 0, start: 0, end: 2 }] }]);
      assert.deepEqual(await readdir(root), []);
    });
    await t.test('manifest and pool independently choose pipe or file at the exact byte limit', async () => {
      for (const manifestFile of [false, true]) for (const poolFile of [false, true]) {
        await worker.runPrepared('bind_structure_artifacts_v1', async (directory, signal, inline) => {
          const pool = await createUtf16Pool(directory, 'pool', signal, inline);
          try {
            const ref = await pool.append('A');
            await pool.append('x'.repeat(PIPE_LIMIT / 2 - 1 + Number(poolFile)));
            const { artifact: strings, data } = await pool.finishInput();
            assert.equal(Boolean(data), !poolFile);
            const ranges = [{ key: ref, parent: null, group: ref, start: 0, end: 1, quote: ref }];
            const blocks = [{ id: ref, group: ref, start: 0, end: 1, text: ref }];
            const manifest = Buffer.alloc(PIPE_LIMIT + Number(manifestFile), 32);
            manifest.write(JSON.stringify({ strings, ranges, blocks }));
            return { manifest, strings: data, inlineRows: true };
          } finally { await pool.close(); }
        }, async (results, directory, signal, inlineRows) => {
          assert.equal(inlineRows, true);
          assert.deepEqual((await readdir(directory)).sort(), [...(manifestFile ? ['input'] : []), ...(poolFile ? ['pool'] : [])]);
          const rows = [];
          for await (const row of readArtifactRows(results, directory, { maxRecords: 1, maxRowBytes: 256, inlineRows }, signal)) rows.push(row);
          assert.deepEqual(rows, [{ range_index: 0, depth: 0, block_spans: [{ block_index: 0, start: 0, end: 1 }] }]);
        });
        assert.deepEqual(await readdir(root), []);
      }
    });
    await t.test('many ordinary rows spill the bounded prefix once and preserve all indexes', async () => {
      await worker.runPrepared('bind_structure_artifacts_v1', async (directory, signal, inline) => {
        const pool = await createUtf16Pool(directory, undefined, signal, inline);
        try {
          const ref = await pool.append('A');
          const ranges = [];
          for (let i = 0; i < 1200; i++) {
            ranges.push({ key: await pool.append(String(i)), parent: null, group: ref, start: 0, end: 1, quote: ref });
          }
          const { artifact: strings, data } = await pool.finishInput();
          const blocks = [{ id: ref, group: ref, start: 0, end: 1, text: ref }];
          return { manifest: Buffer.from(JSON.stringify({ strings, ranges, blocks })), strings: data, inlineRows: true };
        } finally { await pool.close(); }
      }, async (results, directory, signal) => {
        assert.deepEqual(await readdir(directory), ['result-rows.jsonl']);
        let count = 0;
        for await (const row of readArtifactRows(results, directory, { maxRecords: 1200, maxRowBytes: 256, inlineRows: true }, signal)) {
          assert.deepEqual(row, { range_index: count++, depth: 0, block_spans: [{ block_index: 0, start: 0, end: 1 }] });
        }
        assert.equal(count, 1200);
      });
      assert.deepEqual(await readdir(root), []);
    });
    await t.test('one and multiple chunks independently enforce the declared chunk and whole digest', async () => {
      const output = join(root, 'assembled');
      const chunks: { path: string; bytes: number; sha256: string }[] = [];
      for (const [index, bytes] of [Buffer.from('abc'), Buffer.from('中文😀')].entries()) {
        const path = join(root, String(index));
        await writeFile(path, bytes);
        chunks.push({ path, bytes: bytes.length, sha256: hash(bytes) });
        const original = Buffer.concat(await Promise.all(chunks.map(chunk => readFile(chunk.path))));
        const base = { output, bytes: original.length, sha256: hash(original), chunks };
        const run = (input: unknown) => worker.run('assemble', Buffer.from(JSON.stringify(input)));
        await assert.rejects(run({ ...base, sha256: '0'.repeat(64) }), { code: 'source_integrity' });
        await assert.rejects(run({ ...base, chunks: chunks.map(chunk => ({ ...chunk, sha256: '0'.repeat(64) })) }), { code: 'chunk_integrity' });
        assert.ok(!(await readdir(root)).includes('assembled'));
        assert.deepEqual(await run(base), [{ bytes: original.length, sha256: hash(original), leading: [...original] }]);
        assert.deepEqual(await readFile(output), original);
        await rm(output);
      }
      assert.ok(events.some(event => event.operation === 'assemble' && event.phase === 'rust_sync'));
    });
  } finally {
    diagnostics.unsubscribe(record);
    worker.close();
    await rm(root, { recursive: true, force: true });
  }
});
