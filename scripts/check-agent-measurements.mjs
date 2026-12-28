// Recalculate the published Linux and Chromium percentiles. No DB, network,
// production credentials or third-party code are needed for this check.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dataset = JSON.parse(await readFile(process.argv[2] ??
  new URL('../docs/agent-platform-measurements.json', import.meta.url), 'utf8'));
let distributions = 0;

function series(values, summary, name, precision) {
  assert(values.length > 0 && values.every(Number.isFinite), name);
  const ordered = [...values].sort((a, b) => a - b);
  for (const [key, q] of [['p50', 0.5], ['p95', 0.95], ['max', 1]]) {
    if (key === 'max' && !(key in summary)) continue;
    const observed = ordered[Math.ceil(q * ordered.length) - 1];
    // The browser harness uses Math.round and Node's process benchmarks use toFixed.
    const published = precision === null ? observed :
      precision === 2 ? Math.round(observed * 100) / 100 : Number(observed.toFixed(precision));
    assert.equal(published, summary[key], name + '.' + key);
  }
  distributions++;
}

function operations(rows, names, count) {
  assert.deepEqual(Object.keys(rows).filter(key => key !== 'storage').sort(), names.toSorted());
  for (const name of names) {
    const { operation, n, failures, failure_rate, samples, values, p50_ms, p95_ms } = rows[name];
    assert.equal(operation, name);
    assert.equal(n, count);
    assert.equal(failures, 0, name);
    assert.equal(failure_rate, failures / n);
    assert.equal(samples.length, n);
    if (!values) series(samples, { p50: p50_ms, p95: p95_ms }, name, 3);
    else {
      const keys = Object.keys(values).sort();
      assert(keys.length);
      for (const sample of samples) assert.deepEqual(Object.keys(sample).sort(), keys);
      for (const key of keys) series(samples.map(s => s[key]), values[key], name + '.' + key, 3);
    }
  }
}

function release({ git_sha, build_id, dirty }) {
  assert.match(git_sha, /^[0-9a-f]{40}$/u);
  assert.match(build_id, /^[0-9a-f]{64}$/u);
  assert.equal(dirty, false);
  return { git_sha, build_id };
}

function checkAction(raw, row, key, expected) {
  assert.equal(row.n, raw.length);
  if (expected) assert.equal(row.n, expected);
  assert.equal(row.failed, 0);
  assert.equal(row.failure_pct, 0);
  series(raw, row, key, 2);
}

function browser(sample, base, readerOnly, enabled) {
  assert.deepEqual(release(sample), release(base));
  assert.equal(sample.node, base.node);
  assert.equal(sample.postgresql, base.postgres);
  assert.equal(sample.chromium, dataset.v2_off.chromium);
  assert.equal(sample.pgvector, dataset.v2_off.pgvector);
  assert.equal(sample.cpuMax, dataset.v2_off.cpuMax);
  assert.equal(sample.document_bytes, dataset.v2_off.document_bytes);
  assert.deepEqual(sample.viewport, dataset.v2_off.viewport);
  assert.equal(sample.samples, 20);
  assert.equal(sample.warmups, 2);
  assert(Date.parse(sample.finished) > Date.parse(sample.started));
  assert.equal(sample.reader_only, readerOnly);
  assert.equal(sample.enabled, enabled);
  assert.equal(sample.advancedAssetsOnRead, 0);
  assert.deepEqual(sample.errors, []);
  const actions = ['reader_navigation', 'single_search', 'single_open', 'single_back'];
  const phases = ['idle', 'startup', 'single'];
  if (!readerOnly) {
    assert(sample.model_steps_overlap_ms > 0);
    actions.push('parallel_search', 'parallel_open', 'parallel_back');
    phases.push('parallel');
  }
  if (enabled) { actions.push('worker_mount'); phases.push('frontend'); }
  function check(raw, stats, keys, expected) {
    assert.deepEqual(Object.keys(raw).sort(), keys.toSorted());
    assert.deepEqual(Object.keys(stats).sort(), keys.toSorted());
    for (const key of keys) checkAction(raw[key], stats[key], key, expected);
  }
  check(sample.raw_ms, sample.latency_ms, actions, sample.samples);
  assert.deepEqual(Object.keys(sample.raw_resources).sort(), phases.toSorted());
  assert.deepEqual(Object.keys(sample.resources).sort(), phases.toSorted());
  for (const phase of phases) {
    check(sample.raw_resources[phase], sample.resources[phase],
      ['server_cpu', 'browser_cpu', 'server_mib', 'browser_mib', 'server_fds', 'connections']);
  }
}

const startup = ['startup_off', 'startup_on'];
const worker = [...startup, 'group_1', 'group_4', 'idle_500ms'];
for (const data of [dataset.prior_v2, dataset.v2]) {
  release(data);
  assert.equal(data.repetitions, 20);
  const { storage } = data.measurements;
  // One input, plus warm-up and measured results for groups of one and four.
  assert.equal(storage.versions, 1 + (data.repetitions + 1) * 5);
  assert(storage.version_bytes > 0 && storage.schema_bytes_before > 0 && storage.schema_bytes_after > 0);
  operations(data.measurements, worker, 20);
}
for (const [base, read] of [[dataset.v1_startup, dataset.v1_reader], [dataset.candidate_startup, dataset.candidate_reader],
  [dataset.joint_startup, dataset.joint_reader]]) {
  assert.equal(base.startup_only, true);
  assert.equal(base.repetitions, 20);
  operations(base.measurements, startup, 20);
  browser(read, base, true, false);
}
browser(dataset.v2_off, dataset.v2, false, false);
browser(dataset.v2_on, dataset.v2, false, true);
operations(dataset.catalog, ['catalog_list_4', 'catalog_list_256', 'catalog_preview_report_repeat', 'https_mcp_discover_1'], 50);
operations(dataset.recheck, ['lease_full', 'lease_projected'], 50);
operations(dataset.stdio, ['memory_list', 'memory_call'], 20);
for (const group of ['a', 'b']) operations(dataset.executor_ab.measurements[group], ['executor_list', 'executor_call'], 20);

// All builds appear equally often in each position. Round one reuses the
// original reports. Later rounds retain only the timed browser action series.
function checkRounds({ order, extra, combined }, sources, readingOnly) {
  const actionsFor = name => readingOnly ? ['reader_navigation', 'single_search', 'single_open', 'single_back']
    : Object.keys(sources.get(name).latency_ms);
  const rows = new Map([...sources.keys()].map(name => [name, []]));
  const names = [...sources.keys()].sort();
  assert.equal(order.length, 4);
  assert.equal(extra.length, names.length * (order.length - 1));
  for (const turn of order) assert.deepEqual(turn.toSorted(), names);
  for (let i = 0; i < names.length; i++) {
    for (const name of names) assert.equal(order.filter(turn => turn[i] === name).length, order.length / names.length);
  }
  assert.deepEqual(Object.keys(combined).sort(), names);
  let last = 0;
  let index = 0;
  for (const [round, turn] of order.entries()) {
    for (const name of turn) {
      const original = sources.get(name);
      const actions = actionsFor(name);
      const sample = round ? extra[index++] : original;
      assert(Date.parse(sample.started) > last && Date.parse(sample.finished) > Date.parse(sample.started));
      last = Date.parse(sample.finished);
      if (round) {
        assert.equal(sample.round, round + 1);
        assert.equal(sample.target, name);
        assert.deepEqual(release(sample), release(original));
        assert.equal(sample.reader_only, readingOnly);
        if (!readingOnly) assert(sample.model_steps_overlap_ms > 0);
        for (const field of ['enabled', 'node', 'chromium', 'pgvector', 'postgresql', 'cpuMax', 'viewport',
          'samples', 'warmups', 'document_bytes', 'advancedAssetsOnRead', 'errors']) {
          assert.deepEqual(sample[field], original[field], field);
        }
        assert.deepEqual(Object.keys(sample.raw_ms).sort(), actions.toSorted());
        assert.deepEqual(Object.keys(sample.latency_ms).sort(), actions.toSorted());
        for (const action of actions) checkAction(sample.raw_ms[action], sample.latency_ms[action], action, 20);
      }
      rows.get(name).push(sample.raw_ms);
    }
  }
  for (const [name, rounds] of rows) {
    const actions = actionsFor(name);
    assert.deepEqual(Object.keys(combined[name]).sort(), actions.toSorted());
    for (const action of actions) {
      const all = rounds.flatMap(row => row[action]);
      checkAction(all, combined[name][action], name + '.' + action, 80);
    }
  }
}

const checks = new Map([
  ['base', dataset.v1_reader], ['v2', dataset.v2_off],
  ['candidate', dataset.candidate_reader], ['joint', dataset.joint_reader],
]);
checkRounds(dataset.reader_repeats, checks, true);
checkRounds(dataset.load_repeats, new Map([
  ['disabled', dataset.v2_off], ['enabled', dataset.v2_on],
]), false);

function readerDiagnostic(row, base) {
  assert.deepEqual(release(row), release(base));
  assert.equal(row.reader_only, true);
  for (const field of ['enabled', 'node', 'chromium', 'pgvector', 'postgresql', 'cpuMax', 'viewport',
    'samples', 'warmups', 'document_bytes', 'advancedAssetsOnRead', 'errors']) {
    assert.deepEqual(row[field], base[field], field);
  }
  const requests = ['api', 'agents', 'plugin', 'search', 'assets'];
  for (const [phase, fields] of [
    ['navigation', ['completed', 'script_bytes', 'style_bytes']],
    ['search', ['until_headers_ms', 'request_to_first_byte_ms', 'after_headers_ms', 'paint_ms']],
  ]) {
    const samples = row.phases[phase];
    assert.equal(samples.length, 20);
    assert(samples.every(sample => !sample.agents && Object.values(sample).every(n => n >= 0)));
    if (phase === 'search') assert(samples.every(sample => sample.search === 1));
    if (phase === 'navigation') assert(samples.every(sample => sample.script_bytes > 0));
    const keys = [...requests, ...fields].sort();
    for (const sample of samples) assert.deepEqual(Object.keys(sample).sort(), keys);
    for (const key of keys) checkAction(samples.map(s => s[key]), row[phase][key], phase + '.' + key, 20);
  }
}
for (const [name, baseline] of checks) readerDiagnostic(dataset.reader_diagnostics[name], baseline);

function checkColdBlocks({ blocks, combined }, {
  stages = false, deferred = false, discovery = false, passes = 1,
} = {}) {
  const order = deferred ? ['new', 'old', 'old', 'new', 'old', 'new', 'new', 'old']
    : ['v2', 'base', 'base', 'v2', 'base', 'v2', 'v2', 'base'];
  const names = stages ? ['startup_off'] : discovery ? ['startup_on'] : startup;
  const schedule = stages ? order.slice(0, 4) :
    Array.from({ length: passes }, (_, i) => i % 2 ? order.toReversed() : order).flat();
  assert.deepEqual(blocks.map(b => b.target), schedule);
  for (const row of blocks) {
    const base = row.target === 'base' ? dataset.v1_startup : dataset.v2;
    if (row.target === 'new') assert.deepEqual(release(row), release(dataset.lazy_reader.reader[1]));
    else assert.deepEqual(release(row), release(base));
    assert.equal(row.startup_discovery ?? false, discovery);
    assert.equal(row.node, base.node);
    assert.equal(row.postgres, base.postgres);
    assert.equal(row.repetitions, 5);
    assert.equal(row.startup_only, true);
    assert.equal(row.startup_phases ?? false, stages);
    operations(row.measurements, names, 5);
  }
  const targets = deferred ? ['new', 'old'] : ['base', 'v2'];
  assert.deepEqual(Object.keys(combined).sort(), targets.toSorted());
  for (const target of targets) {
    for (const name of names) {
      const samples = blocks.filter(b => b.target === target).flatMap(b => b.measurements[name].samples);
      const { n, failures, failure_rate, values } = combined[target][name];
      assert.equal(n, stages ? 10 : 20 * passes);
      assert.equal(n, samples.length);
      assert.equal(failures, 0);
      assert.equal(failure_rate, 0);
      for (const key of ['ready_ms', 'cpu_ms', 'rss_mib']) assert(values[key]);
      assert.deepEqual(Object.keys(values).sort(), Object.keys(samples[0]).sort());
      if (discovery) {
        for (const sample of samples) {
          assert(sample.first_ms > 0 && sample.second_ms > 0 && sample.first_cpu_ms > 0 && sample.second_cpu_ms > 0);
          assert(Math.abs(sample.ready_ms + sample.first_ms - sample.ready_and_first_ms) < 0.002);
        }
      }
      for (const key of Object.keys(values)) {
        series(samples.map(row => row[key]), values[key], name + '.' + key, null);
      }
    }
  }
}

checkColdBlocks(dataset.startup_repeats);
checkColdBlocks(dataset.stage_profile, { stages: true });


// Compare the same reader before and after loading Jobs and ResumeBody on demand.
// Keep these instrumented timings separate from the original four-release test.
function checkLazyReader({ reader, load, combined }) {
  const base = dataset.v2_off;
  const next = reader[1];
  assert.notEqual(next.git_sha, base.git_sha);
  const order = ['new', 'old', 'old', 'new', 'old', 'new', 'new', 'old'];
  const loaded = ['disabled', 'enabled', 'enabled', 'disabled'];
  assert.deepEqual(Object.values(reader).map(r => r.target), order);
  assert.deepEqual(Object.values(load).map(r => r.target), loaded);
  const history = [...Object.values(reader), ...Object.values(load)];
  let last = 0;
  for (const [index, row] of history.entries()) {
    assert(Date.parse(row.started) > last);
    assert(Date.parse(row.finished) > Date.parse(row.started));
    last = Date.parse(row.finished);
    const readingOnly = index < order.length;
    assert.equal(row.reader_only, readingOnly);
    assert.equal(row.enabled, row.target === 'enabled');
    assert.deepEqual(release(row), release(row.target === 'old' ? base : next));
    for (const field of ['node', 'chromium', 'pgvector', 'postgresql', 'cpuMax', 'viewport',
      'samples', 'warmups', 'document_bytes', 'advancedAssetsOnRead', 'errors']) {
      assert.deepEqual(row[field], base[field], field);
    }
    const actions = readingOnly ? ['reader_navigation', 'single_search', 'single_open', 'single_back']
      : Object.keys(row.enabled ? dataset.v2_on.raw_ms : base.raw_ms);
    assert.deepEqual(Object.keys(row.raw_ms).sort(), actions.toSorted());
    assert.deepEqual(Object.keys(row.latency_ms).sort(), actions.toSorted());
    for (const action of actions) checkAction(row.raw_ms[action], row.latency_ms[action], action, 20);
    if (readingOnly) readerDiagnostic(row, row.target === 'old' ? base : next);
    else assert(row.model_steps_overlap_ms > 0);
  }
  const assets = ['assets', 'completed', 'script_bytes', 'style_bytes'];
  assert.deepEqual(Object.keys(combined).sort(), ['disabled', 'enabled', 'new', 'old']);
  for (const [target, stats] of Object.entries(combined)) {
    const batch = history.filter(s => s.target === target);
    const timings = Object.keys(batch[0].raw_ms);
    const counters = batch[0].reader_only ? assets : [];
    assert.deepEqual(Object.keys(stats).sort(), [...timings, ...counters].sort());
    for (const key of [...timings, ...counters]) {
      const raw = batch.flatMap(row => counters.includes(key)
        ? row.phases.navigation.map(sample => sample[key]) : row.raw_ms[key]);
      checkAction(raw, stats[key], target + '.' + key, counters.length ? 80 : 40);
    }
  }
}
checkLazyReader(dataset.lazy_reader);
checkColdBlocks(dataset.lazy_startup, { deferred: true });
checkColdBlocks(dataset.lazy_discovery, { deferred: true, discovery: true });


// Retain the first twenty starts. Four further passes alternate directions.
checkColdBlocks({
  blocks: [...dataset.lazy_startup.blocks, ...dataset.startup_100.extra],
  combined: dataset.startup_100.combined,
}, { deferred: true, passes: 5 });


// index.html references and the later requests observed by Chromium have
// different scopes. Check the entry lists separately for each built release.
const entryBuilds = { base: dataset.v1_reader, old: dataset.v2_off, new: dataset.lazy_reader.reader[1],
  candidate: dataset.candidate_reader, trial: dataset.joint_reader };
assert.deepEqual(Object.keys(dataset.entry).sort(), Object.keys(entryBuilds).sort());
for (const [label, ref] of Object.entries(entryBuilds)) {
  const item = dataset.entry[label];
  assert.deepEqual(release(item), release(ref));
  const { scripts, totals } = item;
  assert.equal(new Set(scripts.map(s => s.file)).size, scripts.length);
  assert(scripts.length > 0);
  for (const script of scripts) {
    assert.match(script.file, /^assets\/[-.\w]+\.js$/);
    assert.match(script.sha256, /^[a-f0-9]{64}$/);
    assert.equal(typeof script.agent_client, 'boolean');
    for (const key of ['size', 'gzip6']) assert(Number.isSafeInteger(script[key]) && script[key] > 0);
  }
  assert.equal(totals.count, scripts.length);
  assert.equal(totals.agent_clients, scripts.filter(s => s.agent_client).length);
  for (const key of ['size', 'gzip6']) assert.equal(scripts.reduce((sum, s) => sum + s[key], 0), totals[key]);
}
assert.equal(dataset.entry.new.totals.agent_clients, 0);
assert(dataset.entry.old.totals.agent_clients > 0);

// Candidate application build, without concurrent CI jobs or prior samples mixed in.
export function checkReleaseMeasurements(candidate) {
  const previous = distributions;
  const run = candidate.runtime;
  release(run);
  assert.equal(run.repetitions, 20);
  assert.equal(run.startup_only, false);
  assert.equal(run.measurements.storage.versions, 1 + (run.repetitions + 1) * 5);
  assert(run.measurements.storage.version_bytes > 0);
  assert(run.measurements.storage.schema_bytes_after > run.measurements.storage.schema_bytes_before);
  operations(run.measurements, worker, 20);
  for (const mode of ['off', 'on']) browser(candidate[mode], run, false, mode === 'on');
  operations(candidate.catalog, ['catalog_list_4', 'catalog_list_256', 'catalog_preview_report_repeat', 'https_mcp_discover_1'], 50);
  operations(candidate.recheck, ['lease_full', 'lease_projected'], 50);
  operations(candidate.stdio, ['memory_list', 'memory_call'], 20);
  return distributions - previous;
}
checkReleaseMeasurements(dataset.candidate);

console.log('Verified %d distributions against the recorded samples.', distributions);
