import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { summarizeLocalLoad } from '../../scripts/summarize-local-load.mjs';

function base(profile) {
  return { passed:true, revision:'a'.repeat(40), build_id:'b'.repeat(64), node:'v24', postgres:'17',
    driver:{ 'benchmark-local-load.mjs':'c'.repeat(64) }, budget:{ batchSlots:2 },
    parallelism:2, affinity:'0-1', profile:{ cpus:'0,1', scale:'1', smoke:true, ...profile },
    summary:{ failures:0 } };
}

function reader(profile = {}) {
  const report = base(profile);
  const ticks = report.profile.smoke ? 4 : profile.tail || profile.sustain ? 56 : 32;
  const requests = [], attempts = [], corpus = [];
  for (let i = 0; i < ticks; ++i) {
    const planned = i < 32 ? i * 250 : 8000 + (i - 32) * 1000;
    for (const kind of [i ? 'repeat' : 'first', 'fresh','blocks','locate','progress','save','notes','resume']) {
      requests.push({ kind, planned, t:planned, ms:10 });
    }
  }
  const large = report.profile.smoke ? 6 : 48;
  function add(group, files, bytes, kinds) {
    corpus.push({ group, files, bytes, digest:'d'.repeat(64) });
    for (let i = 0; i < files; ++i) {
      requests.push({ kind:'upload_' + group, planned:0, t:group === 'csv' ? 0 : 9000, ms:300 });
      for (const kind of kinds) attempts.push({ group, kind, start_ms:10000, end_ms:10100 });
    }
  }
  add('large', large, 500000, ['parse','structure','lexical']);
  add('small', large / 2, 3000, ['parse','structure','lexical']);
  Object.assign(attempts[0], { start_ms:1, end_ms:profile.tail || profile.sustain ? 32000 : 8000 });
  if (profile.csv) {
    const csv_bytes = 8 * 1024 ** 2 + 1;
    add('csv', 1, csv_bytes, ['parse','lexical']);
    requests.push({ kind:'assemble_csv', planned:200, t:200, ms:100 });
    Object.assign(attempts.at(-2), { start_ms:495, end_ms:515 });
    Object.assign(attempts.at(-1), { start_ms:745, end_ms:765 });
    const csv_plan = { file:'legacy', text:'legacy', structure:'legacy', epub:'legacy', pdf_text:'legacy' };
    Object.assign(report, { csv_bytes, csv_plan, csv_route:'stream', worker_sha256:'1'.repeat(64) });
  }
  Object.assign(report.summary, { requests:requests.length, jobs:attempts.length, overlap:ticks * 8,
    clock_uncertainty_ms:2 });
  return { ...report, requests:requests.reverse(), corpus, attempts, failures:[] };
}

function chart(cache) {
  const report = base({ chart:cache });
  report.sources = ['1'.repeat(64), '2'.repeat(64)];
  report.charts = ['cold','repeat','repeat','changed','changed_repeat'].map((mode, i) => ({
    mode, sha256:(i < 3 ? '3' : '4').repeat(64), bytes:i < 3 ? 50 : 60,
    tool_calls:cache === '8' && mode.endsWith('repeat') ? 0 : 1,
    elapsed_ms:20 + i, server_ms:15, execution_ms:8, publication_ms:i,
  }));
  Object.assign(report.summary, { samples:5, unique_versions:5 });
  return report;
}

const groups = (...reports) => summarizeLocalLoad(reports.map(report => ({ report }))).groups;
const pooled = report => groups(report)[0].pooled;

test('scheduled starts retain a slow save and show a later tick starting early', () => {
  const report = reader({ smoke:false });
  report.requests.find(r => r.kind === 'save' && r.planned === 750).t = 1200;
  report.requests.find(r => r.kind === 'notes' && r.planned === 1000).t = 999;
  const result = pooled(report);
  const first = result.planned_first_second;
  assert.equal(first.all.request_ms.n, 32);
  assert.equal(first.save.request_ms.n, 4);
  assert.equal(first.save.request_ms.p95, 10);
  assert.equal(first.save.start_lag_ms.p95, 450);
  assert.equal(first.save.planned_to_completion_ms.p95, 460);
  assert.equal(first.save.planned_first_started_later, 1);
  assert.equal(first.save.planned_first_completed_later, 1);
  assert.equal(result.started_first_second.save.request_ms.n, 3);
  assert.equal(result.started_first_second.notes.planned_later_started_first, 1);
  assert.equal(result.planned_later.all.request_ms.n, 224);
  assert.equal(result.all.all.request_ms.p99, 10);
  assert.equal(result.all.save.request_ms.p99, null);
});

test('search repeats split by completion of the same query, independent of trace order', () => {
  const report = reader();
  report.requests.find(r => r.kind === 'first').ms = 500;
  const { search, all, planned_later } = pooled(report);
  assert.equal(search.first_and_initial_fresh_concurrent_runs, 1);
  assert.equal(search.repeat_before_first_completed.request_ms.n, 1);
  assert.equal(search.repeat_after_first_completed.request_ms.n, 2);
  assert.equal(all.fresh.request_ms.n, 4);
  assert.equal(all.first.request_ms.n, 1);
  assert.equal(planned_later.all.request_ms.p95, null);
  assert.equal(planned_later.all.coverage.imports.certain_share, null);
});

test('clock uncertainty and short attempts keep possible and certain overlap separate', () => {
  const report = reader();
  Object.assign(report.attempts[0], { start_ms:11, end_ms:22 });
  Object.assign(report.attempts[1], { start_ms:255, end_ms:256 });
  Object.assign(report.attempts[2], { start_ms:498, end_ms:502 });
  report.summary.overlap = 8;
  const stats = pooled(report).all.blocks.coverage.imports;
  assert.deepEqual(stats, { n:4, certain:1, uncertain:2, none:1, certain_share:.25,
    certain_p95_ms:10, none_p95_ms:10 });
  report.summary.overlap = 16;
  assert.throws(() => pooled(report), /Durable overlap/);
});

test('CSV upload, receipt, parse and lexical windows remain independent of unrelated imports', () => {
  const report = reader({ csv:'auto', size:'2' });
  const result = pooled(report);
  const windows = result.all.progress.coverage;
  assert.equal(windows.imports.certain, 4);
  assert.equal(windows.csv_upload.certain, 2);
  assert.equal(windows.csv_complete_to_receipt.certain, 1);
  assert.equal(windows.csv_parse.certain, 1);
  assert.equal(windows.csv_lexical.certain, 1);
  assert.equal(result.csv.upload_ms.p50, 300);
  assert.equal(result.csv.complete_to_receipt_ms.p50, 100);
  report.requests.find(r => r.kind === 'assemble_csv').ms += 1;
  assert.throws(() => pooled(report), /CSV window/);
});

test('solver sampling counts distinct requests separately from sample timestamps', () => {
  const report = reader({ tools:true });
  report.resources = { points:[1,2,3,40].map(elapsed_ms => ({ elapsed_ms, solver_test:{ seen:2 } })) };
  report.solver_resources = { trees:['solver_test'], overlap:{ peak_programs:1, with_import:4, with_reading_and_import:3 } };
  report.sample_offset_ms = 1;
  const result = groups(report)[0];
  assert.equal(result.reports[0].solver.first_second_triple, 3);
  assert.equal(result.pooled.all.all.sampled_solver_and_import_ms.n, 8);
  report.sample_offset_ms += 50;
  assert.throws(() => groups(report), /with_reading_and_import/);
});

test('extended reading retains initial ticks and requires real overlap with each kind of work', () => {
  const options = { smoke:false, sustain:true };
  const report = reader(options);
  const { planned_first_eight_seconds:initial, planned_tail:late } = groups(report)[0].pooled;
  assert.equal(initial.all.request_ms.n, 256);
  assert.equal(late.all.request_ms.n, 192);
  assert.equal(late.all.coverage.structure.certain, 8);
  assert.equal(late.all.coverage.lexical.certain, 8);
  for (const job of report.attempts.filter(a => a.kind === 'structure')) job.end_ms = job.start_ms + 1;
  assert.throws(() => groups(report), /Missing structure overlap/);
  for (const bad of [{ smoke:true },{ tools:true },{ chart:'0' },{ csv:'configured' },{ tail:true },{ scale:'2' }]) {
    assert.throws(() => groups(reader({ ...options, ...bad })), /Extended reading/);
  }
});

test('CSV continuation keeps the original planned 8 s population and isolates lexical overlap', () => {
  const profile = { csv:'auto', size:'2', smoke:false };
  const report = reader({ ...profile, tail:true });
  report.requests.find(row => row.kind === 'blocks' && row.planned === 7750).t = 8010;
  Object.assign(report.attempts.at(-1), { start_ms:17000, end_ms:19002 });
  const [original, extended] = groups(reader(profile), report);
  assert.equal(original.pooled.all.all.request_ms.n, 256);
  assert.equal(original.pooled.planned_tail, undefined);
  const { all, planned_first_eight_seconds:head, planned_tail:tail } = extended.pooled;
  assert.equal(all.all.request_ms.n, 448);
  assert.equal(all.first.request_ms.n, 1);
  assert.equal(all.repeat.request_ms.n, 55);
  assert.equal(head.all.request_ms.n, 256);
  assert.equal(head.blocks.start_lag_ms.max, 260);
  assert.equal(head.all.coverage.csv_lexical.certain, 0);
  assert.equal(tail.all.request_ms.n, 192);
  assert.equal(tail.blocks.start_lag_ms.max, 0);
  assert.equal(tail.all.coverage.csv_lexical.certain, 16);
  assert.equal(tail.all.coverage.csv_lexical.uncertain, 8);
  assert.equal(tail.fresh.coverage.csv_lexical.certain, 2);
  assert.equal(tail.repeat.request_ms.n, 24);
  assert.equal(tail.first.request_ms.n, 0);
});

test('CSV continuation rejects invalid profiles and any shifted or missing ticks', () => {
  const valid = { csv:'configured', size:'2', smoke:false, tail:true };
  const report = reader(valid);
  for (const profile of [{ csv:undefined }, { tools:true }, { smoke:true }, { scale:'2' }, { tail:'true' }]) {
    assert.throws(() => groups({ ...report, profile:{ ...report.profile, ...profile } }));
  }
  report.requests.find(row => row.kind === 'save' && row.planned === 31000).planned = 31250;
  assert.throws(() => groups(report), /tick/);
  const short = reader({ ...valid, tail:false });
  short.profile.tail = true;
  assert.throws(() => groups(short), /tick/);
});

test('chart cache settings preserve source-specific hashes and four distinct populations', () => {
  const uncached = chart('0'), cached = chart('8');
  const [a,b] = groups(uncached, cached);
  assert.deepEqual(a.outputs, b.outputs);
  assert.equal(a.pooled.hits, 0);
  assert.equal(b.pooled.renders, 2);
  assert.equal(b.pooled.hits, 3);
  assert.equal(b.pooled.eligible, 3);
  assert.equal(b.pooled.by_mode.cold.elapsed_ms.n, 1);
  assert.equal(b.pooled.by_mode.changed.execution_ms.n, 1);
  assert.equal(b.pooled.by_mode.changed_repeat.publication_ms.p95, 4);
  assert.equal(b.pooled.by_mode.repeat.elapsed_ms.n, 2);
  cached.charts.at(-1).tool_calls = 1;
  assert.throws(() => groups(cached));
  cached.charts.at(-1).tool_calls = 0;
  for (const row of cached.charts.slice(-2)) row.sha256 = '5'.repeat(64);
  assert.throws(() => groups(uncached, cached), /same source/);
});

test('profiles, resource budgets, driver versions and revisions stay separate, pooled quantiles use original rows', () => {
  const first = reader(), second = reader(), other = reader(), revision = reader(), driver = reader();
  second.requests.find(r => r.kind === 'blocks').ms = 60;
  other.budget.batchSlots = 1;
  revision.revision = '0'.repeat(40);
  driver.driver['benchmark-local-load.mjs'] = '0'.repeat(64);
  const result = groups(first, second, other, revision, driver, reader({ smoke:false }));
  assert.equal(result.length, 5);
  assert.equal(result[0].n_runs, 2);
  assert.equal(result[0].pooled.all.blocks.request_ms.n, 8);
  assert.equal(result[0].pooled.all.blocks.request_ms.p95, 60);
  assert.deepEqual(result[0].reports.map(r => r.metrics.all.blocks.request_ms.p95), [10,60]);
  assert.throws(() => groups(first, structuredClone(first)), /Duplicate trace/);
});

test('keep database and observer CPU controls separate from unrecorded and changed masks', () => {
  const fixed = { ...reader(), observer_cpu_mask:'4', postgres_cpu_mask:'0-2,4' };
  const changed = { ...fixed, postgres_cpu_mask:'0-3' };
  const moved = { ...fixed, observer_cpu_mask:'0' };
  assert.equal(groups(reader(), fixed, changed, moved).length, 4);
  assert.throws(() => groups({ ...fixed, postgres_cpu_mask:undefined }));
  assert.throws(() => groups({ ...fixed, observer_cpu_mask:'2-3,unknown' }));
});

test('failed runs, missing ticks and invalid timings fail closed', () => {
  assert.throws(() => groups({ ...reader(), passed:false }), /incomplete/);
  const report = reader();
  report.requests[0].ms = -1;
  assert.throws(() => groups(report), /timing/);
  report.requests[0].ms = 1;
  report.requests.find(row => row.kind === 'first').planned = 500;
  assert.throws(() => groups(report), /tick/);
});

test('CLI hashes exact input bytes and creates a new file only after validating all inputs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-summary-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const output = join(dir, 'summary.json');
  const files = [reader(),chart('8')].map((report, i) => {
    const path = join(dir, i + '.json');
    writeFileSync(path, JSON.stringify(report) + '\n');
    return path;
  });
  const script = fileURLToPath(new URL('../../scripts/summarize-local-load.mjs', import.meta.url));
  const run = (...inputs) => spawnSync(process.execPath, [script, '--output', output, ...inputs], { encoding:'utf8' });
  assert.notEqual(run(...files, files[0]).status, 0);
  const result = run(...files);
  assert.equal(result.status, 0, result.stderr);
  const contents = readFileSync(output, 'utf8');
  const parsed = JSON.parse(contents);
  assert.equal(parsed.groups.length, 2);
  assert.equal(parsed.groups[0].reports[0].sha256, createHash('sha256').update(readFileSync(files[0])).digest('hex'));
  assert.notEqual(run(...files).status, 0);
  assert.equal(readFileSync(output, 'utf8'), contents);
});

// A 2 ms overlap fits entirely between two queue observations. All other
// attempts abut at exact boundaries and must not inflate concurrency.
function timedImport() {
  const r = reader();
  r.attempts.forEach((row,i) => Object.assign(row, {
    start_ms:i === 1 ? 39 : 1 + i * 40, end_ms:41 + i * 40, wait_ms:i + 1,
  }));
  r.queue = [
    { t:2, ms:6, queued:22, active:1, blocked:2 },
    { t:152, ms:8, queued:20, active:1, blocked:0 },
    { t:1490, ms:10, queued:0, active:0, blocked:0 },
  ];
  Object.assign(r.summary, { elapsed_ms:3000, imports_observed_ms:1500, durable_window_ms:1080,
    files_per_s:6, peak_queued:22, lock_wait_samples:1, peak_running:2 });
  return r;
}

test('rates, peaks and stage waits use separate observer and durable clocks', () => {
  const result = pooled(timedImport()).measurements;
  const { imports, stages, queue, uploads_ms } = result;
  assert.equal(imports.files.p50,9);
  assert.equal(imports.files_per_s.p50,6);
  assert.equal(imports.bytes_per_s.p50,503000 * 1000 / 1500);
  assert.equal(imports.elapsed_ms.p50,3000);
  assert.equal(imports.durable_window_ms.p50,1080);
  assert.equal(imports.peak_running.p50,2);
  assert.equal(imports.ms_at_peak.p50,2);
  assert.equal(imports.mean_running.p50,1082 / 1080);
  assert.equal(queue.active.max,1);
  assert.equal(queue.queued.n,3);
  assert.equal(queue.peak_queued.p95,22);
  assert.equal(queue.lock_wait_samples.p95,1);
  assert.equal(queue.blocked.max,2);
  assert.equal(queue.observer_sql_ms.p95,10);
  assert.equal(stages.small_parse.wait_ms.n,3);
  assert.equal(stages.small_parse.wait_ms.p95,25);
  assert.equal(stages.large_structure.attempt_ms.p95,42);
  assert.equal(uploads_ms.large.n,6);
  assert.equal(uploads_ms.small.n,3);
  assert.equal(pooled(reader()).measurements.stages.small_parse.wait_ms.n,0);
});

test('scheduler transitions reset by run, including a lowered limit under active leases', () => {
  const a = timedImport(), b = timedImport();
  b.attempts[0].wait_ms = 10;
  function schedule(limits) {
    return { admission:limits.map((limit,i) => ({ now:10 * i, foreground:i === 0,
      waiting:limit ? 0 : 1, limit, active:1, ceiling:2, heapRatio:.1, freeMb:384, loopUtilization:.4 })) };
  }
  a.application = schedule([1,2,0,2]);
  b.application = schedule([1,1]);
  const group = groups(a,b)[0];
  const { scheduling } = group.pooled.measurements;
  assert.equal(scheduling.limit.n,6);
  assert.equal(scheduling.changes.n,2);
  assert.equal(scheduling.changes.max,3);
  assert.equal(scheduling.changes.p50,0);
  assert.equal(scheduling.first_raise_ms.n,1);
  assert.equal(scheduling.first_raise_ms.p50,10);
  assert.equal(scheduling.above_limit_samples.max,1);
  assert.equal(scheduling.backlog_samples.max,1);
  assert.deepEqual(group.reports[0].admission_changes.map(row => [row.from,row.to]),[[1,2],[2,0],[0,2]]);
  assert.deepEqual(group.reports[1].admission_changes,[]);
  assert.equal(group.reports[0].metrics.measurements.scheduling.raised.max,2);
  assert.equal(group.reports[1].metrics.measurements.scheduling.lowered.max,0);
  assert.equal(pooled(reader()).measurements.scheduling,undefined);
});

test('tree counters keep nested Rust separate and preserve missing vs measured zero', () => {
  const a = timedImport(), b = timedImport();
  b.attempts[1].wait_ms = 1;
  a.resources = {
    window_ms:3020, interval_ms:50, samples:50,
    application:{ observed:2, cpu_ms:120, peak_rss:500, write_bytes:700 },
    database:{ observed:5, cpu_ms:160, read_bytes:null, cancelled_write_bytes:-4096 },
    rust:{ observed:1, cpu_ms:20, peak_rss:150, write_bytes:200 },
  };
  b.resources = {
    window_ms:3030, interval_ms:50, samples:50,
    application:{ observed:1, cpu_ms:100, peak_rss:400, write_bytes:600 },
    database:{ observed:4, cpu_ms:140, read_bytes:0 },
    rust:{ observed:0, cpu_ms:0, peak_rss:0, write_bytes:0 },
  };
  a.wal_bytes = 200;
  b.wal_bytes = null;
  a.application = { cpu_ms:100, utilization:.37, interval_ms:3012 };
  const g = groups(a,b)[0];
  const m = g.pooled.measurements;
  assert.equal(m.application.cpu_ms.n,1);
  assert.equal(m.application.cpu_ms.max,100);
  assert.equal(m.wal_bytes.n,1);
  assert.equal(m.wal_bytes.p50,200);
  const { application, database, rust } = m.resources.trees;
  assert.equal(application.cpu_ms.max,120);
  assert.equal(application.write_bytes.max,700);
  assert.equal(database.cpu_ms.max,160);
  assert.equal(database.read_bytes.n,1);
  assert.equal(database.read_bytes.p50,0);
  assert.equal(database.cancelled_write_bytes.p50,-4096);
  assert.equal(rust.cpu_ms.n,1);
  assert.equal(rust.cpu_ms.p50,20);
  assert.equal(g.reports[1].metrics.measurements.resources.trees.rust.peak_rss.p95,null);
});

test('pool raw GC events but retain per-run event-loop histogram percentiles', () => {
  const a = timedImport(), b = timedImport();
  b.attempts[1].wait_ms = 1;
  a.application = {
    gc:Array.from({length:100}, (_,i) => ({ ms:i+1 })),
    event_loop_ms:{ count:120, p50:11, p95:20, p99:25, max:50 },
  };
  b.application = { gc:[{ms:1000}], event_loop_ms:{ count:99, p50:12, p95:21, p99:55, max:60 } };
  const group = groups(a,b)[0];
  const { gc, event_loop_ms:loop } = group.pooled.measurements.application;
  assert.equal(gc.event_ms.n,101);
  assert.equal(gc.event_ms.p95,96);
  assert.equal(gc.event_ms.p99,100);
  assert.equal(gc.total_ms.n,2);
  assert.equal(gc.total_ms.max,5050);
  assert.equal(loop.count.n,2);
  assert.equal(loop.run_p95.max,21);
  assert.equal(loop.run_p99.n,1);
  assert.equal(loop.run_p99.p50,25);
  assert.equal(loop.run_p99.p99,null);
  assert.equal(group.reports[1].metrics.measurements.application.gc.event_ms.p99,null);
  b.application = { gc:[], event_loop_ms:{ count:0,p99:0,max:0 } };
  const empty = pooled(b).measurements.application;
  assert.equal(empty.gc.count.p50,0);
  assert.equal(empty.gc.event_ms.n,0);
  assert.equal(empty.event_loop_ms.run_max.n,0);
});

test('HTTP cancellation and revocation include distinct cleanup observations', () => {
  const r = reader({ tools:true });
  r.resources = { points:[{ elapsed_ms:4,solver_test:{seen:2} }],
    executor:{ observed:1,cpu_ms:33 }, solver_test:{ observed:2,cpu_ms:100 } };
  r.solver_resources = { trees:['executor','solver_test'], overlap:{ peak_programs:1,with_import:1,with_reading_and_import:1 } };
  r.sample_offset_ms = 0;
  for (const [kind,t,ms] of [['stop',220,100],['cancel',200,15],['revoke',800,10],['revoke_stop',850,700]]) {
    r.requests.push({ kind,t,ms,planned:t });
  }
  r.summary.requests = r.requests.length;
  const m = pooled(r).measurements;
  assert.equal(m.tools.request_ms.cancel.p50,15);
  assert.equal(m.tools.request_ms.stop.p50,100);
  assert.equal(m.tools.cancel_to_stopped_ms.p50,120);
  assert.equal(m.tools.revoke_to_stopped_ms.p50,750);
  assert.equal(m.tools.request_ms.offline_submit.p95,null);
  assert.equal(m.tools.peak_programs.max,1);
  assert.equal(m.resources.trees.solver_test.cpu_ms.p50,100);
  assert.equal(m.resources.trees.executor.cpu_ms.p50,33);
  r.requests.find(row => row.kind === 'stop').t = 195;
  assert.throws(() => groups(r),/predates/);
});

test('chart throughput is scoped to the observer window without import or queue signals', () => {
  const r = chart('8');
  r.resources = { window_ms:2000 };
  const m = pooled(r).measurements;
  assert.equal(m.chart_publications_per_window_s.p50,2.5);
  assert.equal(m.imports,undefined);
  assert.equal(m.queue,undefined);
  assert.equal(m.tools,undefined);
});

test('inconsistent peaks, rate and scheduler metadata are rejected', () => {
  for (const [field,value] of Object.entries({ files_per_s:9, peak_running:1, peak_queued:24,
    lock_wait_samples:0, durable_window_ms:1200 })) {
    const report = timedImport();
    report.summary[field] = value;
    assert.throws(() => groups(report));
  }
  const report = timedImport();
  report.application = { admission:[{ limit:3, ceiling:2, now:100, foreground:false, active:1, waiting:0 }] };
  assert.throws(() => groups(report),/ceiling/);
});
