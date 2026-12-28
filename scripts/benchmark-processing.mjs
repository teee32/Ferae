#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { readFile, readdir, mkdir, mkdtemp, writeFile, rm, copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { cpus, platform, arch, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { benchmarkReference } from './benchmark-reference.mjs';
import { sourceDirty, sourceRevision } from './release.mjs';

// No production data or database is accessed. Process-cold samples are explicitly
// distinguished from an OS page-cache-cold benchmark, which requires a dedicated host.
const root = resolve('work/benchmarks/processing');
const { values } = parseArgs({ options: { reference: { type: 'string' } } });
const baseline = await benchmarkReference(values.reference);
const application = sourceRevision('.', null), dirty = sourceDirty('.');
const binary = resolve(process.env.FERAE_PROCESSING_WORKER || 'target/release/ferae-processing-worker');
await mkdir(root, { recursive: true });
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const binarySha = await digest(binary);
const inputs = ['scripts/benchmark-processing.mjs', 'scripts/benchmark-processing-worker.ts',
  'server/research/text.ts', 'server/research/epub-parser.ts', 'server/processing/text.ts', 'server/processing/epub.ts'];
const hashes = async () => Object.fromEntries(await Promise.all(inputs.map(async path => [path, await digest(path)])));
const sources = await hashes();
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
  const scratch = await mkdtemp(join(root, `${mode}-${cache}-${operation}-`));
  try {
    const epub = join(scratch, 'corpus.epub');
    if (operation === 'epub') await copyFile(resolve(process.env.FERAE_BENCH_EPUB), epub);
    const child = spawn(process.execPath, ['--import', './scripts/env-test.mjs', '--import', 'tsx', 'scripts/benchmark-processing-worker.ts'], {
      env: { PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH, LANG: process.env.LANG,
        FERAE_BENCH_MODE: mode, FERAE_BENCH_BASELINE: baseline?.root, FERAE_BENCH_CACHE: cache,
        FERAE_BATCH_SLOTS: '1', FERAE_PROCESSING_SLOTS: '1', FERAE_PROCESSING_POLICY: 'configured',
        FERAE_BENCH_OPERATION: operation, FERAE_BENCH_SAMPLES: String(samples), FERAE_TEXT_PROCESSOR: mode === 'rust' ? 'rust' : 'legacy',
        FERAE_EPUB_PROCESSOR: mode === 'rust' ? 'rust' : 'legacy', FERAE_BENCH_EPUB: epub,
        FERAE_PROCESSING_WORKER: binary, FERAE_PROCESSING_ROOT: scratch }, stdio: ['ignore', 'pipe', 'pipe'],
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
    let code, elapsed;
    try {
      code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
      elapsed = performance.now() - started;
    } finally { stopped = true; await sampling; }
    if (code !== 0) throw new Error(`${mode}/${operation}: ${stderr.slice(-3000)}`);
    if (platform() === 'linux' && peakRss === 0) throw new Error('Process-tree sampling unavailable; do not report zero resource use');
    return { ...JSON.parse(stdout), cache, operation, process_elapsed_ms: elapsed,
      sampled_tree_peak_rss_bytes: peakRss || null, sampled_tree_cpu_ms: tickRate === null ? null : [...observed.values()].reduce((sum, p) => sum + p.cpu_ms, 0),
      disk_read_bytes: tickRate === null ? null : [...observed.values()].reduce((sum, p) => sum + p.read_bytes, 0),
      disk_write_bytes: tickRate === null ? null : [...observed.values()].reduce((sum, p) => sum + p.write_bytes, 0) };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
const results = [];
for (const operation of ['split', 'index-preparation', ...(process.env.FERAE_BENCH_EPUB ? ['epub'] : [])]) {
  for (const mode of baseline ? ['baseline-ts', 'optimized-ts', 'rust'] : ['optimized-ts', 'rust']) {
    const warm = await run(mode, 'warm', operation, 20);
    const cold = [];
    for (let i = 0; i < 5; i++) cold.push(await run(mode, 'process-cold', operation, 1));
    const reference = results.find(r => r.operation === operation);
    for (const sample of reference ? [reference.warm, ...cold] : cold) {
      if (sample.input_sha256 !== warm.input_sha256 || sample.output_sha256 !== warm.output_sha256) {
        throw new Error(`${operation}: ${mode} input/output mismatch`);
      }
    }
    const entry = { operation, mode, warm, process_cold: cold,
      summary: { warm_median_ms: percentile(warm.times_ms, .5), warm_p95_ms: percentile(warm.times_ms, .95),
        process_cold_median_ms: percentile(cold.map(r => r.process_elapsed_ms), .5), failures: 0 } };
    results.push(entry);
    process.stdout.write(`${operation} ${mode}: ${entry.summary.warm_median_ms.toFixed(2)} ms median, ${entry.summary.warm_p95_ms.toFixed(2)} ms P95\n`);
  }
}
baseline?.verify();
if (binarySha !== await digest(binary) || JSON.stringify(await hashes()) !== JSON.stringify(sources) ||
    sourceRevision('.', null) !== application) throw new Error('Measured sources or worker changed during the run');
const report = { kind: 'synthetic-processing-microbenchmark', application_sha: application, dirty, files: sources,
  baseline_sha: baseline?.sha ?? null, worker_sha256: binarySha, processing_slots: 1, batch_slots: 1,
  machine: { platform: platform(), arch: arch(), cpus: cpus().map(cpu => cpu.model), memory_bytes: totalmem(), node: process.version },
  caveats: ['Split and index-preparation use synthetic input; optional EPUB input is separately fingerprinted. No mixed-load acceptance.', 'Process-cold samples do not clear OS caches.',
    'Linux RSS/CPU/IO include Node and descendants sampled every 20 ms. Other platforms return null.',
    'The sampler may miss short peaks and final counters.',
    'Disk counters are physical /proc IO; cached logical IO is not measured.', 'No module is enabled by this benchmark.'], results };
await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
process.stdout.write(`Report: ${join(root, 'report.json')}\n`);
