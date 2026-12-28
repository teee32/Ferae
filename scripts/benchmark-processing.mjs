#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { readFile, readdir, mkdir, writeFile, rm, copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { cpus, platform, arch, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';

// No production data or database is accessed. Process-cold samples are explicitly
// distinguished from an OS page-cache-cold benchmark, which requires a dedicated host.
const root = resolve('work/benchmarks/processing');
const baselineSha = '94661605f048356df7adb9c55a5c00b7e3f92135';
const binary = resolve(process.env.VIBE_PROCESSING_WORKER || 'target/release/vibe-processing-worker');
await mkdir(root, { recursive: true });
const baseline = join(root, 'baseline-text.ts');
await writeFile(baseline, execFileSync('git', ['show', `${baselineSha}:server/research/text.ts`]));
const binarySha = createHash('sha256').update(await readFile(binary)).digest('hex');
if (process.env.VIBE_BENCH_EPUB && execFileSync('git', ['diff', baselineSha, '--', 'server/research/epub-parser.ts'], { encoding: 'utf8' }).trim()) {
  throw new Error('EPUB baseline parser changed; supply an isolated pinned reference before comparing');
}
const tickRate = platform() === 'linux' ? Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) : null;

async function processTree(pid) {
  const result = [];
  // The optional Linux children file is absent on some hosts. Reconstruct PPid
  // relationships instead of silently reporting the parent alone or zero RSS.
  const processes = (await Promise.all((await readdir('/proc')).filter(name => /^\d+$/.test(name)).map(async name => {
    try {
      const stat = await readFile(`/proc/${name}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return { id: Number(name), parent: Number(fields[1]), fields };
    } catch { return null; }
  }))).filter(Boolean);
  const ids = new Set([pid]); let previous;
  do {
    previous = ids.size;
    for (const process of processes) if (ids.has(process.parent)) ids.add(process.id);
  } while (previous !== ids.size);
  for (const { id, fields } of processes.filter(process => ids.has(process.id))) {
    try {
      const [status, io] = await Promise.all([
        readFile(`/proc/${id}/status`, 'utf8'), readFile(`/proc/${id}/io`, 'utf8'),
      ]);
      result.push({ pid: id, rss: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0) * 1024,
        cpu_ms: (Number(fields[11]) + Number(fields[12])) * 1000 / tickRate,
        read_bytes: Number(io.match(/^read_bytes:\s+(\d+)/m)?.[1] || 0),
        write_bytes: Number(io.match(/^write_bytes:\s+(\d+)/m)?.[1] || 0) });
    } catch { /* Process exit races are expected; retain earlier samples. */ }
  }
  return result;
}
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
async function run(mode, cache, operation, samples) {
  const scratch = join(root, `${mode}-${cache}-${operation}`);
  await mkdir(scratch, { recursive: true });
  const epub = join(scratch, 'corpus.epub');
  if (operation === 'epub') await copyFile(resolve(process.env.VIBE_BENCH_EPUB), epub);
  const child = spawn(process.execPath, ['--import', './scripts/env-test.mjs', '--import', 'tsx', 'scripts/benchmark-processing-worker.ts'], {
    env: { ...process.env, VIBE_BENCH_MODE: mode, VIBE_BENCH_BASELINE: baseline, VIBE_BENCH_CACHE: cache,
      VIBE_BENCH_OPERATION: operation, VIBE_BENCH_SAMPLES: String(samples), VIBE_TEXT_PROCESSOR: mode === 'rust' ? 'rust' : 'legacy',
      VIBE_EPUB_PROCESSOR: mode === 'rust' ? 'rust' : 'legacy', VIBE_BENCH_EPUB: epub,
      VIBE_PROCESSING_WORKER: binary, VIBE_PROCESSING_ROOT: scratch }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '', peakRss = 0, stopped = false;
  const observed = new Map();
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const started = performance.now();
  const sampling = (async () => {
    while (!stopped && platform() === 'linux') {
      const snapshot = await processTree(child.pid);
      peakRss = Math.max(peakRss, snapshot.reduce((total, process) => total + process.rss, 0));
      for (const process of snapshot) observed.set(process.pid, process);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  })();
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  stopped = true; await sampling;
  await rm(scratch, { recursive: true, force: true });
  if (code !== 0) throw new Error(`${mode}/${operation}: ${stderr.slice(-3000)}`);
  if (platform() === 'linux' && peakRss === 0) throw new Error('Process-tree sampling unavailable; do not report zero resource use');
  return { ...JSON.parse(stdout), cache, operation, process_elapsed_ms: performance.now() - started,
    sampled_tree_peak_rss_bytes: peakRss || null, sampled_tree_cpu_ms: [...observed.values()].reduce((sum, p) => sum + p.cpu_ms, 0),
    disk_read_bytes: [...observed.values()].reduce((sum, p) => sum + p.read_bytes, 0),
    disk_write_bytes: [...observed.values()].reduce((sum, p) => sum + p.write_bytes, 0) };
}
const results = [];
for (const operation of ['split', 'index-preparation', ...(process.env.VIBE_BENCH_EPUB ? ['epub'] : [])]) {
  for (const mode of ['baseline-ts', 'optimized-ts', 'rust']) {
    const warm = await run(mode, 'warm', operation, 20);
    const cold = [];
    for (let i = 0; i < 5; i++) cold.push(await run(mode, 'process-cold', operation, 1));
    const reference = results.find(r => r.operation === operation);
    if (reference && reference.warm.output_sha256 !== warm.output_sha256) throw new Error(`${operation}: ${mode} differs from baseline`);
    if (cold.some(r => r.output_sha256 !== warm.output_sha256)) throw new Error('Cold/warm output mismatch');
    const entry = { operation, mode, warm, process_cold: cold,
      summary: { warm_median_ms: percentile(warm.times_ms, .5), warm_p95_ms: percentile(warm.times_ms, .95),
        process_cold_median_ms: percentile(cold.map(r => r.process_elapsed_ms), .5), failures: 0 } };
    results.push(entry);
    process.stdout.write(`${operation} ${mode}: ${entry.summary.warm_median_ms.toFixed(2)} ms median, ${entry.summary.warm_p95_ms.toFixed(2)} ms P95\n`);
  }
}
const report = { kind: 'synthetic-processing-microbenchmark', baseline_sha: baselineSha, worker_sha256: binarySha,
  machine: { platform: platform(), arch: arch(), cpus: cpus().map(cpu => cpu.model), memory_bytes: totalmem(), node: process.version },
  caveats: ['Split and index-preparation use synthetic input; optional EPUB input is separately fingerprinted. No mixed-load acceptance.', 'Process-cold samples do not clear OS caches.',
    'RSS/CPU/IO include Node and descendants, sampled every 20 ms; short peaks and final counters may be missed.',
    'Disk counters are physical /proc IO; cached logical IO is not measured.', 'No module is enabled by this benchmark.'], results };
await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
process.stdout.write(`Report: ${join(root, 'report.json')}\n`);
