#!/usr/bin/env node
// Node 22+. This diagnostic does not replace the uninstrumented HTTP gate.
// node scripts/check-upload-clock.mjs [path/to/upload-clock.json]
// node scripts/check-upload-clock.mjs --history [path/to/backend-benchmarks/]
// node scripts/check-upload-clock.mjs --jsonl directory containing-harness-files
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const reports = fileURLToPath(new URL('../docs/backend-benchmarks/', import.meta.url));
const sha = '20daa2457e752f492947fab21fda755a0c77c714';
const baseline = 'c1a9360752fca8a096d10a9dcf28b7240635b0e2';
const fenced = '8d8d417d1ddb7d8b3e2d704d0513ae3244da4232';
const checksum = 'e7d4d11fd405f33377f0988e2852321e904666b3f2e29edc735c3602a950a3eb';
const tools = {
  'benchmark-limited.mjs': '333f3bce9aee57dce5dfc1d6f10087d4ae4e82b1188ac9a2ad7acaacb3cb3d18',
  'benchmark-project-fairness.mjs': 'f42c07ccb8d76fb0d052f027ed338250036d472a4e0aa219f7c916686ba1048b',
  'benchmark-upload-profile.mjs': 'd835e22d49fd3f3811070cf563a0170f459188e12d198355b6f1ac63795bb1c6',
  'benchmark-reading-profile.mjs': '57f0bf4ae115074663399bb66979a5a11c5041e51acfe772911e8ec2702acf7a',
};
const panels = {
  clock: 'l1 r1 r2 l2 l3 r3 r4 l4 l5 r5 r6 l6',
  repeat: 'a1 l1 l2 a2 a3 l3 l4 a4 a5 l5 l6 a6',
  profile: 'a1 k1 p1 p2 k2 a2 k3 a3 p3 p4 a4 k4 k5 p5 a5 a6 p6 k6',
  check: 'k1 l1 l2 k2 k3 l3 l4 k4 k5 l5 l6 k6',
};
const schedule = [
  ...Array.from({ length: 40 }, (_, i) => ({ at: 200 * i, short: false })),
  ...Array.from({ length: 24 }, (_, i) => ({ at: 80 + 333 * i, short: true })),
].sort((a, b) => a.at - b.at);
const positive = x => Number.isFinite(x) && x > 0;
const nonneg = x => Number.isFinite(x) && x >= 0;
const count = x => Number.isSafeInteger(x) && x >= 0;
const sum = xs => xs.reduce((s, x) => s + x, 0);
const sorted = xs => xs.toSorted((a, b) => a - b);
const q = (xs, p) => sorted(xs)[Math.ceil(xs.length * p) - 1];
const fixed = x => x.toFixed(2);
const pair = xs => [0.5, 0.95].map(p => fixed(q(xs, p))).join('/');
const mib = 1024 ** 2;

function verify({ label, client, server: s, limits: l, sha: commit }, panel) {
  const arm = label[0];
  assert.equal(commit, { a: baseline, k: fenced, p: fenced, l: sha, r: sha }[arm]);
  assert.equal(client.checksum, checksum);
  assert.equal(client.attempts.length, 64);
  assert.equal(s.compiled, true);
  assert.equal(l.affinity, 0);
  assert.equal(l.old_space_mib, 256);
  assert.equal(l.node_data_limit_mib, 4096);
  assert.equal(l.postgres_data_limit_mib, 192);
  assert.ok(count(l.samples) && count(l.verified_samples) && l.verified_samples > 0 && l.samples >= 10 * l.verified_samples);
  assert.ok([l.application, l.database, l.sum_peak, l.observed_app_data, l.observed_pg_data, s.peak].every(x => positive(x) && count(x)));
  assert.ok(l.sum_peak <= 1024 * mib && l.sum_peak >= Math.max(l.application, l.database) && l.sum_peak <= l.application + l.database);
  assert.ok(l.observed_app_data <= 4096 * mib && l.observed_pg_data <= 192 * mib);
  assert.ok(count(s.waiting) && positive(s.loop_p95) && positive(s.cpu.user) && nonneg(s.cpu.system));
  const m = s.memory;
  assert.ok(positive(m.start_used) && m.start_used <= m.peak_used && m.peak_used <= m.heap_limit && count(m.major_collections));
  assert.ok([m.major_ms, m.max_gc_ms, m.total_gc_ms].every(nonneg) && Math.max(m.max_gc_ms, m.major_ms) <= m.total_gc_ms);
  assert.ok(positive(s.elapsed_ms) && s.elapsed_ms <= 180000 && positive(s.cancel_http_ms) && s.cancel_http_ms <= 10000);
  if (panel === 'clock' || panel === 'repeat') {
    assert.ok(count(s.attempt_audit.rechecks) && nonneg(s.attempt_audit.elapsed_ms));
  } else assert.ok(!Object.hasOwn(s, 'attempt_audit'));
  if (panel === 'repeat') assert.ok(!Object.hasOwn(s, 'uploads') && !Object.hasOwn(s, 'hints'));
  else {
    if (arm === 'r' || arm === 'p') {
      const h = s.hints;
      assert.equal(h.mode, 'poll');
      assert.ok(h.hints === 64 && h.wakes === 0 && positive(h.first_hint_ms) && h.first_wake_ms === null);
    } else assert.equal(s.hints, null);
    assert.equal(s.uploads.length, 64);
    const phases = commit === sha ? ['enqueue', 'document'] : ['project', 'actor', 'document', 'revision', 'enqueue', 'document'];
    for (const [i, u] of s.uploads.entries()) {
      assert.ok(u.order === i && positive(u.handler_ms) && nonneg(u.tx_pool_ms) && positive(u.tx_ms));
      assert.deepEqual(u.calls.map(c => c.phase), phases);
      for (const c of u.calls) assert.ok(nonneg(c.pool_ms) && nonneg(c.total_ms) && c.pool_ms <= c.total_ms);
      assert.ok(sum(u.calls.map(c => c.total_ms)) + u.tx_pool_ms + u.tx_ms <= u.handler_ms + 0.01);
    }
  }
  for (const [i, x] of client.attempts.entries()) {
    const { at, short } = schedule[i];
    assert.ok(x.at === at && x.short === short);
    assert.equal(x.bytes, (short ? 96 : 261890) + (i >= 10 ? (short ? 2 : 200) : 0));
    assert.ok(nonneg(x.sent) && x.sent >= at - 2.01 && positive(x.duration) && x.duration <= 30000);
    assert.ok(x.sent + x.duration <= s.elapsed_ms + 0.02);
  }
  assert.equal(s.jobs.length, 64);
  assert.equal(s.jobs.filter(j => j.short).length, 24);
  assert.equal(s.jobs.filter(j => j.published).length, 63);
  for (const [i, j] of s.jobs.entries()) {
    assert.ok(typeof j.short === 'boolean' && j.attempts === 1 && j.status === j.attempt_status);
    assert.ok(j.published === (j.status === 'succeeded') && (j.published || (j.status === 'cancelled' && !j.short && j.next_ms !== null)));
    assert.ok(nonneg(j.queue_ms) && positive(j.execution_ms) && j.queue_ms + j.execution_ms <= s.elapsed_ms + 0.02);
    assert.ok(i < 63 ? nonneg(j.next_ms) : j.next_ms === null);
  }
}

// Relative to the start of the first attempt, each creation is the sum of
// preceding execution + next gaps minus this attempt's queue. No request ID
// survived anonymisation. Within each project, the kth creation is bounded by
// kth send and kth response (order statistics, NOT matching individual jobs).
// Assume a stable clock rate across PG and the local client. 63*2 rounded
// intervals, queue and two client timestamps err by at most 0.645 ms in all.
function analyse(run) {
  const { server, client } = run;
  let start = 0;
  const jobs = server.jobs.map(j => {
    const job = { ...j, start, created: start - j.queue_ms };
    start += j.execution_ms + (j.next_ms ?? 0);
    return job;
  });
  const http = client.attempts.map((x, i) => {
    const u = server.uploads?.[i];
    const a = u?.calls.slice(u.calls[0].phase === 'project' ? 1 : 0, -1) ?? [];
    return { ...x, finish: x.sent + x.duration, enqueue: sum(a.map(c => c.total_ms)),
      pool: sum(a.map(c => c.pool_ms)), read: u?.calls.at(-1).total_ms, handler: u?.handler_ms };
  });
  let lo = -Infinity;
  let hi = Infinity;
  for (const short of [true, false]) {
    const items = http.filter(x => x.short === short);
    const sends = sorted(items.map(x => x.sent));
    const ends = sorted(items.map(x => x.finish));
    const births = sorted(jobs.filter(j => j.short === short).map(j => j.created));
    for (const [i, birth] of births.entries()) {
      lo = Math.max(lo, sends[i] - birth - 1);
      hi = Math.min(hi, ends[i] - birth + 1);
    }
  }
  assert.ok(lo <= hi, 'No feasible time interval in ' + run.label);
  const quick = jobs.filter(j => j.short);
  const cut = Math.max(...jobs.map(j => j.created));
  const middle = http.filter(x => x.at >= 400 && x.at < 1000);
  return { ...run, http, jobs, quick, middle, lo, hi, cut };
}

function metrics(runs) {
  const http = runs.flatMap(r => r.http);
  const early = http.filter(x => x.at < 1000);
  const late = http.filter(x => x.at >= 1000);
  const middle = runs.flatMap(r => r.middle);
  const quick = runs.flatMap(r => r.quick);
  const first = runs.map(r => r.quick[0]);
  const later = runs.flatMap(r => r.quick.slice(1));
  const result = {
    '全部 HTTP': http.map(x => x.duration),
    '首秒 HTTP': early.map(x => x.duration),
    '0–200 HTTP': early.filter(x => x.at <= 200).map(x => x.duration),
    '400–800 HTTP': middle.map(x => x.duration),
    '400–800 派发迟滞': middle.map(x => Math.max(0, x.sent - x.at)),
    '400–800 计划至响应': middle.map(x => x.finish - x.at),
    '后续 HTTP': late.map(x => x.duration),
    '首个领取的排队': runs.map(r => r.jobs[0].queue_ms),
    '首短排队': first.map(j => j.queue_ms),
    '首短执行': first.map(j => j.execution_ms),
    '首短排队+执行': first.map(j => j.queue_ms + j.execution_ms),
    '短执行': quick.map(j => j.execution_ms),
    '其余短执行': later.map(j => j.execution_ms),
    '短排队': quick.map(j => j.queue_ms),
    '短排队+执行': quick.map(j => j.queue_ms + j.execution_ms),
    '成功长排队+执行': runs.flatMap(r => r.jobs.filter(j => !j.short && j.published).map(j => j.queue_ms + j.execution_ms)),
    '取消 HTTP': runs.map(r => r.server.cancel_http_ms),
    '取消结束至再领取': runs.map(r => r.jobs.find(j => !j.published).next_ms),
    '服务 CPU': runs.map(r => (r.server.cpu.user + r.server.cpu.system) / 1000),
    '服务事件循环 P95': runs.map(r => r.server.loop_p95),
    '池等待人数峰值': runs.map(r => r.server.waiting),
    '合计 RSS 峰值 MiB': runs.map(r => r.limits.sum_peak / mib),
    '逐轮完成数/s': runs.map(r => 63000 / r.server.elapsed_ms),
  };
  if (runs[0].server.uploads) {
    for (const [key, xs] of [['首秒', early], ['400–800', middle], ['后续', late]]) {
      result[key + ' 处理区间'] = xs.map(x => x.handler);
      result[key + ' 入队步骤'] = xs.map(x => x.enqueue);
      result[key + ' 其中取连接'] = xs.map(x => x.pool);
      result[key + ' 最后读取'] = xs.map(x => x.read);
    }
  }
  return result;
}

function printArm(arm, runs) {
  const pooled = metrics(runs);
  const rounds = runs.map(r => metrics([r]));
  console.log('\n' + arm, runs[0].sha, ['p', 'r'].includes(arm) ? '忽略本地批处理唤醒' : '版本默认',
    '总完成数/s', fixed(63000 * runs.length / sum(runs.map(r => r.server.elapsed_ms))),
    '累计复核重查', runs[0].server.attempt_audit ? sum(runs.map(r => r.server.attempt_audit.rechecks)) : '未测');
  console.log(['指标', 'n', 'P50/P95', '每轮 n', ...runs.map(r => r.label)].join('\t'));
  for (const [key, xs] of Object.entries(pooled)) {
    assert.ok(xs.every(Number.isFinite));
    const values = rounds.map(m => m[key].length === 1 ? fixed(m[key][0]) : pair(m[key]));
    console.log([key, xs.length, pair(xs), rounds[0][key].length, ...values].join('\t'));
  }
  console.log('首个 attempt 相对客户端开始的估计区间，非直接采集，每侧留 1 ms',
    runs.map(r => r.label + '=' + fixed(r.lo) + '–' + fixed(r.hi)).join(', '));
  for (const pad of [1, 50]) {
    const before = sum(runs.map(r => r.middle.filter(x => x.finish < r.lo - (pad - 1)).length));
    const after = sum(runs.map(r => r.middle.filter(x => x.finish > r.hi + (pad - 1)).length));
    console.log('400–800 计划位置，首个 attempt 前/后/不确定完成数，每侧留', pad, 'ms', [before, after, 30 - before - after].join('/'));
  }
  console.log('末个短作业在全部领取中的序号', runs.map(r => r.jobs.indexOf(r.quick.at(-1)) + 1).join(', '));
  console.log('最后一次入队前已领取短作业，按每侧 1 ms 容差给下上界',
    runs.map(r => [r.quick.filter(j => j.start < r.cut - 1).length, r.quick.filter(j => j.start < r.cut + 1).length].join('–')).join(', '));
}

function compare(a, b) {
  console.log('\n' + a[0].label[0] + ' → ' + b[0].label[0], '首个 attempt 估计区间后移且不重叠的对数',
    a.filter((r, i) => r.hi < b[i].lo).length, '/6');
  console.log('指标\t分位\t左\t右\t变化%\t下降对数\t整对留一变化%范围');
  for (const [key, p] of [['全部 HTTP', .95], ['首秒 HTTP', .95], ['400–800 HTTP', .5], ['400–800 HTTP', .95],
    ['400–800 计划至响应', .95], ['后续 HTTP', .95], ['首短排队', .5], ['首短执行', .5], ['短执行', .95],
    ['其余短执行', .95], ['短排队+执行', .95]]) {
    const sample = runs => q(metrics(runs)[key], p);
    const delta = (x, y) => 100 * (sample(y) / sample(x) - 1);
    const leave = a.map((_, i) => delta(a.filter((_, j) => i !== j), b.filter((_, j) => i !== j)));
    const lower = a.filter((r, i) => sample([b[i]]) < sample([r])).length;
    console.log([key, 'P' + Math.round(p * 100), fixed(sample(a)), fixed(sample(b)), fixed(delta(a, b)),
      lower + '/6', fixed(Math.min(...leave)) + ' … ' + fixed(Math.max(...leave))].join('\t'));
  }
}

// Local replay reads the twelve raw three-line files. Never print raw fields.
function replay(directory, harness) {
  const commit = readFileSync(join(directory, 'release-sha'), 'utf8').trim();
  assert.equal(commit, sha);
  const digests = Object.fromEntries(Object.keys(tools).map(name =>
    [name, createHash('sha256').update(readFileSync(join(harness, name))).digest('hex')]));
  const runs = panels.clock.split(' ').map(label => {
    const lines = readFileSync(join(directory, 'uclock_' + label + '_load.raw'), 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 3);
    const [client, server, limits] = lines.map(line => JSON.parse(line));
    return { sha: commit, label, client, server, limits };
  });
  return { tools: digests, runs };
}

function report(input, panel) {
  const data = typeof input === 'string' ? JSON.parse(readFileSync(input, 'utf8')) : input;
  const expected = { ...tools };
  if (panel === 'profile' || panel === 'check') {
    expected['benchmark-project-fairness.mjs'] = '0b95494e3a4c7f4049c5756a48c54c5220301c00e89f8ed1eaacf09afa4588bd';
  }
  assert.deepEqual(data.tools, expected);
  assert.deepEqual(data.runs.map(r => r.label), panels[panel].split(' '));
  for (const r of data.runs) {
    try { verify(r, panel); }
    catch (error) { throw new Error(panel + ' / ' + r.label, { cause: error }); }
  }
  const byArm = Object.groupBy(data.runs.map(analyse), r => r.label[0]);
  console.log('\n' + panel, '每轮 64 次，63 发布，1 取消，0 重试。单位为 ms，另注除外。窗口按客户端计划划分。');
  for (const [arm, runs] of Object.entries(byArm)) {
    assert.deepEqual(runs.map(r => r.label), [1, 2, 3, 4, 5, 6].map(i => arm + i));
    printArm(arm, runs);
  }
  const arms = Object.values(byArm);
  for (let i = 1; i < arms.length; i++) compare(arms[i - 1], arms[i]);
}

const args = process.argv.slice(2);
if (args[0] === '--jsonl') {
  assert.equal(args.length, 3);
  report(replay(args[1], args[2]), 'clock');
} else if (args[0] === '--history') {
  assert.ok(args.length <= 2);
  for (const panel of ['repeat', 'profile', 'check']) {
    report(join(args[1] ?? reports, 'upload-' + panel + '.json'), panel);
  }
} else {
  assert.ok(args.length <= 1);
  report(args[0] ?? join(reports, 'upload-clock.json'), 'clock');
}
