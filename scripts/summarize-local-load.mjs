// node scripts/summarize-local-load.mjs [--output new.json] run-a.json run-b.json ...
// Offline only. Keep the original benchmark-local-load raw traces alongside this output.
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { assemblySizes } from './benchmark-processing-assembly.corpus.mjs';

const kinds = ['first', 'repeat', 'fresh', 'blocks', 'locate', 'progress', 'save', 'notes', 'resume'];
const modes = ['cold', 'repeat', 'changed', 'changed_repeat'];
const sha = input => createHash('sha256').update(input).digest('hex');
const digest = value => assert.match(value, /^[a-f0-9]{64}$/);
const nonnegative = value => assert.ok(Number.isFinite(value) && value >= 0, 'Invalid timing or count');
const entries = (keys, make) => Object.fromEntries(keys.map(key => [key, make(key)]));
const canonical = object => JSON.stringify(object, (_, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? entries(Object.keys(value).sort(), key => value[key]) : value);

function stats(values, signed = false) {
  if (signed) values.forEach(value => assert.ok(Number.isFinite(value)));
  else values.forEach(nonnegative);
  values.sort((a,b) => a - b);
  const n = values.length;
  const p = fraction => values[Math.ceil(fraction * n) - 1] ?? null;
  return { n, p50: p(.5), p95: p(.95), p99: n >= 100 ? p(.99) : null, max: values.at(-1) ?? null };
}

function controls(r) {
  const { revision, profile, build_id, node, postgres, driver, affinity, parallelism, budget,
    worker_sha256, corpus, csv_plan, csv_route, sources } = r;
  assert.ok(r.passed === true && r.summary.failures === 0 && !r.failures?.length, 'Failed or incomplete report');
  assert.match(revision, /^[a-f0-9]{40}$/);
  if (!profile.source) digest(build_id);
  else assert.equal(profile.smoke, true);
  assert.ok(node && postgres && affinity && parallelism && budget?.batchSlots && profile.cpus);
  digest(driver['benchmark-local-load.mjs']);
  Object.values(driver).forEach(digest);
  assert.ok([profile.csv, profile.chart, profile.tools].filter(Boolean).length <= 1);
  if (profile.sustain !== undefined) assert.equal(typeof profile.sustain, 'boolean');
  if (profile.sustain) assert.ok(!profile.csv && !profile.tools && !profile.chart && !profile.tail &&
    !profile.smoke && profile.scale === '1', 'Extended reading requires a plain full run');
  if (profile.tail !== undefined) assert.equal(typeof profile.tail, 'boolean');
  if (profile.tail) {
    assert.ok(profile.csv && !profile.tools && !profile.smoke && profile.scale === '1',
      'Continuation requires a full CSV run with scale 1');
  }
  if (profile.chart) {
    assert.ok(['0','8'].includes(profile.chart));
    assert.equal(sources.length, 2);
    sources.forEach(digest);
    assert.notEqual(...sources);
  } else {
    const large = profile.smoke ? 6 : 48 * Number(profile.scale);
    const expected = { large, small:large / 2, ...(profile.csv && { csv:1 }) };
    assert.deepEqual(Object.fromEntries(corpus.map(c => [c.group,c.files])), expected);
    assert.equal(corpus.length, Object.keys(expected).length);
    for (const c of corpus) {
      assert.ok(Number.isSafeInteger(c.bytes) && c.bytes > 0);
      digest(c.digest);
    }
    if (profile.csv) {
      digest(worker_sha256);
      assert.equal(r.csv_bytes, assemblySizes[profile.size]);
      assert.equal(r.csv_bytes, corpus.find(c => c.group === 'csv').bytes);
      assert.ok(['auto','configured','rust'].includes(profile.csv));
      assert.ok(['legacy','rust'].includes(csv_plan.file));
      if (profile.csv !== 'auto') assert.equal(csv_plan.file, profile.csv === 'rust' ? 'rust' : 'legacy');
      for (const name of ['text','structure','epub','pdf_text']) assert.equal(csv_plan[name], 'legacy');
    }
  }
  // The control identity also separates builds, driver changes, hardware budgets and fixture digests.
  if (r.postgres_cpu_mask !== undefined || r.observer_cpu_mask !== undefined) {
    for (const mask of [r.postgres_cpu_mask, r.observer_cpu_mask]) assert.match(mask, /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/);
  }
  return { revision, profile, build_id, node, postgres, driver, affinity, parallelism, budget,
    observer_cpu_mask:r.observer_cpu_mask, postgres_cpu_mask:r.postgres_cpu_mask, worker_sha256, corpus, csv_plan, csv_route, sources };
}

function chartRun(r) {
  const { charts, summary } = r;
  const sequence = ['cold', ...Array(r.profile.smoke ? 2 : 24).fill('repeat'), 'changed', 'changed_repeat'];
  assert.deepEqual(charts.map(row => row.mode), sequence);
  assert.equal(summary.samples, charts.length);
  assert.equal(summary.unique_versions, charts.length);
  const outputs = [charts[0], charts.at(-2)].map(({ sha256, bytes }) => ({ sha256, bytes }));
  assert.notEqual(outputs[0].sha256, outputs[1].sha256);
  for (const row of charts) {
    digest(row.sha256);
    assert.ok(Number.isSafeInteger(row.bytes) && row.bytes > 0);
    const original = outputs[Number(row.mode.startsWith('changed'))];
    assert.deepEqual({ sha256:row.sha256, bytes:row.bytes }, original);
    assert.equal(row.tool_calls, r.profile.chart !== '0' && row.mode.endsWith('repeat') ? 0 : 1);
  }
  return { charts, outputs };
}

function charts(rows) {
  const hits = rows.filter(row => !row.tool_calls).length;
  const eligible = rows.filter(row => row.mode.endsWith('repeat')).length;
  return { versions:rows.length, renders:rows.length - hits, hits, eligible, repeat_hit_rate:hits / eligible,
    by_mode:entries(modes, mode => {
      const subset = rows.filter(row => row.mode === mode);
      return { hits:subset.filter(row => !row.tool_calls).length,
        ...entries(['elapsed_ms','server_ms','execution_ms','publication_ms'],
          metric => stats(subset.map(row => row[metric]))) };
    }) };
}

// PG timestamps are relative to an epoch sampled 0..uncertainty ms before client t=0.
// Require the same durable attempt to intersect a request for every possible clock offset.
// Computing each possible/certain predicate separately also handles very short attempts.
function overlaps(attempts, t, end, uncertainty) {
  let possible = false;
  for (const a of attempts) {
    if (a.start_ms < end && a.end_ms > t + uncertainty) return 'certain';
    if (a.start_ms - uncertainty < end && a.end_ms > t) possible = true;
  }
  return possible ? 'uncertain' : 'none';
}

function solverSamples(r, reads, uncertainty) {
  const trees = r.solver_resources.trees.filter(k => k.startsWith('solver_'));
  const active = [];
  let peak = 0;
  for (const point of r.resources.points) {
    const t = point.elapsed_ms + r.sample_offset_ms;
    const live = trees.filter(name => point[name].seen >= 2).length;
    peak = Math.max(peak, live);
    if (live && overlaps(r.attempts, t, t, uncertainty) === 'certain') active.push(t);
  }
  const triple = active.filter(t => reads.some(row => row.t <= t && t < row.end));
  const verified = { peak_programs:peak, with_import:active.length, with_reading_and_import:triple.length };
  assert.deepEqual(verified, r.solver_resources.overlap);
  for (const row of reads) row.triple = triple.some(t => row.t <= t && t < row.end);
  return { ...verified, samples:r.resources.points.length, first_second_triple:triple.filter(t => t < 1000).length };
}

function readingRun(r) {
  const { requests, summary, attempts, profile } = r;
  const uncertainty = summary.clock_uncertainty_ms;
  nonnegative(uncertainty);
  assert.equal(summary.requests, requests.length);
  assert.equal(summary.jobs, attempts.length);
  const expected = [];
  for (const { group, files } of r.corpus) {
    const kinds = group === 'csv' ? ['parse','lexical'] : ['parse','lexical','structure'];
    for (const kind of kinds) expected.push(...Array(files).fill(group + '/' + kind));
    assert.equal(requests.filter(row => row.kind === 'upload_' + group).length, files);
  }
  assert.deepEqual(attempts.map(a => a.group + '/' + a.kind).sort(), expected.sort());
  for (const a of attempts) {
    nonnegative(a.start_ms);
    assert.ok(Number.isFinite(a.end_ms) && a.end_ms >= a.start_ms);
  }
  for (const row of requests) [row.t,row.planned,row.ms].forEach(nonnegative);
  const reads = requests.filter(row => kinds.includes(row.kind))
    .map(row => ({ ...row, end:row.t + row.ms, lag:Math.max(0, row.t - row.planned) }));
  const ticks = Array.from({ length:profile.smoke ? 4 : 32 }, (_, i) => i * 250);
  if (profile.tail || profile.sustain) ticks.push(...Array.from({ length:24 }, (_, i) => 8000 + i * 1000));
  for (const kind of kinds) {
    const expected = kind === 'first' ? [0] : kind === 'repeat' ? ticks.slice(1) : ticks;
    assert.deepEqual(reads.filter(row => row.kind === kind).map(row => row.planned).sort((a,b) => a-b),
      expected, 'Missing or duplicate reading tick for ' + kind);
  }
  const first = reads.find(row => row.kind === 'first');
  const fresh = reads.find(row => row.kind === 'fresh' && row.planned === 0);
  const concurrent = first.t < fresh.end && fresh.t < first.end;
  const spans = { imports:attempts };
  if (profile.sustain) {
    for (const kind of ['parse', 'structure', 'lexical']) spans[kind] = attempts.filter(a => a.kind === kind);
  }
  let csv;
  if (profile.csv) {
    const upload = requests.find(row => row.kind === 'upload_csv');
    const receipt = requests.filter(row => row.kind === 'assemble_csv');
    assert.equal(receipt.length, 1);
    const complete = receipt[0];
    assert.ok(complete.t >= upload.t && complete.t + complete.ms <= upload.t + upload.ms, 'Invalid CSV window');
    csv = { upload_ms:upload.ms, complete_to_receipt_ms:complete.ms };
    spans.csv_parse = attempts.filter(a => a.group === 'csv' && a.kind === 'parse');
    spans.csv_lexical = attempts.filter(a => a.group === 'csv' && a.kind === 'lexical');
    spans.csv_upload = [{ start_ms:upload.t, end_ms:upload.t + upload.ms }];
    spans.csv_complete_to_receipt = [{ start_ms:complete.t, end_ms:complete.t + complete.ms }];
  }
  for (const row of reads) {
    row.afterFirst = row.t >= first.end;
    row.coverage = entries(Object.keys(spans), key => overlaps(spans[key], row.t, row.end,
      ['csv_upload','csv_complete_to_receipt'].includes(key) ? 0 : uncertainty));
  }
  if (profile.sustain) {
    for (const kind of ['parse', 'structure', 'lexical']) {
      assert.ok(reads.some(row => row.coverage[kind] === 'certain'), 'Missing ' + kind + ' overlap');
    }
  }
  const overlap = reads.filter(row => row.coverage.imports === 'certain').length;
  assert.ok(overlap > 0);
  assert.equal(overlap, summary.overlap, 'Durable overlap count does not match the driver');
  const solver = profile.tools ? solverSamples(r, reads, uncertainty) : undefined;
  return { reads, uncertainty, concurrent, csv, solver, tail:profile.tail || profile.sustain };
}

function latency(rows) {
  return { request_ms:stats(rows.map(row => row.ms)), start_lag_ms:stats(rows.map(row => row.lag)),
    planned_to_completion_ms:stats(rows.map(row => Math.max(0, row.end - row.planned))) };
}

function coverage(rows, key) {
  const certain = rows.filter(row => row.coverage[key] === 'certain');
  const none = rows.filter(row => row.coverage[key] === 'none');
  return { n:rows.length, certain:certain.length, uncertain:rows.length - certain.length - none.length,
    none:none.length, certain_share:rows.length ? certain.length / rows.length : null,
    certain_p95_ms:stats(certain.map(row => row.ms)).p95, none_p95_ms:stats(none.map(row => row.ms)).p95 };
}

function reading(runs) {
  const rows = runs.flatMap(run => run.reads);
  const spans = Object.keys(rows[0].coverage);
  const repeats = rows.filter(row => row.kind === 'repeat');
  function summarize(subset) {
    const triple = subset.filter(row => row.triple);
    return { ...latency(subset),
      planned_first_started_later:subset.filter(row => row.planned < 1000 && row.t >= 1000).length,
      planned_first_completed_later:subset.filter(row => row.planned < 1000 && row.end >= 1000).length,
      planned_later_started_first:subset.filter(row => row.planned >= 1000 && row.t < 1000).length,
      coverage:entries(spans, key => coverage(subset, key)),
      sampled_solver_and_import_ms:runs[0].solver ? stats(triple.map(row => row.ms)) : undefined };
  }
  function phase(subset) {
    return entries(['all', ...kinds], key => summarize(key === 'all' ? subset : subset.filter(row => row.kind === key)));
  }
  return {
    clock_uncertainty_ms:stats(runs.map(run => run.uncertainty)),
    all:phase(rows),
    planned_first_second:phase(rows.filter(row => row.planned < 1000)),
    started_first_second:phase(rows.filter(row => row.t < 1000)),
    planned_later:phase(rows.filter(row => row.planned >= 1000)),
    ...(runs[0].tail && {
      planned_first_eight_seconds:phase(rows.filter(row => row.planned < 8000)),
      planned_tail:phase(rows.filter(row => row.planned >= 8000)),
    }),
    search:{
      first_and_initial_fresh_concurrent_runs:runs.filter(run => run.concurrent).length,
      initial_fresh:latency(rows.filter(row => row.kind === 'fresh' && row.planned === 0)),
      repeat_before_first_completed:latency(repeats.filter(row => !row.afterFirst)),
      repeat_after_first_completed:latency(repeats.filter(row => row.afterFirst)),
    },
    csv:runs[0].csv && entries(Object.keys(runs[0].csv), field => stats(runs.map(run => run.csv[field]))),
  };
}

// Extract each trace independently. Scalars contribute one observation per
// run. Arrays retain raw events, never averages or rounded percentiles.
function runtimeSamples(r) {
  const app = r.application;
  const res = r.resources;
  const gc = app?.gc?.map(row => row.ms);
  gc?.forEach(nonnegative);
  const loop = app?.event_loop_ms;
  const trees = {};
  for (const name of ['application','database','rust', ...(r.solver_resources?.trees ?? [])]) {
    const tree = res?.[name];
    if (!tree) continue;
    // A missing short-lived process is not evidence of a zero resource cost.
    if (tree.observed != null) nonnegative(tree.observed);
    const observed = tree.observed > 0;
    const fields = ['cpu_ms','peak_rss','read_bytes','write_bytes','cancelled_write_bytes','rchar','wchar','syscr','syscw'];
    trees[name] = { observed:tree.observed, ...entries(fields, field => observed ? tree[field] : undefined) };
  }
  return {
    wal_bytes:r.wal_bytes,
    ...(res && { resources:{ window_ms:res.window_ms, interval_ms:res.interval_ms, samples:res.samples, trees } }),
    ...(app && { application:{
      interval_ms:app.interval_ms, cpu_ms:app.cpu_ms, utilization:app.utilization,
      event_loop_ms:{
        count:loop?.count, run_p50:loop?.count ? loop.p50 : undefined, run_p95:loop?.count ? loop.p95 : undefined,
        run_p99:loop?.count >= 100 ? loop.p99 : undefined, run_max:loop?.count ? loop.max : undefined,
      },
      gc:{ count:gc?.length, total_ms:gc?.reduce((sum,ms) => sum + ms,0), event_ms:gc },
    } }),
  };
}

function schedulingSamples(r) {
  const rows = r.application?.admission;
  if (!rows?.length) return;
  const transitions = [];
  for (const [i,row] of rows.entries()) {
    nonnegative(row.now);
    for (const field of ['limit','active','waiting']) nonnegative(row[field]);
    assert.equal(typeof row.foreground,'boolean');
    assert.ok(row.limit <= r.budget.batchSlots && row.ceiling === r.budget.batchSlots, 'Invalid admission ceiling');
    if (!i) continue;
    assert.ok(row.now >= rows[i-1].now, 'Admission samples out of order');
    const previous = rows[i-1].limit;
    if (row.limit !== previous) transitions.push({ application_ms:row.now, from:previous, to:row.limit,
      active:row.active, foreground:row.foreground, waiting:row.waiting });
  }
  // Count transitions within a run only. A lowered limit need not interrupt
  // work already running. These observations are not uniform time slices.
  const raised = transitions.filter(event => event.to > event.from);
  return { transitions, samples:{
    samples:rows.length, first_limit:rows[0].limit, last_limit:rows.at(-1).limit,
    ...(rows.length > 1 && { changes:transitions.length, raised:raised.length, lowered:transitions.length - raised.length }),
    first_raise_ms:raised[0]?.application_ms, above_limit_samples:rows.filter(row => row.active > row.limit).length,
    foreground_samples:rows.filter(row => row.foreground).length,
    backlog_samples:rows.filter(row => row.waiting > 0).length,
    ...entries(['limit','active','waiting','heapRatio','freeMb','loopUtilization','healthyMs'],
      field => rows.map(row => row[field])),
  } };
}

function importSamples(r) {
  const { summary, attempts, requests, queue } = r;
  const files = r.corpus.reduce((sum,file) => sum + file.files,0);
  const bytes = r.corpus.reduce((sum,file) => sum + file.bytes,0);
  const elapsed = summary.imports_observed_ms;
  if (elapsed != null) {
    assert.ok(elapsed > 0);
    if (summary.files_per_s != null) {
      assert.equal(summary.files_per_s,files * 1000 / elapsed,'Inconsistent import throughput');
    }
  }
  // Count finishes before starts at equal times, matching half-open intervals.
  // This captures short-lived overlaps between SQL observer samples.
  const timeline = attempts.flatMap(row => [[row.start_ms,1],[row.end_ms,-1]])
    .sort(([a,x],[b,y]) => a - b || x - y);
  let active = 0, peak = 0, peakMs = 0, previous = timeline[0][0];
  for (const [time,step] of timeline) {
    if (active === peak) peakMs += time - previous;
    previous = time;
    active += step;
    if (active > peak) { peak = active; peakMs = 0; }
  }
  const window = timeline.at(-1)[0] - timeline[0][0];
  if (summary.peak_running != null) {
    assert.equal(peak,summary.peak_running,'Inconsistent durable import peak');
    assert.ok(peak <= r.budget.batchSlots);
  }
  if (summary.durable_window_ms != null) assert.equal(window,summary.durable_window_ms);
  const runningMs = attempts.reduce((sum,row) => sum + (row.end_ms - row.start_ms),0);
  const groups = Object.groupBy(attempts, row => row.group + '_' + row.kind);
  const stages = entries(Object.keys(groups).sort(), key => ({
    wait_ms:groups[key].map(row => row.wait_ms),
    attempt_ms:groups[key].map(row => row.end_ms - row.start_ms),
  }));
  let queueSamples;
  if (queue?.length) {
    const queued = queue.map(row => row.queued);
    queued.forEach(nonnegative);
    queue.forEach(row => nonnegative(row.blocked));
    const lockSamples = queue.filter(row => row.blocked > 0).length;
    const sampledPeak = queued.reduce((peak,n) => Math.max(n,peak),0);
    if (summary.peak_queued != null) assert.equal(sampledPeak,summary.peak_queued);
    if (summary.lock_wait_samples != null) assert.equal(lockSamples,summary.lock_wait_samples);
    queueSamples = {
      samples:queue.length, peak_queued:sampledPeak, lock_wait_samples:lockSamples, queued,
      active:queue.map(row => row.active), blocked:queue.map(row => row.blocked),
      observer_sql_ms:queue.map(row => row.ms),
    };
  }
  return {
    imports:{
      files, bytes, jobs:attempts.length, peak_running:peak, durable_window_ms:window,
      ms_at_peak:peakMs, mean_running:window ? runningMs / window : undefined,
      elapsed_ms:summary.elapsed_ms, imports_observed_ms:elapsed,
      files_per_s:elapsed ? files * 1000 / elapsed : undefined,
      bytes_per_s:elapsed ? bytes * 1000 / elapsed : undefined,
    },
    ...(queueSamples && { queue:queueSamples }), stages,
    uploads_ms:entries(r.corpus.map(row => row.group),group =>
      requests.filter(row => row.kind === 'upload_' + group).map(row => row.ms)),
  };
}

function toolSamples(r, solver) {
  const stages = ['submit_numerical','submit_interruptible','submit_followup','cancel','stop','restart',
    'offline_submit','revoke','revoke_stop'];
  const actions = r.requests.filter(row => stages.includes(row.kind));
  const times = Object.fromEntries(actions.map(row => [row.kind,row]));
  assert.equal(Object.keys(times).length,actions.length,'Duplicate tool measurement');
  function untilStopped(start, stop) {
    if (!start || !stop) return;
    assert.ok(stop.t >= start.t + start.ms - 1e-6, 'Cleanup observation predates the request');
    return stop.t + stop.ms - start.t;
  }
  return {
    ...solver, request_ms:entries(stages, stage => times[stage]?.ms),
    replayed:r.tools?.replayed, published:r.tools?.published, offline_reservations:r.tools?.offline_reservations,
    rejected_without_publication:r.tools?.rejected?.filter(row => row.unpublished).length,
    cancel_to_stopped_ms:untilStopped(times.cancel,times.stop),
    revoke_to_stopped_ms:untilStopped(times.revoke,times.revoke_stop),
  };
}

function measurements(r, solver) {
  const scheduler = schedulingSamples(r);
  const samples = {
    ...runtimeSamples(r),
    ...(scheduler && { scheduling:scheduler.samples }),
    ...(r.profile.tools && { tools:toolSamples(r,solver) }),
    ...(!r.profile.chart && importSamples(r)),
  };
  if (r.profile.chart && r.resources?.window_ms > 0) {
    samples.chart_publications_per_window_s = r.charts.length * 1000 / r.resources.window_ms;
  }
  return { samples, admission_changes:scheduler?.transitions };
}

function combineSamples(rows, field) {
  const present = rows.filter(row => row != null);
  if (present.length && typeof present[0] === 'object' && !Array.isArray(present[0])) {
    const keys = [...new Set(present.flatMap(row => Object.keys(row)))];
    return entries(keys, key => combineSamples(present.map(row => row[key]),key));
  }
  const measured = present.flat().filter(value => value != null);
  // Linux permits negative cancelled_write_bytes when changes to pages
  // dirtied by another process are discarded. Keep that counter signed.
  return stats(measured,field === 'cancelled_write_bytes');
}

const definitions = {
  quantiles:'Nearest rank, P99 only for n >= 100. Pooled quantiles use raw requests. Run order follows the inputs.',
  reading:'Reading endpoints only. Scheduled ticks are 250 ms apart through 7750 ms. The first second is [0,1000) ms. Saves are serialized.',
  tail:'CSV and sustained reading continuations each add 24 ticks at 1 s intervals starting at 8 s. Both phases use planned time. planned_later includes all ticks after the first second.',
  latency:'request_ms measures client dispatch to completion. Lag and scheduled-to-completion are relative to planned dispatch, clamped at zero.',
  search:'first is the first same-term request per run. fresh terms vary by tick. Search cache hits and misses are unobserved.',
  coverage:'Share of requests intersecting a durable import attempt. Certain requires intersection for every clock offset, uncertain for some only.',
  tools:'Sampled solver and import coverage counts each in-flight request once. Short programs can fall between samples.',
  csv:'Upload includes complete-to-receipt HTTP and polling. Neither window isolates assembly. CSV parsing and lexical attempts are separate.',
  chart:'Standalone chart runs. Hits count skipped renders on new requests. Execution includes checks. Publication ends before final commit.',
  measurements:'Scalars contribute one sample per observed run. Event distributions pool raw observations. Missing values contribute no sample.',
  imports:'Rates use the time until the queue monitor sees completion. The durable window covers first start through last finish. Full elapsed time includes concurrent readers and tools.',
  stages:'Successful durable attempts by file group and stage. Wait runs from job creation to attempt start. Peak and mean concurrency use actual attempt intervals.',
  queue:'Snapshots count jobs. A lock sample indicates at least one backend waiting on a lock in this database. It does not measure lock duration.',
  scheduling:'Admission snapshots record a target, existing active work and pressure. Limit changes within runs are relative to application sampling start. Samples are irregular.',
  resources:'Process trees use sampled Linux counters. Rust is included in application. Node CPU is also included in application. Database, broker and solvers are separate. RSS can count shared pages repeatedly.',
  window:'Resource and cluster WAL windows include all concurrent activity. Chart throughput includes verification and replay requests. Short processes may escape observation.',
  application:'GC observations are event durations. Event-loop run percentiles summarize per-run histograms, with no pooled percentile across loop events.',
  cancellation:'cancel and revoke are HTTP actions. stop and revoke_stop wait for acknowledged process exit. End-to-end windows also include intervening checks.',
};

// Entries such as { report, sha256 } allow a digest of the exact input bytes to be retained.
export function summarizeLocalLoad(inputs) {
  assert.ok(inputs.length, 'Expected at least one benchmark-local-load JSON report');
  const groups = new Map(), seen = new Set(), outputs = new Map();
  for (const { report:r, sha256 } of inputs) {
    const identity = controls(r);
    const key = canonical(identity);
    const trace = canonical(r.charts ?? [r.requests,r.attempts]);
    const fingerprint = sha(key + trace);
    assert.ok(!seen.has(fingerprint), 'Duplicate trace in the same control group');
    seen.add(fingerprint);
    const group = groups.get(key) ?? { ...identity, runs:[] };
    const run = r.profile.chart ? chartRun(r) : readingRun(r);
    if (run.outputs) {
      // Comparing cache settings must preserve each source's output within the same release.
      r.sources.forEach((source, i) => {
        const id = r.revision + '/' + source;
        if (outputs.has(id)) assert.deepEqual(run.outputs[i], outputs.get(id), 'Chart output changed for the same source');
        outputs.set(id, run.outputs[i]);
      });
    }
    group.runs.push({ ...run, ...measurements(r,run.solver), sha256:sha256 ?? sha(canonical(r)) });
    groups.set(key, group);
  }
  return { definitions, groups:[...groups.values()].map(({ runs, ...identity }) => {
    const summarize = subset => ({
      ...(identity.profile.chart ? charts(subset.flatMap(run => run.charts)) : reading(subset)),
      measurements:combineSamples(subset.map(run => run.samples)),
    });
    return { ...identity, n_runs:runs.length, outputs:runs[0].outputs,
      reports:runs.map(run => ({ sha256:run.sha256, solver:run.solver, admission_changes:run.admission_changes,
        metrics:runs.length > 1 ? summarize([run]) : undefined })),
      pooled:summarize(runs) };
  }) };
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals:true, options:{ output:{ type:'string' } } });
  const inputs = positionals.map(file => {
    const bytes = readFileSync(file);
    return { report:JSON.parse(bytes), sha256:sha(bytes) };
  });
  const json = JSON.stringify(summarizeLocalLoad(inputs)) + '\n';
  if (values.output) writeFileSync(values.output, json, { flag:'wx', mode:0o600 });
  else process.stdout.write(json);
}
