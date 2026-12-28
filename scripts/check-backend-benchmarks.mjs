// Recalculate percentiles from the published samples. No database, npm install or server needed.
// Always print noisy or failing samples. --enforce-ts and --enforce-rust
// additionally exit 2 for foreground P95 regressions on the selected comparison.
// Add --rounds to inspect individual warm P95s and fixed-arrival scheduling delays.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const main = 'c1a9360752fca8a096d10a9dcf28b7240635b0e2';
const previous = 'a97aca87af73d7551835afb3085d803eef223d18';
const integration = 'f2b715de54ef38e04163fe37f5ead8b7c1896f77';
const comparisons = {
  '--previous': ['candidate', main, previous],
  '--dispatch': ['dispatch', main, '342358b746380e78f0c28c21797bcefa36a595ee'],
  '--integrated': ['integrated', integration, '46709ed1301a6df16d4b498ea8e43535f07507a5'],
  '--lifecycle': ['lifecycle', main, 'e4bd25614a9a013a5d0c48898f6bea5d72dbc915'],
  '--tuned': ['tuned', main, '7bcbca3f16ad2da8bc9b75c093d02d80a0c76ce5'],
};
const enforce = process.argv.slice(2).filter((key) => key === '--enforce-ts' || key === '--enforce-rust');
assert.ok(enforce.length <= 1, 'Choose one P95 guard.');
const showRounds = process.argv.includes('--rounds');
const argumentsList = process.argv.slice(2).filter((key) => !enforce.includes(key) && key !== '--rounds');
const flags = argumentsList.filter((key) => Object.hasOwn(comparisons, key));
assert.ok(flags.length <= 1, 'Choose one comparison.');
const [name, baseline, candidate] = comparisons[flags[0] ?? '--tuned'];
const lifecycle = name === 'lifecycle';
const prior = name === 'candidate';
const dispatch = name === 'dispatch';
const integrated = name === 'integrated';
const directory = new URL('../docs/backend-benchmarks/', import.meta.url);
function read(tag) {
  return JSON.parse(readFileSync(new URL(name + '-' + tag + '.json', directory), 'utf8'));
}
function rank(list, p) {
  assert.ok(list.length && list.every(Number.isFinite));
  return list.toSorted((a, b) => a - b)[Math.ceil(p * list.length) - 1];
}
const fixed = (n) => n.toFixed(2);
const pair = (v) => [0.5, 0.95].map((p) => fixed(rank(v, p))).join(' / ');
const split = (rows, sha) => {
  const result = rows.filter((r) => r.sha === sha);
  assert.ok(result.length, sha);
  assert.equal(new Set(result.map((r) => r.label)).size, result.length);
  return result;
};
const releases = [baseline, candidate];
let enforcedMetrics = 0;
let regressions = 0;
function compare(label, left, right, arm) {
  assert.equal(left.length, right.length);
  const before = rank(left, 0.95);
  const after = rank(right, 0.95);
  const delta = after === before ? 0 : 100 * (after / before - 1);
  const regressed = arm && after > before * 1.1;
  if (arm && enforce[0] === '--enforce-' + arm) {
    enforcedMetrics++;
    if (regressed) regressions++;
  }
  console.log(
    [
      label,
      left.length,
      pair(left),
      pair(right),
      Number.isFinite(delta) ? fixed(delta) + '%' : '—',
      regressed ? 'P95 超过 10%' : '',
    ].join('\t'),
  );
}
function reading(source = 'reading') {
  for (const [mode, cases] of Object.entries(read(source))) {
    const label = source === 'compiled' ? 'compiled/' + mode : mode;
    const browser = mode === 'browser';
    const arms = releases.map((sha) => split(cases, sha).map((x) => x.records));
    for (const runs of arms) {
      assert.equal(runs.length, prior ? 3 : 6);
      for (const [client, server] of runs) {
        if (integrated) assert.deepEqual(server.tools, ['markdown_note', 'plot_csv']);
        assert.equal(!!server.compiled, source === 'compiled');
        assert.equal(server.browser, browser);
        assert.equal(server.background, mode !== 'idle');
        if (browser) {
          assert.equal(client.navigation_ms.length, 4);
          assert.ok(client.uploaded > 0);
        } else {
          assert.equal(client.samples.length, 160);
          for (const kind of ['search', 'blocks', 'position', 'note']) {
            const scheduled = client.samples.filter((x) => x.kind === kind).map((x) => x.scheduled);
            assert.deepEqual(scheduled.toSorted((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i * 250));
          }
        }
        assert.equal(server.publication_ms.length, mode === 'idle' ? 0 : 120);
        assert.equal(server.attempts.filter((r) => r.kind === 'parse').length, server.publication_ms.length);
        assert.equal(server.attempts.length, mode === 'idle' ? 0 : 360);
        assert.ok(server.attempts.every((x) => x.status === 'succeeded'));
      }
    }
    const fields = browser ? ['open', 'shelf', 'refresh', 'back'] : ['search', 'blocks', 'position', 'note'];
    for (const [i, kind] of fields.entries()) {
      const values = arms.map((runs) =>
        runs.flatMap(([client]) =>
          browser ? [client.navigation_ms[i]] : client.samples.filter((v) => v.kind === kind).map((v) => v.ms),
        ),
      );
      compare(label + '/' + kind, ...values, 'ts');
    }
    if (mode !== 'idle') {
      const last = arms.map((runs) => runs.map((r) => r[1]));
      for (const kind of ['parse', 'index_enrichment'])
        for (const field of ['queue_ms', 'execution_ms']) {
          compare(
            label + '/' + kind + '/' + field,
            ...last.map((runs) =>
              runs.flatMap((r) => r.attempts.filter((x) => x.kind === kind).map((x) => x[field])),
            ),
          );
        }
      compare(label + '/publication', ...last.map((runs) => runs.flatMap((r) => r.publication_ms)));
      console.log(
        label + ' files/s',
        ...last.map((runs) => fixed((120000 * runs.length) / runs.reduce((s, j) => s + j.elapsed_ms, 0))),
      );
    }
  }
}
// Repeat-level comparisons are diagnostic. The existing guards count only pooled P95s.
const mixedEndpoints = ['blocks', 'position', 'position_save', 'search'];
function mixedRows(report, cache, label) {
  const warm = cache === 'warm';
  const load = report.workload;
  const n = warm ? load.warm_repeats : load.cold_server_processes_per_arm;
  const groups = report.summaries.map(({ mode }) => {
    const rows = report.results.filter((r) => r.cache === cache && r.mode === mode).sort((a, b) => a.repeat - b.repeat);
    assert.deepEqual(rows.map((r) => r.repeat), Array.from({ length: n }, (_, i) => i + 1));
    const delays = [];
    for (const r of rows) {
      assert.equal(r.failures.length, 0);
      assert.equal(r.failure_rate, 0);
      assert.equal(r.processing.failure, null);
      assert.ok(r.processing.tasks > 0 && r.processing.tasks === r.processing.times_ms.length);
      for (const hash of ['input_sha256', 'output_sha256']) {
        assert.match(r.processing[hash], /^[0-9a-f]{64}$/);
        assert.equal(r.processing[hash], report.fixture['processing_' + hash]);
      }
      assert.deepEqual(Object.keys(r.endpoint_samples_ms).sort(), mixedEndpoints);
      for (const field of mixedEndpoints) {
        const data = r.endpoint_samples_ms[field];
        assert.equal(data.length, warm ? (field === 'search' ? 60 : 20) : 1);
        assert.ok(data.every((t) => Number.isFinite(t) && t >= 0));
        assert.equal(r.endpoints[field].samples, data.length);
        assert.equal(r.endpoints[field].p95_ms, rank(data, 0.95));
      }
      if (load.pair_interval_ms !== undefined) {
        const times = r.pair_arrivals_ms;
        assert.equal(times.length, warm ? 60 : 2);
        assert.ok(Number.isInteger(r.max_in_flight) && r.max_in_flight >= 2 && r.max_in_flight <= times.length * 2);
        for (const [i, t] of times.entries()) {
          assert.ok(Number.isFinite(t) && t >= (times[i - 1] ?? 0) && t <= r.request_window_ms);
          delays.push(Math.max(0, t - i * load.pair_interval_ms));
        }
      }
    }
    if (showRounds && delays.length) {
      console.log([label, cache, mode].join('/'), '请求对', delays.length,
        '派发迟滞 P95 / 最大值 (ms)', fixed(rank(delays, 0.95)), '/', fixed(Math.max(...delays)),
        '峰值在途请求', Math.max(...rows.map((r) => r.max_in_flight)));
    }
    return rows;
  });
  if (showRounds && warm) {
    for (const field of mixedEndpoints) {
      const series = groups.map((rows) => rows.map((r) => r.endpoints[field].p95_ms));
      for (const [i, arm] of ['TS', 'TS→Rust'].entries()) {
        const rounds = series[i].map((before, j) => {
          const after = series[i + 1][j];
          const change = before > 0 ? fixed(100 * (after / before - 1)) + '%' : '—';
          return '第' + (j + 1) + '轮 ' + fixed(before) + '→' + fixed(after) + ' ' + change + (after > before * 1.1 ? ' (>10%)' : '');
        });
        console.log([label, cache, field, arm].join('/'), '逐轮 P95 (ms)，单列', ...rounds);
      }
    }
  }
  return groups;
}
function mixed() {
  for (const mode of ['fixed', 'distinct', 'diagnose', 'matched']) {
    const report = read('mixed-' + mode);
    assert.equal(report.application_sha, candidate);
    assert.equal(report.baseline_sha, baseline);
    assert.equal(report.failures, 0);
    assert.deepEqual(report.summaries.map((s) => s.mode), ['baseline-ts', 'optimized-ts', 'rust']);
    assert.deepEqual(report.reading_endpoints, mixedEndpoints.slice(0, 3));
    assert.equal(report.fixture.documents, 1000);
    assert.equal(report.fixture.source_blocks, 100000);
    const load = report.workload;
    assert.ok(load.matched);
    assert.equal(load.processing_slots, 1);
    assert.equal(load.pool_size, 12);
    assert.equal(load.warm_repeats, 3);
    assert.equal(load.warm_samples_per_reading_endpoint_per_repeat, 20);
    assert.equal(load.warm_search_samples_per_repeat, 60);
    assert.equal(load.cold_server_processes_per_arm, mode === 'matched' ? 5 : 20);
    assert.equal(load.pair_interval_ms, mode === 'matched' ? undefined : 250);
    assert.equal(!!load.unique_queries, mode === 'distinct');
    for (const r of report.results) assert.equal(!!r.diagnostics, mode === 'diagnose');
    assert.equal(report.results.length, mode === 'matched' ? 24 : 69);
    for (const cache of ['warm', 'process-cold']) {
      const key = cache === 'warm' ? 'warm' : 'process_cold';
      const groups = mixedRows(report, cache, mode);
      for (const summary of report.summaries) assert.deepEqual(Object.keys(summary[key]).sort(), mixedEndpoints);
      for (const field of Object.keys(report.summaries[0][key])) {
        const samples = report.summaries.map((summary, i) => {
          const data = groups[i].flatMap((r) => r.endpoint_samples_ms[field]);
          const stats = summary[key][field];
          assert.equal(data.length, stats.samples);
          assert.equal(rank(data, 0.5), stats.median_ms);
          assert.equal(rank(data, 0.95), stats.p95_ms);
          return data;
        });
        const label = [mode, cache, field].join('/');
        compare(label + '/TS', samples[0], samples[1], 'ts');
        compare(label + '/TS→Rust', samples[1], samples[2], 'rust');
      }
    }
  }
}
function observers() {
  for (const [scope, cases] of Object.entries(read('observers'))) {
    const arms = releases.map((sha) => split(cases, sha).flatMap((x) => x.records));
    for (const same of [true, false])
      for (const changing of [true, false]) {
        const rows = arms.map((data) => data.filter((r) => r.same === same && r.changing === changing));
        const key = [scope, same ? 'same' : 'different', changing ? 'active' : 'idle'].join('/');
        for (const metric of ['reads', 'cpu_ms'])
          compare(key + '/' + metric, ...rows.map((group) => group.map((r) => r[metric])));
      }
  }
}
function verifyLifecycleQueues(report, tag) {
  const small = tag === 'small-projects';
  const sparse = tag === 'sparse';
  const order = 'a1 b1 b2 a2 a3 b3 b4 a4 a5 b5 b6 a6'.split(' ').slice(0, small ? 6 : 12);
  const checksum = sparse ? '5926568f65df8dbef218214d65d1a99af32f7ce4614cfdfa608f5b08906aee4d'
    : 'e7d4d11fd405f33377f0988e2852321e904666b3f2e29edc735c3602a950a3eb';
  const arrivals = sparse ? Array.from({ length: 20 }, (_, i) => [80 + i * 1300, true]) : [
    ...Array.from({ length: 40 }, (_, i) => [200 * i, false]),
    ...Array.from({ length: 24 }, (_, i) => [80 + i * 333, true]),
  ].sort(([a], [b]) => a - b);
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const ms = n => Number.isFinite(n) && n >= 0;
  assert.equal(report.version, 1);
  assert.equal(report.harness_sha256, 'f42c07ccb8d76fb0d052f027ed338250036d472a4e0aa219f7c916686ba1048b');
  assert.equal(report.limited_sha256, small ? '333f3bce9aee57dce5dfc1d6f10087d4ae4e82b1188ac9a2ad7acaacb3cb3d18' : undefined);
  assert.deepEqual(report.settings, { cpu_affinity: small ? [0] : [0, 1], node_old_space_mib: small ? 192 : 512,
    pool_size: small ? 2 : 5, processing_slots: 1 });
  assert.deepEqual(report.records.map(r => r.label), order);
  for (const { label, sha, producer: p, consumer: c, peak_rss_bytes: rss } of report.records) {
    assert.equal(sha, label[0] === 'a' ? baseline : candidate);
    assert.equal(p.checksum, checksum);
    assert.equal(p.attempts.length, arrivals.length);
    assert.ok(ms(c.elapsed_ms) && c.elapsed_ms <= 180000 && count(c.waiting) && count(c.peak) && c.peak > 0);
    assert.ok(ms(c.loop_p95) && count(c.cpu.user) && count(c.cpu.system));
    assert.ok(count(c.attempt_audit.rechecks) && ms(c.attempt_audit.elapsed_ms));
    if (sparse) assert.ok(count(c.claims) && c.claims >= 20 && c.cancel_http_ms === undefined);
    else assert.ok(ms(c.cancel_http_ms) && c.cancel_http_ms > 0 && c.cancel_http_ms <= 10000 && c.claims === undefined);
    for (const [i, x] of p.attempts.entries()) {
      const [at, short] = arrivals[i];
      assert.ok(x.short === short && x.at === at && ms(x.sent) && x.sent >= at - 2.01);
      assert.equal(x.bytes, (short ? 96 : 261890) + (i >= 10 ? (short ? 2 : 200) : 0));
      assert.ok(ms(x.duration) && x.duration > 0 && x.duration <= 30000 && x.sent + x.duration <= c.elapsed_ms + 0.02);
    }
    assert.equal(c.jobs.length, arrivals.length);
    assert.equal(c.jobs.filter(j => j.short).length, sparse ? 20 : 24);
    for (const [i, job] of c.jobs.entries()) {
      assert.ok(typeof job.short === 'boolean' && job.status === job.attempt_status);
      assert.equal(job.published, job.status === 'succeeded');
      assert.ok(job.published || (job.status === 'cancelled' && !job.short && job.next_ms !== null));
      assert.ok(ms(job.queue_ms) && ms(job.execution_ms) && job.queue_ms + job.execution_ms <= c.elapsed_ms + 0.02);
      assert.ok(i === c.jobs.length - 1 ? job.next_ms === null : ms(job.next_ms));
    }
    const span = c.jobs.reduce((t, j) => t + j.execution_ms + (j.next_ms ?? 0), 0);
    assert.ok(span <= c.elapsed_ms + 1, 'Single-slot job span exceeds measured time');
    if (!small) assert.equal(rss, undefined);
    else {
      assert.ok(rss.affinity === 0 && rss.node_data_limit_mib === 4096 && rss.postgres_data_limit_mib === 192);
      assert.ok(count(rss.samples) && count(rss.verified_samples) && rss.verified_samples > 0 && 10 * rss.verified_samples <= rss.samples);
      assert.ok([rss.application, rss.database, rss.sum_peak, rss.observed_app_data, rss.observed_pg_data].every(n => count(n) && n > 0));
      assert.ok(rss.observed_app_data <= 4096 * 2 ** 20 && rss.observed_pg_data <= 192 * 2 ** 20);
      assert.ok(rss.sum_peak <= 2 ** 30 && rss.sum_peak <= rss.application + rss.database);
      assert.ok(rss.sum_peak >= Math.max(rss.application, rss.database));
    }
  }
}

function lifecycleDetails(cases, tag) {
  const arms = releases.map(sha => split(cases, sha));
  const metric = (label, pick) => {
    const values = arms.map(rows => rows.map(pick));
    compare(tag + '/' + label, ...values.map(rounds => rounds.flat()));
    if (showRounds) console.log('  P95 A→N', ...values[0].map((_, i) => values.map(v => fixed(rank(v[i], 0.95))).join('→')));
  };
  metric('upload HTTP', r => r.producer.attempts.map(x => x.duration));
  metric('dispatch lag', r => r.producer.attempts.map(x => Math.max(0, x.sent - x.at)));
  if (showRounds) {
    const tail = r => rank(r.consumer.jobs.filter(j => j.short).map(j => j.queue_ms + j.execution_ms), 0.95);
    console.log(tag + '/short queue + execution P95 A→N', ...arms[0].map((r, i) => fixed(tail(r)) + '→' + fixed(tail(arms[1][i]))));
  }
  metric('server RSS MiB', r => [r.consumer.peak / 2 ** 20]);
  metric('server CPU ms', r => [(r.consumer.cpu.user + r.consumer.cpu.system) / 1000]);
  metric('event loop P95 ms', r => [r.consumer.loop_p95]);
  metric('pool waiting', r => [r.consumer.waiting]);
  metric('audit rechecks', r => [r.consumer.attempt_audit.rechecks]);
  if (tag === 'sparse') metric('batch claim queries', r => [r.consumer.claims]);
  else {
    metric('last short ordinal', r => [r.consumer.jobs.findLastIndex(j => j.short) + 1]);
    metric('max consecutive long before last short', r => {
      let peak = 0, longs = 0;
      for (const job of r.consumer.jobs) {
        if (job.short) { peak = Math.max(peak, longs); longs = 0; }
        else longs++;
      }
      return [peak];
    });
    metric('cancel HTTP', r => [r.consumer.cancel_http_ms]);
    metric('long queue + execution', r => r.consumer.jobs.filter(j => !j.short && j.published).map(j => j.queue_ms + j.execution_ms));
  }
  if (tag === 'small-projects') metric('app + PG RSS MiB', r => [r.peak_rss_bytes.sum_peak / 2 ** 20]);
  console.log(tag, 'published/s A→N', ...arms.map(rows => fixed(
    rows.length * (tag === 'sparse' ? 20 : 63) * 1000 / rows.reduce((total, r) => total + r.consumer.elapsed_ms, 0))));
}

function queues() {
  for (const tag of prior ? ['projects', 'small-projects'] : ['fair', 'small-projects', 'sparse']) {
    const report = read(tag);
    if (lifecycle) verifyLifecycleQueues(report, tag);
    const cases = report.records;
    const sparse = tag === 'sparse';
    const extraArm = dispatch && (sparse || tag === 'fair');
    const group = extraArm ? [baseline, previous, candidate] : releases;
    const expectedRuns = (name === 'tuned' || lifecycle) && (sparse || tag === 'fair') ? 6 : tag === 'fair' ? 9 : 3;
    assert.equal(cases.length, expectedRuns * group.length);
    for (const sha of group) assert.equal(split(cases, sha).length, expectedRuns);
    assert.equal(new Set(cases.map((r) => r.producer.checksum)).size, 1);
    for (const { consumer } of cases) {
      assert.equal(consumer.jobs.filter((j) => j.status === 'cancelled').length, sparse ? 0 : 1);
      assert.equal(consumer.jobs.filter((j) => j.status === 'succeeded' && j.published).length, sparse ? 20 : 63);
      assert.ok(consumer.jobs.every((j) => j.attempts === 1));
    }
    if (lifecycle) lifecycleDetails(cases, tag);
    const arms = releases.map((sha) => split(cases, sha).flatMap((x) => x.consumer.jobs));
    for (const size of sparse ? [null] : [true, false]) {
      const groups = arms.map((group) => group.filter((j) => j.published && (sparse || size === j.short)));
      for (const field of ['queue_ms', 'execution_ms'])
        compare(
          tag + (sparse ? '' : size ? '/short' : '/long') + '/' + field,
          ...groups.map((list) => list.map((j) => j[field])),
        );
    }
    compare(
      tag + '/short/queue + execution',
      ...arms.map((group) => group.filter((j) => j.short && j.published).map((j) => j.queue_ms + j.execution_ms)),
    );
    if (!sparse)
      compare(
        tag + '/cancel→next',
        ...arms.map((group) => group.filter((j) => j.status === 'cancelled').map((j) => j.next_ms)),
      );
  }
}
function recovery() {
  const report = read('recovery');
  assert.equal(report.sha, candidate);
  for (const group of [report.shared_subscribers_and_process_loss, report.limited_recovery].filter(Boolean)) {
    const losses = group.flat().filter((e) => e.sigkill);
    assert.equal(losses.length, 3);
    assert.ok(losses.every((e) => e.unknown && e.submissions === 1 && e.publications === 1));
    const revoked = group.flat().filter((e) => e.revoked);
    assert.equal(revoked.length, 6);
    assert.ok(revoked.every((e) => e.revoked === 1 && e.continued === 23));
    console.log('SIGKILL → terminal (ms)', pair(losses.map((e) => e.recovery_ms)));
  }
  assert.ok(
    report.limited_full_tests.every(
      (r) => r.passed === (name === 'tuned' ? 15 : 14) && !r.failed && !r.skipped && r.peak_rss_bytes.sum_peak <= 2 ** 30,
    ),
  );
}

function profile() {
  const { samples, page_trials: trials, sha } = read('search-profile');
  assert.equal(sha, candidate);
  assert.equal(samples[0].corpus, read('mixed-fixed').fixture.corpus_sha256);
  assert.equal(trials.length, 36);
  for (const mode of ['plain', 'miss', 'hit']) {
    const rows = trials.filter((trial) => trial.mode === mode);
    assert.equal(new Set(rows.map((r) => r.repeat)).size, 12);
    console.log(mode + ' SQL ms', rows.length, pair(rows.map((r) => r.sql_ms)));
  }
  const { records } = read('search-traces');
  const arms = releases.map((version) => {
    const runs = split(records, version);
    assert.equal(runs.length, 3);
    const handlers = runs.flatMap((r) => r.server.search_profile);
    assert.equal(handlers.length, 120);
    for (const { calls } of handlers) {
      assert.ok(calls.every((v) => v.total_ms >= v.pool_ms && v.pool_ms >= 0));
      assert.equal(calls.filter((v) => v.phase === 'scope').length, 2);
      assert.equal(calls.filter((v) => v.phase === 'annotations').length, 1);
    }
    return handlers;
  });
  compare('search/handler', ...arms.map((a) => a.map((v) => v.handler_ms)));
  for (const kind of ['scope', 'annotations', 'project_notes']) {
    compare(
      'search/' + kind,
      ...arms.map((a) => a.flatMap((v) => v.calls.filter((q) => q.phase === kind).map((q) => q.total_ms))),
    );
  }
}

function session() {
  const { records } = read('session');
  const arms = releases.map((sha) => split(records, sha));
  for (const reader of [true, false]) {
    const lookups = arms.map((runs, side) => {
      assert.equal(runs.length, dispatch ? 1 : 3);
      return runs.flatMap(({ server }) => {
        const costs = server.session_cost.filter((v) => v.reader === reader);
        const auth = costs.filter((v) => v.lookup);
        const updates = costs.filter((v) => !v.lookup);
        assert.equal(auth.length, reader ? 160 : 120);
        assert.ok(auth.every((v) => v.rows === 1));
        assert.ok(updates.every((v) => v.rows === 0));
        assert.equal(updates.length, side && !dispatch ? 0 : auth.length);
        return auth.map((v) => v.ms);
      });
    });
    const key = reader ? 'session/reading' : 'session/upload';
    compare(key, ...lookups);
    for (const [i, runs] of arms.entries()) {
      const writes = runs.flatMap(({ server }) =>
        server.session_cost.filter((v) => v.reader === reader && !v.lookup).map((v) => v.ms),
      );
      console.log(key + '/empty-updates', releases[i].slice(0, 7), writes.length, writes.length ? pair(writes) : '');
    }
  }
}

function stamps() {
  const { sha, corpus, records } = read('stamps');
  assert.equal(sha, candidate);
  assert.equal(corpus, read('search-profile').samples[0].corpus);
  assert.equal(records.length, 48);
  const times = ['json', 'binary'].map((encoding) => {
    const rows = records.filter((v) => v.encoding === encoding);
    assert.equal(rows.length, 24);
    assert.ok(rows.every((v, i) => v.repeat === i && v.reads === 0 && v.hits > 0));
    return rows.map((v) => v.ms);
  });
  compare('stamp/JSON→binary', ...times);
}

function schedule() {
  const { sha, records } = read('schedule');
  assert.equal(sha, candidate);
  assert.equal(records.length, 18);
  const modes = ['immediate', 'poll', 'coalesce'];
  const samples = modes.map((mode) => {
    const rows = records.filter(({ server }) => server.schedule.mode === mode);
    assert.equal(rows.length, 6);
    return rows.flatMap(({ client, server }) => {
      assert.equal(client.samples.length, 160);
      assert.equal(server.attempts.length, 360);
      assert.ok(server.attempts.every((v) => v.status === 'succeeded'));
      assert.ok(server.schedule.hints > 0);
      assert.equal(server.schedule.wakes === 0, mode === 'poll');
      return client.samples;
    });
  });
  for (const kind of ['search', 'blocks', 'position', 'note']) {
    for (const [start, end] of [[0, 10000], [0, 1000], [1000, 10000]]) {
      const series = samples.map((rows) =>
        rows.filter((v) => v.kind === kind && v.scheduled >= start && v.scheduled < end).map((v) => v.ms),
      );
      for (const i of [1, 2]) compare(['immediate→' + modes[i], kind, start + '-' + end].join('/'), series[0], series[i], 'schedule');
    }
  }
}

function terms() {
  const { sha, records } = read('terms');
  assert.equal(sha, candidate);
  assert.deepEqual(records.map((v) => v.heap), [192, 512]);
  for (const batch of records) {
    assert.equal(batch.records.length, 36);
    for (const kind of ['long', 'cjk']) {
      const rows = batch.records.filter((v) => v.kind === kind);
      assert.equal(new Set(rows.map((v) => v.output)).size, 1);
      assert.ok(rows.every((v) => v.blocks === 1000));
      const series = ['legacy', 'iterator', 'once'].map((mode) => rows.filter((v) => v.mode === mode).map((v) => v.ms));
      assert.ok(series.every((s) => s.length === 6));
      compare(['terms', batch.heap, kind, 'iterator'].join('/'), series[0], series[1]);
      compare(['terms', batch.heap, kind, 'once'].join('/'), series[0], series[2]);
    }
  }
}

function memory() {
  const { records } = read('memory');
  assert.equal(records.length, 18);
  assert.equal(new Set(records.map(({ producer }) => producer.checksum)).size, 1);
  for (const [compiled, heap] of [[false, 192], [true, 192], [true, 256]]) {
    const label = (compiled ? 'compiled/' : 'tsx/') + heap;
    const arms = releases.map((sha) => {
      const runs = split(records, sha).filter(
        (r) => r.consumer.compiled === compiled && r.limits.old_space_mib === heap,
      );
      assert.equal(runs.length, 3);
      for (const { consumer, producer, limits } of runs) {
        assert.equal(limits.affinity, 0);
        assert.ok(limits.sum_peak <= 1024 ** 3 && limits.verified_samples > 0);
        assert.equal(producer.attempts.length, 64);
        assert.equal(consumer.jobs.length, 64);
        assert.equal(consumer.jobs.filter((j) => j.status === 'cancelled' && !j.published).length, 1);
        assert.equal(consumer.jobs.filter((j) => j.status === 'succeeded' && j.published).length, 63);
        assert.ok(consumer.jobs.every((j) => j.attempts === 1 && j.attempt_status === j.status));
      }
      return runs.map((v) => v.consumer);
    });
    compare(label + '/elapsed', ...arms.map((a) => a.map((v) => v.elapsed_ms)));
    compare(label + '/GC', ...arms.map((a) => a.map((v) => v.memory.total_gc_ms)));
    compare(label + '/major', ...arms.map((a) => a.map((v) => v.memory.major_collections)));
    compare(
      label + '/short',
      ...arms.map((a) => a.flatMap((v) => v.jobs.filter((j) => j.short).map((j) => j.queue_ms))),
    );
  }
}

function processors() {
  const series = read('processors');
  assert.equal(series.length, 6);
  assert.equal(new Set(series.map((r) => r.report.worker_sha256)).size, 1);
  if (name === 'tuned') {
    const fixedRun = read('mixed-fixed');
    assert.equal(fixedRun.application_sha, candidate);
    assert.equal(fixedRun.baseline_sha, baseline);
    const worker = fixedRun.files['processing-worker'];
    assert.match(worker, /^[0-9a-f]{64}$/);
    assert.equal(series[0].report.worker_sha256, worker);
  }
  const inputs = new Set();
  for (const operation of ['split', 'index-preparation']) {
    const hashes = new Set();
    for (const mode of ['baseline-ts', 'optimized-ts', 'rust']) {
      const arms = releases.map((sha) =>
        split(series, sha).map((entry) => {
          const row = entry.report.results.find((v) => v.mode === mode && v.operation === operation);
          assert.equal(row.summary.failures, 0);
          assert.equal(row.warm.times_ms.length, 20);
          assert.equal(row.process_cold.length, 5);
          for (const run of [row.warm, ...row.process_cold]) {
            assert.equal(run.input_utf16_units, 947712);
            inputs.add(run.input_sha256);
            hashes.add(run.output_sha256);
          }
          return row;
        }),
      );
      for (const rows of arms) assert.equal(rows.length, 3);
      compare(operation + '/' + mode + '/warm', ...arms.map((rows) => rows.flatMap((r) => r.warm.times_ms)));
      compare(
        operation + '/' + mode + '/process-cold',
        ...arms.map((rows) => rows.flatMap((r) => r.process_cold.map((c) => c.process_elapsed_ms))),
      );
    }
    assert.equal(hashes.size, 1, operation + ' output mismatch');
  }
  assert.equal(inputs.size, 1);
}

function browser() {
  const { records, web_entry_sha256: entry, measurement_script_sha256: script } = read('browser');
  assert.match(entry, /^[0-9a-f]{64}$/);
  assert.equal(script, read('capacity').measurement_script_sha256);
  const groups = releases.map((sha) => split(records, sha));
  for (const group of groups) {
    assert.equal(group.length, 12);
    for (const { server, client } of group) {
      assert.ok(server.background && server.browser && server.compiled);
      assert.equal(server.attempts.length, 360);
      assert.ok(server.attempts.every((j) => j.status === 'succeeded'));
      assert.equal(server.publication_ms.length, 120);
      assert.equal(client.navigation_ms.length, 4);
      assert.equal(client.stages.length, 4);
      const stages = client.stages.concat(client.navigation_ms);
      assert.deepEqual(stages, stages.toSorted((a, b) => a - b));
      assert.ok(client.phases.resources.search.length);
    }
  }
  for (const [index, name] of ['open', 'shelf', 'refresh', 'back'].entries()) {
    compare('browser-repeat/' + name,
      ...groups.map((g) => g.map((row) => row.client.navigation_ms[index])), 'ts');
  }
}
function idle() {
  const { records } = read('idle');
  assert.equal(records.length, 48);
  for (const compiled of [false, true]) {
    const groups = releases.map((sha) => split(records, sha).filter((r) => !!r.server.compiled === compiled));
    for (const group of groups) {
      assert.equal(group.length, 12);
      for (const { server, client } of group) {
        assert.ok(!server.background && !server.browser);
        assert.equal(server.publication_ms.length + server.attempts.length, 0);
        assert.equal(client.samples.length, 160);
      }
    }
    for (const kind of ['search', 'blocks', 'position', 'note']) {
      const values = groups.map((group) => group.flatMap(({ client }) => {
        const samples = client.samples.filter((r) => r.kind === kind);
        const slots = samples.map((x) => x.scheduled).toSorted((a, b) => a - b);
        assert.deepEqual(slots, Array.from({ length: 40 }, (_, i) => i * 250));
        return samples.map((r) => r.ms);
      }));
      compare('idle-repeat/' + (compiled ? 'compiled/' : 'source/') + kind, ...values, 'ts');
    }
  }
}
function capacity() {
  const { records, measurement_script_sha256: script } = read('capacity');
  assert.match(script, /^[0-9a-f]{64}$/);
  assert.equal(records.length, 24);
  const arms = releases.map((sha) => [1, 2].map((count) => {
    const group = split(records, sha).filter((r) => r.server.workers === count);
    assert.equal(group.length, 6);
    const readings = ['search', 'blocks', 'position', 'note'];
    for (const { client, server } of group) {
      assert.ok(server.compiled && server.background && !server.browser);
      assert.equal(server.read_interval_ms, 250);
      assert.equal(server.upload_interval_ms, 150);
      assert.equal(server.publication_ms.length, 120);
      assert.equal(server.attempts.length, 360);
      assert.ok(server.attempts.every((j) => j.status === 'succeeded'));
      assert.equal(client.samples.length, 160);
      assert.deepEqual(client.uploads.map((u) => u.scheduled), Array.from({ length: 120 }, (_, i) => i * 150));
      for (const kind of readings) {
        const slots = client.samples.filter((x) => x.kind === kind).map((x) => x.scheduled);
        assert.deepEqual(slots.toSorted((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i * 250));
      }
    }
    const times = Object.fromEntries(readings.map((kind) => [kind,
      group.flatMap(({ client }) => client.samples.filter((r) => r.kind === kind).map((r) => r.ms)),
    ]));
    const rate = group.length * 120000 / group.reduce((sum, row) => sum + row.server.elapsed_ms, 0);
    console.log('capacity', sha.slice(0, 7), count, 'files/s', rate.toFixed(3));
    return { ...times, uploads: group.flatMap(({ client }) => client.uploads.map((u) => u.ms)) };
  }));
  for (const a of [0, 1]) {
    const left = arms[0][a], right = arms[1][a];
    for (const key of Object.keys(left)) {
      compare('capacity/' + (a + 1) + '/' + key, left[key], right[key], key === 'uploads' ? undefined : 'ts');
    }
  }
  for (const [index, [one, two]] of arms.entries()) {
    const label = index === 0 ? 'baseline' : 'candidate';
    for (const key of Object.keys(one)) {
      compare(label + '/1→2/' + key, one[key], two[key], key === 'uploads' ? undefined : 'workers');
    }
  }
}
// The fixture is fixed-width UTF-16 text encoded as UTF-8. Pin the ordered list
// of file hashes as well as its endpoints for the historical 100-file checks.
const scaleFixtures = {
  100: {
    first: 'dc56417bae9f6d1b7e55fcc32b4cec782dbc688289a4083a19d10bd93a956e51',
    last: 'f32cdbb869d4fcfe328c1fef38fc9dab106fcac304641bd355c555c5e1c5395f',
    ordered_file_hash_list: '9fb0d7ae5f4458268274982d22b287949372df52b6e01c9f3cc24cab1f286373',
  },
};
const completion = 'all_parse_structure_lexical_complete';
const scaleModes = ['legacy', 'rust'];
function scaleStats(stats, count) {
  assert.equal(stats.samples, count);
  const values = [stats.min, stats.median, stats.p95, stats.max];
  assert.ok(values.every((v, i) => Number.isFinite(v) && v >= (values[i - 1] ?? 0)));
}
function scaleRun(report, sha, proc, files) {
  assert.equal(report.kind, 'actual-durable-import-pipeline-scale');
  // Each report comes from an independent --repeats 1 invocation.
  assert.equal(report.full_scale, false);
  assert.equal(report.repetitions, 1);
  assert.equal(report.runs.length, 1);
  const [run] = report.runs;
  assert.equal(run.repetition, 1);
  assert.equal(run.application_sha, sha);
  assert.equal(run.status, 'passed');
  for (const entry of [report, run]) {
    assert.equal(entry.files, files);
    assert.equal(entry.blocks_per_file, 100);
  }
  assert.equal(run.bytes_per_file, 110600);
  assert.equal(run.total_input_bytes, files * run.bytes_per_file);
  assert.deepEqual(run.fixture_sha256, scaleFixtures[files]);
  assert.deepEqual(report.used_modules, ['file', 'text', 'structure']);
  assert.deepEqual(report.unused_modules, ['epub', 'pdf_text']);
  for (const key of report.used_modules) assert.equal(report.processors[key], proc);
  if (proc === 'legacy') assert.equal(report.worker_sha256, null);
  else assert.match(report.worker_sha256, /^[0-9a-f]{64}$/);
  const sources = report.source_file_sha256;
  assert.equal(sources['scripts/benchmark-import-scale.ts'], '9b0882e5cd6c6683b1c34250a60bb97b72769b6426640e506642229cbaf0dd4e');
  for (const file of ['uploads/store', 'research/worker', 'research/indexer', 'research/enrichment', 'research/parsers', 'research/text']) {
    assert.match(sources['server/' + file + '.ts'], /^[0-9a-f]{64}$/);
  }

  const total = run.totals;
  for (const key of ['documents', 'revisions', 'completed_uploads', 'structures', 'lexical_indexes']) assert.equal(total[key], files);
  for (const key of ['source_blocks', 'lexical_blocks']) assert.equal(total[key], files * 100);
  assert.ok(total.reserved_bytes === 0 || total.reserved_bytes === '0');
  assert.equal(total.paid_or_other_jobs, 0);
  assert.ok(Number.isInteger(total.interrupted_attempts) && total.interrupted_attempts > 0);
  assert.ok(run.checks.includes('All originals rehashed; every index fingerprint and all source IDs checked'));
  assert.deepEqual(run.jobs, [
    { kind: 'index_enrichment', status: 'succeeded', count: files * 2 },
    { kind: 'parse', status: 'succeeded', count: files },
  ]);
  assert.equal(run.failure.unexpected_upload_failures, 0);
  assert.equal(run.failure.retried_cancelled_uploads, 1);
  assert.equal(run.failure.injected_chunk_hash_rejections, 1);
  assert.equal(run.graceful_worker_restart, true);
  assert.equal(run.max_observed.running_batch_jobs, 1);
  assert.ok([0, 1, 2].includes(run.max_observed.active_uploads));
  assert.ok(Number.isInteger(run.max_observed.queued_jobs) && run.max_observed.queued_jobs >= 0);
  scaleStats(run.upload_latency, files);
  for (const stage of ['parse', 'structure', 'lexical']) scaleStats(run.job_latency[stage], files);

  const t = run.timings_ms;
  const tree = run.application_process_tree;
  assert.equal(tree.sampling_interval_ms, 20);
  assert.ok(Number.isInteger(tree.samples) && tree.samples > 0);
  assert.ok(Number.isInteger(tree.observed_processes) && tree.observed_processes > 0);
  for (const value of [tree.read_bytes, tree.write_bytes]) assert.ok(Number.isFinite(value) && value >= 0);
  for (const value of [
    tree.cpu_ms, tree.peak_rss_bytes, t.manifest, t.originals_saved, t[completion], t.graceful_worker_restart,
    t.post_run_upload_cleanup, run.fault_handling_ms.cancelled_upload_retry_ms, run.fault_handling_ms.rejected_chunk_ms,
  ]) assert.ok(Number.isFinite(value) && value > 0);
  assert.ok(t.manifest <= t.originals_saved && t.originals_saved <= t[completion]);
  const observed = t.all_source_indexes_observed;
  assert.ok(observed === null || (Number.isFinite(observed) && observed > 0));
  for (const [key, value] of [['elapsed_ms', t[completion]], ['application_peak_rss_bytes', tree.peak_rss_bytes]]) {
    assert.deepEqual(report.summary[key], { samples: 1, min: value, median: value, p95: value, max: value });
  }
  return run;
}
function scaleEnvironment(report) {
  const { node, cpu, logical_cpus, visible_memory_bytes, cgroup, runs: [{ postgres }] } = report;
  for (const value of [node, cpu, postgres]) assert.ok(typeof value === 'string' && value.trim());
  assert.match(cgroup.cpu_max, /^(max|[0-9]+) [0-9]+$/);
  assert.match(cgroup.memory_max, /^(max|[0-9]+)$/);
  for (const v of [logical_cpus, visible_memory_bytes]) assert.ok(Number.isSafeInteger(v) && v > 0);
  return { node, cpu, logical_cpus, visible_memory_bytes, cgroup, postgres };
}
function historicalScale(history) {
  // These are distinct 100-file, one-repetition paired checks. Neither is a tuned run.
  assert.equal(history.length, 2);
  for (const [index, pair] of history.entries()) {
    const sha = [main, 'f65638c2f5943d41bd92cde31617e1130d40290b'][index];
    assert.equal(pair.kind, 'paired-durable-import-pipeline-scale');
    assert.equal(pair.files, 100);
    assert.equal(pair.full_scale, false);
    assert.equal(pair.repetitions_per_arm, 1);
    assert.deepEqual(pair.arm_order, scaleModes);
    assert.equal(pair.reports.length, 2);
    const times = pair.reports.map((report, i) => {
      const run = scaleRun(report, sha, scaleModes[i], 100);
      assert.deepEqual(scaleEnvironment(report), scaleEnvironment(pair.reports[0]));
      assert.deepEqual(report.source_file_sha256, pair.reports[0].source_file_sha256);
      return fixed(run.timings_ms[completion]);
    });
    console.log('历史校验 100 文件', sha, '每侧 n=1，TS / Rust 完成时间 (ms)', times.join(' / '));
  }
}
function scale() {
  const data = JSON.parse(readFileSync(new URL('import-scale.json', directory), 'utf8'));
  assert.deepEqual(Object.keys(data), ['compare_100']);
  console.log('历史规模校验，两个提交各自配对。每种处理器一次，不计入调优版的前台门槛。');
  historicalScale(data.compare_100);
}
const checks = lifecycle ? { queues } : integrated
  ? { reading }
  : {
      reading, mixed, observers, queues, recovery,
      ...(!prior ? {
        profile, session, memory, processors, terms,
        ...(dispatch ? { stamps, schedule } : { compiled: () => reading('compiled'), idle, capacity, browser, scale }),
      } : {}),
    };
const args = argumentsList.filter((k) => !flags.includes(k));
if (args.length !== 1 || args[0] !== 'scale') {
  console.log('基线 = ' + baseline + '\n候选 = ' + candidate);
  console.log('场景\t每侧 n\t基线 P50 / P95\t候选 P50 / P95\tP95 变化\t门槛');
}
for (const section of args.length ? args : Object.keys(checks)) {
  assert.ok(Object.hasOwn(checks, section), 'Unknown section ' + section);
  checks[section]();
}
if (enforce.length) {
  assert.ok(enforcedMetrics, 'No applicable foreground comparison in the selected sections.');
  console.log(enforce[0], '超过门槛的前台 P95', regressions, '/', enforcedMetrics);
  if (regressions) process.exitCode = 2;
}
