#!/usr/bin/env node
// Explicit, disposable Linux comparison. Cache state is application-cold, OS-warm.
// Native engine wall time is reported separately; no engine speedup is attributed
// to the wrapper language. Run while other build/test workloads are stopped.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { getDefaultHighWaterMark, setDefaultHighWaterMark } from 'node:stream';
import { tmpdir, cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createLargePdf, verifyLargePdf } from './test-large-pdf.mjs';
import { createPdfServer, runPdfProcess } from '../deploy/pdf/service.mjs';
import { pdfFixture } from '../tests/support/fixtures.mjs';

const self = fileURLToPath(import.meta.url);
const argument = (name, fallback) => { const index = process.argv.indexOf(name); return index < 0 ? fallback : process.argv[index + 1]; };
if (process.argv.includes('--legacy-child')) {
  const bufferBytes = Number(argument('--buffer-bytes', getDefaultHighWaterMark(false)));
  if (![65536, 262144].includes(bufferBytes)) throw new Error('Unsupported comparison buffer');
  setDefaultHighWaterMark(false, bufferBytes);
  const execute = async (binary, args, options) => {
    const started = performance.now();
    try { return await runPdfProcess(binary, args, options); }
    finally { console.error(JSON.stringify({ event: 'pdf_engine_complete', elapsed_ms: performance.now() - started })); }
  };
  const server = await createPdfServer({ token: process.env.PDF_SERVICE_TOKEN, dataDir: process.env.PDF_DATA_DIR, execute });
  server.listen(Number(process.env.PORT), '127.0.0.1');
  process.once('SIGTERM', () => { void server.stop().then(() => process.exit(0)); });
} else {
  if (process.platform !== 'linux') throw new Error('This process-tree sampler requires Linux; native platform acceptance is separate.');
  const file = resolve(argument('--file', 'work/pdf-verification/large.pdf'));
  const report = resolve(argument('--report', 'work/pdf-verification/comparison.json'));
  const bytes = Number(argument('--bytes', 2 * 1024 ** 3));
  const repeats = Number(argument('--repeats', 3));
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 20) throw new Error('Invalid repeat count');
  const binary = resolve(argument('--binary', 'target/release/ferae-pdf-service'));
  if (!existsSync(binary)) throw new Error('Build the release Rust PDF service first.');
  let sample;
  if (existsSync(file)) { sample = JSON.parse(await readFile(file + '.json', 'utf8')); if ((await stat(file)).size !== sample.bytes) throw new Error('Existing sample size changed'); }
  else { sample = await createLargePdf(file, bytes, 20261228); await writeFile(file + '.json', JSON.stringify(sample, null, 2) + '\n', { flag: 'wx' }); }
  let reference;
  const results = [];
  for (let repeat = 0; repeat < repeats; repeat++) {
    // Alternate order to avoid consistently favoring one processor's page cache.
    const modes = ['typescript', 'typescript-batched', 'rust'];
    const order = [...modes.slice(repeat % modes.length), ...modes.slice(0, repeat % modes.length)];
    for (const mode of order) {
      const directory = await mkdtemp(join(tmpdir(), 'ferae-pdf-benchmark-'));
      const portServer = createServer(); await new Promise(r => portServer.listen(0, '127.0.0.1', r));
      const port = portServer.address().port; await new Promise(r => portServer.close(r));
      const token = 'synthetic-pdf-benchmark-token-0123456789';
      // A process that existed before spawn cannot be a descendant of this
      // new service. Avoid reopening every unrelated /proc/<pid>/stat every
      // 20 ms: on a busy host the sampler itself can starve the HTTP client.
      const listPids = async () => (await readdir('/proc')).filter(name => /^\d+$/.test(name));
      const unrelated = new Set(await listPids());
      const child = spawn(mode === 'rust' ? binary : process.execPath, mode === 'rust' ? [] : [self, '--legacy-child', '--buffer-bytes', mode === 'typescript-batched' ? '262144' : '65536'], {
        env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', PDF_DATA_DIR: directory, PDF_SERVICE_TOKEN: token, PDF_SERVICE_TOKEN_FILE: '', PDF_SANDBOX_MODE: 'container', PDFINFO_BIN: '/usr/bin/pdfinfo', PDFTOTEXT_BIN: '/usr/bin/pdftotext', PDFTOPPM_BIN: '/usr/bin/pdftoppm', PDF_TOOL_ROOT: '/usr' },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let logs = ''; child.stderr.on('data', chunk => { logs += chunk; });
      const done = new Promise(r => child.once('exit', r));
      let peak = 0; let sampling = false; const observations = new Map();
      async function sampleProcesses() {
        if (sampling) return; sampling = true;
        try {
          // /proc/.../children requires an optional kernel feature; build the
          // process tree from PPid instead, so missing children never look free.
          const live = new Set(await listPids());
          // Retire exited IDs so a recycled PID will be inspected afresh.
          for (const name of unrelated) if (!live.has(name)) unrelated.delete(name);
          const entries = [...live].filter(name => !unrelated.has(name) || Number(name) === child.pid);
          const processes = (await Promise.all(entries.map(async name => {
            try { const value = await readFile(`/proc/${name}/stat`, 'utf8'); const columns = value.slice(value.lastIndexOf(')') + 2).split(' '); return { pid: Number(name), parent: Number(columns[1]), columns }; } catch { return null; }
          }))).filter(Boolean);
          const descendants = new Set([child.pid]); let previous;
          do { previous = descendants.size; for (const process of processes) if (descendants.has(process.parent)) descendants.add(process.pid); } while (previous !== descendants.size);
          let rss = 0;
          for (const { pid, columns } of processes) {
            if (!descendants.has(pid)) continue;
            try {
              const [status, io] = await Promise.all([readFile(`/proc/${pid}/status`, 'utf8'), readFile(`/proc/${pid}/io`, 'utf8').catch(() => '')]);
              rss += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024;
              observations.set(pid, { cpu_ticks: Number(columns[11]) + Number(columns[12]), read_bytes: Number(io.match(/^read_bytes: (\d+)/m)?.[1] ?? 0), write_bytes: Number(io.match(/^write_bytes: (\d+)/m)?.[1] ?? 0) });
            } catch { /* process exited between samples */ }
          }
          peak = Math.max(peak, rss);
        } finally { sampling = false; }
      }
      const sampler = setInterval(() => { void sampleProcesses(); }, 20);
      const url = `http://127.0.0.1:${port}`;
      try {
        let healthy = false;
        for (let attempt = 0; attempt < 200; attempt++) {
          if (child.exitCode !== null) throw new Error(`Service exited: ${logs}`);
          if (await fetch(url + '/health').then(r => r.ok, () => false)) { healthy = true; break; }
          await delay(20);
        }
        if (!healthy) throw new Error('Service startup timed out');
        logs = '';
        const clientStart = process.cpuUsage();
        const verified = await verifyLargePdf({ filename: file, url, token, summary: sample });
        const clientCpu = process.cpuUsage(clientStart);
        const { bytes, sha256, page_count, engine_version, pages } = verified;
        const observed = { bytes, sha256, page_count, engine_version, pages };
        reference ??= observed;
        assert.deepEqual(observed, reference, 'All arms must serve the same bytes, metadata, page text and images');
        await sampleProcesses();
        const engines = logs.split('\n').flatMap(line => { try { const item = JSON.parse(line); return item.event === 'pdf_engine_complete' ? [item] : []; } catch { return []; } });
        const io = [...observations.values()].reduce((sum, item) => ({ cpu_ticks: sum.cpu_ticks + item.cpu_ticks, read_bytes: sum.read_bytes + item.read_bytes, write_bytes: sum.write_bytes + item.write_bytes }), { cpu_ticks: 0, read_bytes: 0, write_bytes: 0 });
        const nativeWall = engines.reduce((sum, item) => sum + item.elapsed_ms, 0);
        const result = { mode, repeat: repeat + 1, ...verified, source_id: undefined,
          client_and_sampler_cpu_ms: Math.round((clientCpu.user + clientCpu.system) / 1000), peak_process_tree_rss_bytes: peak, observed_processes: observations.size, sampled_resources: io, native_child_wall_ms: nativeWall, wrapper_transfer_and_queue_ms: verified.elapsed_ms - nativeWall, native_invocations: engines.length, warm_metadata_ms: [], cold_metadata_ms: [] };
        // Small-operation samples: warmed metadata never launches Poppler;
        // unique fixture sources force a cold metadata extraction each time.
        for (let index = 0; index < 20; index++) {
          const start = performance.now(); const response = await fetch(`${url}/sources/${verified.source_id}`, { headers: { authorization: `Bearer ${token}` } });
          if (!response.ok) throw new Error('Warm metadata request failed'); await response.arrayBuffer(); result.warm_metadata_ms.push(performance.now() - start);
        }
        for (let index = 0; index < 5; index++) {
          const fixture = Buffer.concat([pdfFixture(), Buffer.from(`\n% cold fixture ${index}\n`)]);
          const response = await fetch(url + '/sources', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/pdf', 'x-content-sha256': createHash('sha256').update(fixture).digest('hex') }, body: fixture });
          if (!response.ok) throw new Error('Cold source upload failed'); const source = await response.json();
          const start = performance.now(); const metadata = await fetch(`${url}/sources/${source.source_id}`, { headers: { authorization: `Bearer ${token}` } });
          if (!metadata.ok) throw new Error('Cold metadata request failed'); await metadata.arrayBuffer(); result.cold_metadata_ms.push(performance.now() - start);
        }
        results.push(result); console.log(JSON.stringify(result));
      } catch (error) {
        const failure = { mode, repeat: repeat + 1, failed: true, error_type: error.name, message: error.message };
        results.push(failure); console.error(JSON.stringify(failure));
      } finally {
        clearInterval(sampler); child.kill('SIGTERM');
        await Promise.race([done, delay(5000).then(() => { if (child.exitCode === null) child.kill('SIGKILL'); })]);
        await done; await rm(directory, { recursive: true, force: true });
      }
    }
  }
  const stats = values => {
    const sorted = [...values].sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    return { median, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], minimum: sorted[0], maximum: sorted.at(-1) };
  };
  const summaries = ['typescript', 'typescript-batched', 'rust'].map(mode => {
    const all = results.filter(item => item.mode === mode); const passed = all.filter(item => !item.failed);
    return { mode, samples: all.length, failure_rate: (all.length - passed.length) / all.length, total_ms: stats(passed.map(item => item.elapsed_ms)), peak_process_tree_rss_bytes: stats(passed.map(item => item.peak_process_tree_rss_bytes)), native_child_wall_ms: stats(passed.map(item => item.native_child_wall_ms)), wrapper_transfer_and_queue_ms: stats(passed.map(item => item.wrapper_transfer_and_queue_ms)), warm_metadata_ms: stats(passed.flatMap(item => item.warm_metadata_ms)), cold_metadata_ms: stats(passed.flatMap(item => item.cold_metadata_ms)) };
  });
  const fingerprint = async path => createHash('sha256').update(await readFile(path)).digest('hex');
  const affinity = (await readFile('/proc/self/status', 'utf8')).match(/^Cpus_allowed_list:\s+(.+)$/m)?.[1];
  const output = { sample: { ...sample, path: undefined }, processors: { rust_binary_sha256: await fingerprint(binary), typescript_source_sha256: await fingerprint(resolve('deploy/pdf/service.mjs')), optimized_typescript_source_sha256: await fingerprint(resolve('deploy/pdf/service.mjs')), optimized_typescript_change: 'Same source and native invocation, only node:stream.setDefaultHighWaterMark(false, 262144); baseline 65536, Rust file BufWriter 262144.', benchmark_source_sha256: await fingerprint(self) }, machine: { cpus: cpus().length, affinity, native_address_space_limit_bytes: 1610612736, cpu: cpus()[0]?.model, memory_bytes: totalmem(), platform: process.platform, arch: process.arch, node: process.version }, notes: ['Application-cold; OS page cache is not dropped.', 'Three rotating-order arms isolate stream-buffer batching from language differences; PDF algorithms and native queue policy are unchanged.', 'Process-tree RSS and CPU/I/O are sampled at 20 ms; short-lived children may be missed. CPU values are kernel ticks. Client and sampler CPU time excludes the service. PIDs predating service startup are skipped.', 'Run only on an otherwise idle fixed-resource host before using results for default enablement.', 'This comparison does not include mixed reading/search load or native Windows/macOS acceptance.'], summaries, results };
  await mkdir(resolve(report, '..'), { recursive: true }); await writeFile(report, JSON.stringify(output, null, 2) + '\n');
  if (results.some(item => item.failed)) process.exitCode = 1;
}
