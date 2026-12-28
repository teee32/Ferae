// Local diagnostic only. Run with node --import tsx. A second, immutable
// checkout can be selected with --source to run *this same probe* on both.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  source: { type: 'string', default: '.' }, blocks: { type: 'string', default: '100' },
  samples: { type: 'string', default: '20' }, operation: { type: 'string', default: 'all' },
  diagnostics: { type: 'boolean', default: false },
} });
const source = resolve(values.source);
const blockCount = Number(values.blocks);
const samples = Number(values.samples);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 1000);
assert.ok(Number.isInteger(blockCount) && blockCount > 0 && blockCount <= 5000);
const binary = resolve(process.env.FERAE_PROCESSING_WORKER ?? join(source, 'target/release/ferae-processing-worker'));
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: source, encoding: 'utf8' }).trim();
const load = (path: string) => import(pathToFileURL(join(source, 'server', path + '.ts')).href);
const { splitSource }: typeof import('../server/processing/text.js') = await load('processing/text');
const { bindSourceStructure }: typeof import('../server/processing/structure.js') = await load('processing/structure');
const { processingWorker, closeProcessingWorker }: typeof import('../server/processing/client.js') = await load('processing/client');
const { assembleUpload }: typeof import('../server/processing/files.js') = await load('processing/files');
const { markdownStructure, bindStructure }: typeof import('../server/research/structure.js') = await load('research/structure');
const { decodeSource, parseSource }: typeof import('../server/research/sources.js') = await load('research/sources');
const { blockId, tokenize, splitText }: typeof import('../server/research/text.js') = await load('research/text');

// File 0, in the exact byte layout used by benchmark-import-scale.ts.
const original = Buffer.from(Array.from({ length: blockCount }, (_, index) => {
  const prefix = `File 0000 block ${String(index).padStart(4, '0')} 中文😀 `;
  return (prefix + 'research blade cooling heat transfer evidence '.repeat(30)).slice(0, 1098) + '\n\n';
}).join(''));
const hash = sha(original);
if (blockCount === 100) assert.equal(hash, 'dc56417bae9f6d1b7e55fcc32b4cec782dbc688289a4083a19d10bd93a956e51');
const text = decodeSource(original);
const revision = '00000000-0000-4000-8000-000000000001';
const filename = 'scale-0000.md';
const blocks = parseSource(text, filename, 'markdown').map((block, ordinal) => ({
  ...block, id: blockId(revision, ordinal, block.text), document_id: revision, revision_id: revision,
  ordinal, content_hash: sha(block.text),
}));
const ranges = markdownStructure(text, filename);
assert.equal(blocks.length, blockCount);
const identity = (result: unknown) => sha(JSON.stringify(result));
const expectedSplit = identity(splitText(text));
const expectedStructure = identity(bindStructure(revision, ranges, blocks));
const benchmark = {
  kind: 'isolated-processing-transport', node: process.version, slots: 1, git_sha: git('rev-parse', 'HEAD'),
  dirty: Boolean(git('status', '--porcelain')), worker_sha256: sha(await readFile(binary)),
  probe_sha256: sha(await readFile(new URL(import.meta.url))), input_bytes: original.length,
  input_sha256: hash, blocks: blockCount, samples, diagnostics: values.diagnostics,
  affinity: process.platform === 'linux' ? readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(.*)$/m)?.[1] : null,
  notes: [
    'One untimed warmup per operation. Wall time and Node CPU exclude assertions and output hashing.',
    'Linux /proc deltas span the whole warm loop including verification. Rust CPU uses ticks. RSS is sampled between calls.',
    'Assembly writes and syncs a real destination. The source chunk is created before measurements.',
    'Nested diagnostics overlap. GC and event loop samples cover the loop, not isolated kernels. No database or HTTP.',
  ],
};
const ticks = process.platform === 'linux' ? Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })) : 0;
function counters(pid: number) {
  const read = (name: string) => readFileSync(`/proc/${pid}/${name}`, 'utf8');
  const stat = read('stat');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const io = Object.fromEntries(read('io').trim().split('\n').map(line => line.split(': ')));
  return {
    cpuMs: (Number(fields[11]) + Number(fields[12])) * 1000 / ticks,
    readBytes: Number(io.read_bytes), writeBytes: Number(io.write_bytes),
    readCalls: Number(io.syscr), writeCalls: Number(io.syscw),
    logicalReadBytes: Number(io.rchar), logicalWriteBytes: Number(io.wchar),
  };
}
function difference(before: ReturnType<typeof counters>, after: ReturnType<typeof counters>) {
  return Object.fromEntries(Object.keys(before).map(key => [key, after[key as keyof typeof after] - before[key as keyof typeof before]]));
}
function distribution(data: number[]) {
  const sorted = [...data].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  return { n: sorted.length, p50: percentile(.5), p95: percentile(.95), ...(sorted.length >= 100 ? { p99: percentile(.99) } : {}) };
}

const root = await mkdtemp(join(tmpdir(), 'ferae-profile-transport-'));
const sourceChunk = join(root, 'source');
const output = join(root, 'assembled');
const assembly = { bytes: original.length, sha256: hash, output, chunks: [{ bytes: original.length, sha256: hash, path: sourceChunk }] };
Object.assign(process.env, {
  FERAE_PROCESSING_ROOT: root, FERAE_PROCESSING_WORKER: binary, FERAE_PROCESSING_SLOTS: '1',
  FERAE_TEXT_PROCESSOR: 'rust', FERAE_STRUCTURE_PROCESSOR: 'rust',
});
const operations: Record<string, () => unknown> = {
  decode: () => decodeSource(original), encode: () => Buffer.from(text, 'utf16le'),
  ast: () => markdownStructure(text, filename), tokenize: () => blocks.map(block => tokenize(block.text)),
  'split-ts': () => splitText(text), 'split-rust': () => splitSource(text),
  'structure-ts': () => bindStructure(revision, ranges, blocks),
  'structure-rust': () => bindSourceStructure(revision, ranges, blocks),
  'assembly-rust': () => assembleUpload(assembly),
};
const report: Record<string, unknown> = {};
const transport = channel('ferae.processing.transport');
const events: unknown[] = [];
const record = (event: unknown) => events.push(event);
const gcMs: number[] = [];
const gc = new PerformanceObserver(list => { for (const entry of list.getEntries()) gcMs.push(entry.duration); });
const loop = monitorEventLoopDelay({ resolution: 2 });
try {
  await writeFile(sourceChunk, original, { flag: 'wx', mode: 0o600 });
  if (values.diagnostics) {
    transport.subscribe(record);
    gc.observe({ entryTypes: ['gc'] });
    loop.enable();
  }
  for (const [name, action] of Object.entries(operations)) {
    if (values.operation !== 'all' && values.operation !== name) continue;
    const native = name.endsWith('-rust');
    const timed = async () => {
      const first = process.cpuUsage();
      const start = performance.now();
      const result = await action();
      const wallMs = performance.now() - start;
      const cpu = process.cpuUsage(first);
      if (name === 'assembly-rust') {
        assert.deepEqual(await readFile(output), original);
        await rm(output);
        assert.deepEqual(result, { bytes: original.length, sha256: hash, leading: original.subarray(0, 512) });
      }
      const digest = Buffer.isBuffer(result) ? sha(result) : identity(result);
      if (name.startsWith('split-')) assert.equal(digest, expectedSplit);
      if (name.startsWith('structure-')) assert.equal(digest, expectedStructure);
      return { wallMs, nodeCpuMs: (cpu.system + cpu.user) / 1000, digest };
    };
    const warmup = await timed();
    await nextTurn();
    events.length = 0; gcMs.length = 0; loop.reset();
    // The script observes the PID solely to include native counters. No worker
    // methods, file functions, protocol frames or processing plans are patched.
    const pid = () => (processingWorker() as unknown as { workers: { child: { pid: number } }[] }).workers[0]!.child.pid;
    const child = native ? pid() : undefined;
    const beginNode = ticks ? counters(process.pid) : null;
    const beginRust = child && ticks ? counters(child) : null;
    const wall: number[] = []; const cpu: number[] = [];
    let maxRss = 0;
    for (let i = 0; i < samples; i++) {
      const outcome = await timed();
      assert.equal(outcome.digest, warmup.digest);
      wall.push(outcome.wallMs); cpu.push(outcome.nodeCpuMs);
      if (child) assert.equal(pid(), child, 'long-lived worker must be reused');
      const childRss = child && ticks ? Number(readFileSync(`/proc/${child}/status`, 'utf8').match(/^VmRSS:\s+(\d+)/m)?.[1]) * 1024 : 0;
      maxRss = Math.max(maxRss, process.memoryUsage.rss() + childRss);
      await nextTurn();
    }
    const node = beginNode && difference(beginNode, counters(process.pid));
    const rust = beginRust && child && difference(beginRust, counters(child));
    assert.deepEqual(await readdir(root), ['source']);
    report[name] = {
      output_sha256: warmup.digest, warmup_ms: warmup.wallMs, elapsed_ms: distribution(wall), node_cpu_ms: distribution(cpu),
      between_calls_peak_rss_bytes: maxRss, node, rust, wall, cpu,
      ...(values.diagnostics ? { events: [...events], gc_ms: [...gcMs],
        event_loop_ms: loop.count ? { n: loop.count, p95: loop.percentile(95) / 1e6, max: loop.max / 1e6 } : null } : {}),
    };
  }
  assert.ok(Object.keys(report).length, 'Unknown --operation');
  console.log(JSON.stringify({ ...benchmark, report }, null, 2));
} finally {
  if (values.diagnostics) { transport.unsubscribe(record); gc.disconnect(); loop.disable(); }
  closeProcessingWorker();
  await rm(root, { recursive: true, force: true });
}
