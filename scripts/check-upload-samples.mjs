#!/usr/bin/env node
// Node 22+. Run from any directory after installing this file in scripts/.
// node scripts/check-upload-samples.mjs [profile|check|repeat|confirm ...] [--enforce-ts]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const baseline = 'c1a9360752fca8a096d10a9dcf28b7240635b0e2';
const fenced = '8d8d417d1ddb7d8b3e2d704d0513ae3244da4232';
const ingress = '20daa2457e752f492947fab21fda755a0c77c714';
const commits = { a: baseline, k: fenced, p: fenced, l: ingress, n: 'e4bd25614a9a013a5d0c48898f6bea5d72dbc915' };
const panels = {
  profile: 'a1 k1 p1 p2 k2 a2 k3 a3 p3 p4 a4 k4 k5 p5 a5 a6 p6 k6',
  check: 'k1 l1 l2 k2 k3 l3 l4 k4 k5 l5 l6 k6',
  repeat: 'a1 l1 l2 a2 a3 l3 l4 a4 a5 l5 l6 a6',
  confirm: 'a1 n1 n2 a2 a3 n3 n4 a4 a5 n5 n6 a6',
};
const tools = {
  'benchmark-limited.mjs': '333f3bce9aee57dce5dfc1d6f10087d4ae4e82b1188ac9a2ad7acaacb3cb3d18',
  'benchmark-project-fairness.mjs': '0b95494e3a4c7f4049c5756a48c54c5220301c00e89f8ed1eaacf09afa4588bd',
  'benchmark-upload-profile.mjs': 'd835e22d49fd3f3811070cf563a0170f459188e12d198355b6f1ac63795bb1c6',
  'benchmark-reading-profile.mjs': '57f0bf4ae115074663399bb66979a5a11c5041e51acfe772911e8ec2702acf7a',
};
const checksum = 'e7d4d11fd405f33377f0988e2852321e904666b3f2e29edc735c3602a950a3eb';
const schedule = [
  ...Array.from({ length: 40 }, (_, i) => ({ at: i * 200, short: false })),
  ...Array.from({ length: 24 }, (_, i) => ({ at: 80 + i * 333, short: true })),
].sort((a, b) => a.at - b.at);
const mib = 1024 ** 2;
const positive = n => Number.isFinite(n) && n > 0;
const nonnegative = n => Number.isFinite(n) && n >= 0;
const count = n => Number.isSafeInteger(n) && n >= 0;
const sum = xs => xs.reduce((s, x) => s + x, 0);
const rank = (xs, p) => xs.toSorted((a, b) => a - b)[Math.ceil(xs.length * p) - 1];
const fixed = n => n.toFixed(2);
function pair(xs) {
  assert.ok(xs.length && xs.every(Number.isFinite));
  return xs.length === 1 ? fixed(xs[0]) : [0.5, 0.95].map(p => fixed(rank(xs, p))).join(' / ');
}

function verifyLimits(s, r) {
  assert.equal(s.compiled, true);
  assert.equal(r.affinity, 0);
  assert.equal(r.old_space_mib, 256);
  assert.equal(r.node_data_limit_mib, 4096);
  assert.equal(r.postgres_data_limit_mib, 192);
  assert.ok(count(r.samples) && count(r.verified_samples) && r.verified_samples > 0 && 10 * r.verified_samples <= r.samples);
  for (const n of [r.application, r.database, r.sum_peak, r.observed_app_data, r.observed_pg_data, s.peak]) {
    assert.ok(count(n) && n > 0);
  }
  assert.ok(r.observed_app_data <= r.node_data_limit_mib * mib);
  assert.ok(r.observed_pg_data <= r.postgres_data_limit_mib * mib);
  assert.ok(r.sum_peak >= Math.max(r.application, r.database) && r.sum_peak <= r.application + r.database);
  assert.ok(r.sum_peak <= 1024 * mib);
  assert.ok(count(s.waiting) && positive(s.loop_p95) && positive(s.cpu.user) && nonnegative(s.cpu.system));
  const m = s.memory;
  assert.ok(positive(m.start_used) && m.start_used <= m.peak_used && m.peak_used <= m.heap_limit);
  assert.ok(positive(m.heap_limit) && count(m.major_collections));
  assert.ok([m.major_ms, m.max_gc_ms, m.total_gc_ms].every(nonnegative));
  assert.ok(Math.max(m.major_ms, m.max_gc_ms) <= m.total_gc_ms);
}

function verifyProfile(s, arm, instrumented) {
  if (!instrumented) {
    assert.ok(!Object.hasOwn(s, 'uploads') && !Object.hasOwn(s, 'hints'), 'Repeat must run without upload instrumentation');
    return;
  }
  if (arm === 'p') {
    assert.equal(s.hints.mode, 'poll');
    assert.equal(s.hints.hints, schedule.length);
    assert.equal(s.hints.wakes, 0);
    assert.ok(positive(s.hints.first_hint_ms));
    assert.equal(s.hints.first_wake_ms, null);
  } else assert.equal(s.hints, null);
  assert.equal(s.uploads.length, schedule.length);
  const phases = arm === 'l' ? ['enqueue', 'document'] : ['project', 'actor', 'document', 'revision', 'enqueue', 'document'];
  for (const [i, row] of s.uploads.entries()) {
    assert.equal(row.order, i);
    assert.ok(positive(row.handler_ms) && nonnegative(row.tx_pool_ms) && positive(row.tx_ms));
    assert.deepEqual(row.calls.map(call => call.phase), phases);
    for (const c of row.calls) assert.ok(nonnegative(c.pool_ms) && nonnegative(c.total_ms) && c.pool_ms <= c.total_ms);
    // These sequential spans are rounded separately to 0.001 ms.
    assert.ok(sum(row.calls.map(c => c.total_ms)) + row.tx_pool_ms + row.tx_ms <= row.handler_ms + 0.01);
  }
}

function verifyRun({ sha, label, client, server: s, limits }, instrumented) {
  const arm = label[0];
  assert.match(commits[arm], /^[0-9a-f]{40}$/, 'Pin the measured application SHA for ' + arm);
  assert.equal(sha, commits[arm]);
  verifyLimits(s, limits);
  verifyProfile(s, arm, instrumented);
  assert.equal(client.checksum, checksum);
  assert.equal(client.attempts.length, schedule.length);
  assert.ok(positive(s.elapsed_ms) && s.elapsed_ms <= 180_000);
  assert.ok(positive(s.cancel_http_ms) && s.cancel_http_ms <= 10_000);
  for (const [i, a] of client.attempts.entries()) {
    const { at, short } = schedule[i];
    assert.equal(a.at, at);
    assert.equal(a.short, short);
    // The file ordinal occurs once in every block. A two-digit ordinal adds
    // one UTF-8 byte to each of two short or 200 long blocks.
    assert.equal(a.bytes, (short ? 96 : 261890) + (i >= 10 ? (short ? 2 : 200) : 0));
    assert.ok(nonnegative(a.sent) && positive(a.duration) && a.duration <= 30_000);
    // The workload uses integer timers and records timestamps rounded to 0.01 ms.
    assert.ok(a.sent >= at - 2.01 && a.sent + a.duration <= s.elapsed_ms + 0.02);
  }
  assert.equal(s.jobs.length, schedule.length);
  assert.equal(s.jobs.filter(j => j.short).length, 24);
  assert.equal(s.jobs.filter(j => j.published).length, 63);
  for (const [i, j] of s.jobs.entries()) {
    assert.equal(typeof j.short, 'boolean');
    assert.equal(j.attempts, 1);
    assert.equal(j.attempt_status, j.status);
    assert.ok(['succeeded', 'cancelled'].includes(j.status));
    assert.equal(j.published, j.status === 'succeeded');
    assert.ok(nonnegative(j.queue_ms) && positive(j.execution_ms));
    assert.ok(j.queue_ms + j.execution_ms <= s.elapsed_ms + 0.02);
    if (i + 1 === s.jobs.length) assert.equal(j.next_ms, null);
    else assert.ok(nonnegative(j.next_ms));
    if (j.status === 'cancelled') assert.ok(!j.short && j.next_ms !== null);
  }
}

function metrics(runs, instrumented) {
  const uploads = runs.flatMap(r => r.client.attempts);
  const jobs = runs.flatMap(r => r.server.jobs);
  const success = jobs.filter(j => j.published);
  const metrics = {
    '上传 HTTP': uploads.map(a => a.duration),
    '首秒 HTTP': uploads.filter(a => a.at < 1000).map(a => a.duration),
    '后续 HTTP': uploads.filter(a => a.at >= 1000).map(a => a.duration),
    '派发迟滞': uploads.map(a => Math.max(0, a.sent - a.at)),
    '计划至响应': uploads.map(a => a.sent + a.duration - a.at),
    '短作业排队': success.filter(j => j.short).map(j => j.queue_ms),
    '长作业排队': success.filter(j => !j.short).map(j => j.queue_ms),
    '短作业执行': success.filter(j => j.short).map(j => j.execution_ms),
    '长作业执行': success.filter(j => !j.short).map(j => j.execution_ms),
    '取消 HTTP': runs.map(r => r.server.cancel_http_ms),
    '取消结束至再领取': jobs.filter(j => !j.published).map(j => j.next_ms),
    '逐轮完成数/s': runs.map(r => 63000 / r.server.elapsed_ms),
    '应用和 PG 峰值 RSS MiB': runs.map(r => r.limits.sum_peak / mib),
    '服务峰值 RSS MiB': runs.map(r => r.server.peak / mib),
    '连接池等待人数峰值': runs.map(r => r.server.waiting),
    '逐轮事件循环 P95': runs.map(r => r.server.loop_p95),
    '服务 CPU': runs.map(r => (r.server.cpu.user + r.server.cpu.system) / 1000),
  };
  if (instrumented) {
    const spans = runs.flatMap(r => r.server.uploads.map(row => {
      // Account through enqueue, excluding the initial project check and final
      // response read. For L only the enqueue remains outside the write transaction.
      const calls = row.calls.slice(row.calls[0].phase === 'project' ? 1 : 0, -1);
      return { at: r.client.attempts[row.order].at, row, sql: sum(calls.map(c => c.total_ms)), pool: sum(calls.map(c => c.pool_ms)) };
    }));
    for (const [label, rows] of [['全部', spans], ['首秒', spans.filter(v => v.at < 1000)], ['后续', spans.filter(v => v.at >= 1000)]]) {
      metrics[label + '/处理时长'] = rows.map(v => v.row.handler_ms);
      metrics[label + '/等写事务连接'] = rows.map(v => v.row.tx_pool_ms);
      metrics[label + '/持有写事务连接'] = rows.map(v => v.row.tx_ms);
      metrics[label + '/入队 SQL'] = rows.map(v => v.sql);
      metrics[label + '/入队 SQL 取连接'] = rows.map(v => v.pool);
    }
  }
  return metrics;
}

function reportPanel(panel, enforce) {
  const file = 'upload-' + panel + '.json';
  const report = JSON.parse(readFileSync(new URL('../docs/backend-benchmarks/' + file, import.meta.url), 'utf8'));
  const instrumented = panel === 'profile' || panel === 'check';
  const expected = !instrumented ? {
    ...tools,
    'benchmark-project-fairness.mjs': 'f42c07ccb8d76fb0d052f027ed338250036d472a4e0aa219f7c916686ba1048b',
  } : tools;
  assert.deepEqual(report.tools, expected, file + ' / tools');
  if (!instrumented) {
    for (const { server: { attempt_audit: audit } } of report.runs) {
      assert.ok(Number.isInteger(audit.rechecks) && audit.rechecks >= 0 && nonnegative(audit.elapsed_ms));
    }
    console.log('完成计时后的核对重查次数', report.runs.map(r => r.server.attempt_audit.rechecks).join(', '));
  }
  if (panel === 'repeat') {
    const partial = JSON.parse(readFileSync(new URL('../docs/backend-benchmarks/upload-interrupted.json', import.meta.url), 'utf8'));
    assert.deepEqual(partial.tools, tools);
    assert.deepEqual(partial.runs.map(r => r.label), ['a1', 'l1', 'l2', 'a2']);
    for (const row of partial.runs.slice(0, 3)) verifyRun(row, false);
    assert.equal(partial.runs[3].sha, baseline);
    assert.equal(partial.runs[3].client.attempts.length, 64);
    assert.equal(partial.runs[3].client.checksum, report.runs[0].client.checksum);
    assert.equal(partial.audit.harness_failed, 1);
    assert.equal(partial.audit.reported_job, 'succeeded');
    assert.equal(partial.audit.observed_attempt, 'running');
    const final = partial.audit.after_shutdown;
    assert.equal(final.succeeded, 63);
    assert.equal(final.successfully_closed, 63);
    assert.equal(final.published, 63);
    assert.equal(final.cancelled, 1);
    assert.equal(final.matched_cancellations, 1);
    assert.equal(final.max_attempts, 1);
    console.log('先导组 3 轮完成、1 次状态断言失败，单列，整组重跑。');
  }
  const labels = panels[panel].split(' ');
  assert.deepEqual(report.runs.map(r => r.label), labels);
  for (const row of report.runs) {
    try { verifyRun(row, instrumented); }
    catch (error) { throw new Error(file + ' / ' + row.label, { cause: error }); }
  }
  const p95 = {};
  console.log('\n' + file, instrumented ? '插桩诊断' : '无上传插桩', '每轮 64 次提交，63 次发布，1 次取消，0 次重试');
  console.log('单位为 ms，另标单位除外。首秒按计划时刻划分。每格为 P50 / P95，单样本只显示一次。');
  for (const arm of new Set(labels.map(label => label[0]))) {
    const runs = report.runs.filter(r => r.label[0] === arm).sort((a, b) => a.label.localeCompare(b.label));
    assert.equal(runs.length, 6);
    const pooled = metrics(runs, instrumented);
    const rounds = runs.map(r => metrics([r], instrumented));
    p95[arm] = rank(pooled['上传 HTTP'], 0.95);
    console.log(arm.toUpperCase(), commits[arm], arm === 'p' ? '仅轮询' : '', '汇总完成数/s',
      fixed(63000 * runs.length / sum(runs.map(r => r.server.elapsed_ms))), '合计 RSS 峰值 MiB',
      fixed(Math.max(...pooled['应用和 PG 峰值 RSS MiB'])));
    console.log(['指标', '总 n', '六轮合并', '每轮 n', ...runs.map(r => r.label)].join('\t'));
    for (const [metric, values] of Object.entries(pooled)) {
      console.log([metric, values.length, pair(values), rounds[0][metric].length, ...rounds.map(r => pair(r[metric]))].join('\t'));
    }
  }
  if (!instrumented) {
    const arm = panel === 'repeat' ? 'l' : 'n';
    const failed = p95[arm] > p95.a * 1.1;
    console.log('无插桩上传 HTTP P95，A → ' + arm.toUpperCase(), fixed(p95.a), '→', fixed(p95[arm]), 'ms',
      fixed(100 * (p95[arm] / p95.a - 1)) + '%', failed ? '超过 10%' : '未超过 10%');
    if (enforce && failed) process.exitCode = 2;
  }
}

const args = process.argv.slice(2);
const enforce = args.includes('--enforce-ts');
const selected = args.filter(arg => arg !== '--enforce-ts').map(arg => arg.replace(/^upload-/, '').replace(/\.json$/, ''));
const sections = selected.length ? selected : Object.keys(panels);
assert.equal(new Set(sections).size, sections.length, 'Duplicate upload report');
for (const section of sections) assert.ok(Object.hasOwn(panels, section), 'Choose profile, check, repeat or confirm');
for (const section of sections) reportPanel(section, enforce);
if (enforce && !sections.some(section => section === 'repeat' || section === 'confirm')) console.log('未选择 upload-repeat 或 upload-confirm，前台门槛未执行。');
