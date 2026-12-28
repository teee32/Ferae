#!/usr/bin/env node
// Offline review of benchmark-mixed.mjs --matched --fixed-arrivals output.
// The original dispatch-based regression guard is separate from these diagnostics.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const fields = ['blocks', 'position', 'position_save', 'search'];
const caches = ['warm', 'process-cold'];
const rank = (xs, p) => xs.toSorted((a, b) => a - b)[Math.ceil(xs.length * p) - 1];
const format = n => n.toFixed(2);
const pair = xs => [0.5, 0.95].map(p => format(rank(xs, p))).join(' / ');
const delta = (a, b) => a > 0 ? format(100 * (b / a - 1)) + '%' : '—';
const times = record => record.finished_ms - record.scheduled_ms;
const deviation = record => record.started_ms - record.scheduled_ms;
const finite = n => Number.isFinite(n) && n >= 0;

function verifyRun(row, interval, perEndpoint, machine, requireProof) {
  assert.equal(row.failures.length, 0);
  assert.equal(row.failure_rate, 0);
  assert.ok(!row.processing.failure && row.processing.tasks > 0);
  const proof = row.resources.affinity;
  assert.equal(!!proof, requireProof);
  if (proof) {
    assert.equal(proof.cpus, machine.application_affinity);
    assert.equal(proof.mismatches, 0);
    assert.ok(Number.isInteger(proof.server_samples) && proof.server_samples > 0);
    assert.ok(Number.isInteger(proof.descendant_samples) && proof.descendant_samples >= 0);
    assert.ok(Number.isInteger(proof.rust_samples) && proof.rust_samples >= 0 && proof.rust_samples <= proof.descendant_samples);
    if (row.mode === 'rust') assert.ok(proof.rust_samples > 0);
  }
  const warm = row.cache === 'warm';
  const pairs = warm ? perEndpoint * 3 : 2;
  const records = row.timed_requests;
  assert.ok(Array.isArray(records), 'Missing timed_requests. Pair arrivals alone cannot reconstruct request starts.');
  assert.equal(records.length, 2 * pairs);
  assert.equal(row.pair_arrivals_ms.length, pairs);
  assert.ok(row.pair_arrivals_ms.every((t, i, a) => finite(t) && t >= (a[i - 1] ?? 0)));
  const seen = new Set();
  const results = Object.fromEntries(fields.map(field => [field, []]));
  let lastFinish = 0;
  for (const r of records) {
    const i = r.sequence;
    assert.ok(Number.isSafeInteger(i) && i >= 0 && i < 2 * pairs && !seen.has(i));
    seen.add(i);
    const k = Math.floor(i / 2);
    const expected = warm ? (i % 2 ? 'search' : fields[k % 3]) : ['blocks', 'search', 'position', 'position_save'][i];
    assert.ok(r.endpoint === expected, 'Incorrect endpoint for dispatch sequence');
    assert.equal(r.scheduled_ms, k * interval);
    assert.ok(finite(r.started_ms) && r.started_ms >= row.pair_arrivals_ms[k]);
    assert.ok(finite(r.finished_ms) && r.finished_ms >= r.started_ms && r.finished_ms <= row.request_window_ms);
    assert.ok(r.finished_ms >= lastFinish, 'Request records must retain completion order');
    lastFinish = r.finished_ms;
    const list = results[expected];
    const dispatch = row.endpoint_samples_ms[expected][list.length];
    // Both durations use the same instants. Subtracting the relative epoch can
    // change the final floating-point bits, so allow one nanosecond in ms.
    assert.ok(finite(dispatch) && Math.abs(r.finished_ms - r.started_ms - dispatch) <= 1e-6, 'Dispatch latency mismatch');
    list.push({ ...r, dispatch });
  }
  let completed = 0, peak = 0;
  for (const [i, r] of records.toSorted((a, b) => a.sequence - b.sequence).entries()) {
    assert.equal(i, r.sequence);
    while (completed < i && records[completed].finished_ms <= r.started_ms) completed++;
    peak = Math.max(peak, i + 1 - completed);
  }
  assert.equal(peak, row.max_in_flight);
  for (const field of fields) {
    const xs = results[field].map(r => r.dispatch);
    assert.equal(xs.length, warm ? perEndpoint * (field === 'search' ? 3 : 1) : 1);
    assert.equal(xs.length, row.endpoint_samples_ms[field].length);
    assert.equal(rank(xs, 0.5), row.endpoints[field].median_ms);
    assert.equal(rank(xs, 0.95), row.endpoints[field].p95_ms);
  }
  return results;
}

function review(report) {
  const { machine, workload, results } = report;
  const paired = report.baseline_sha === null;
  const modes = paired ? ['optimized-ts', 'rust'] : ['baseline-ts', 'optimized-ts', 'rust'];
  assert.ok(['mixed-http-smoke-not-acceptance', 'mixed-http-under-saturated-index-preparation'].includes(report.kind));
  const smoke = report.kind === 'mixed-http-smoke-not-acceptance';
  assert.equal(report.failures, 0);
  assert.equal(workload.matched, true);
  assert.equal(workload.pair_interval_ms, 250);
  assert.equal(workload.warm_repeats, smoke ? 1 : paired ? 4 : 3);
  assert.equal(workload.cold_server_processes_per_arm, smoke ? 1 : 20);
  const perEndpoint = smoke ? 2 : 20;
  assert.equal(workload.warm_samples_per_reading_endpoint_per_repeat, perEndpoint);
  assert.equal(workload.warm_search_samples_per_repeat, perEndpoint * 3);
  assert.equal(results.length, modes.length * (workload.warm_repeats + workload.cold_server_processes_per_arm));
  assert.deepEqual(report.summaries.map(s => s.mode), modes);
  assert.deepEqual(report.reading_endpoints, fields.slice(0, 3));
  assert.match(report.application_sha, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
  if (!paired) assert.match(report.baseline_sha, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
  const proof = !!results[0].resources.affinity;
  console.log(smoke ? 'Smoke，仅核对采集' : '固定到达率', workload.unique_queries ? 'distinct' : 'fixed',
    workload.diagnostics ? 'diagnose' : '', report.baseline_sha ?? '同一检出', '→', report.application_sha);
  console.log('协调进程 / 服务 / PG', machine.coordinator_affinity, machine.application_affinity, machine.postgres_affinity,
    proof ? '逐轮核对已采样进程掩码' : '未提供绑核核验记录');
  console.log('冷热组/端点/处理器\tn\t预定至完成 P50/P95 ms\t派发至完成 P50/P95 ms\t派发偏差 P50/P95 ms\t非负迟滞峰值 ms');
  for (const cache of caches) {
    const warm = cache === 'warm';
    const n = warm ? workload.warm_repeats : workload.cold_server_processes_per_arm;
    const groups = modes.map(mode => {
      const rows = results.filter(r => r.cache === cache && r.mode === mode).sort((a, b) => a.repeat - b.repeat);
      assert.deepEqual(rows.map(r => r.repeat), Array.from({ length: n }, (_, i) => i + 1));
      return rows.map(r => verifyRun(r, workload.pair_interval_ms, perEndpoint, machine, proof));
    });
    for (const field of fields) {
      const arms = groups.map((runs, i) => {
        const rows = runs.flatMap(r => r[field]);
        const scheduled = rows.map(times);
        const dispatch = rows.map(r => r.dispatch);
        const offset = rows.map(deviation);
        const summary = report.summaries[i][warm ? 'warm' : 'process_cold'][field];
        assert.equal(summary.samples, dispatch.length);
        assert.equal(summary.median_ms, rank(dispatch, 0.5));
        assert.equal(summary.p95_ms, rank(dispatch, 0.95));
        console.log([[cache, field, modes[i]].join('/'), rows.length, pair(scheduled), pair(dispatch), pair(offset),
          format(Math.max(0, ...offset))].join('\t'));
        return [rank(scheduled, 0.5), rank(scheduled, 0.95), rank(dispatch, 0.95)];
      });
      for (const [i, label] of (paired ? ['TS→Rust'] : ['参考→TS', 'TS→Rust']).entries()) {
        const changes = arms[i].map((v, j) => delta(v, arms[i + 1][j]));
        console.log([cache, field, label].join('/'), '预定至完成 P50 / P95 变化', changes[0], '/', changes[1],
          '原派发 P95 变化', changes[2]);
      }
    }
  }
}

const inputs = process.argv.slice(2);
if (!inputs.length) throw new Error('Pass at least one fixed-arrival report JSON file');
for (const file of inputs) review(JSON.parse(readFileSync(file, 'utf8')));
