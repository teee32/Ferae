#!/usr/bin/env node
// Offline diagnostic. No performance gate. --export reads validated lab directories,
// --capture reads the disposable harness pipe. Neither prints unchecked payloads.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const base = 'c1a9360752fca8a096d10a9dcf28b7240635b0e2';
const lifecycle = 'e4bd25614a9a013a5d0c48898f6bea5d72dbc915';
const combinedAccess = ['50a38e1e4f1ae640b3bd6c09987e305f238d80fb', 'ad87f52a279ec65c1bdbe54226f95f0a2b784318'];
const fixture = 'e7d4d11fd405f33377f0988e2852321e904666b3f2e29edc735c3602a950a3eb';
const harness = {
  'benchmark-limited.mjs': '9ec9b1481b6be83680e9ab4a69bca275b16d1fe511b33b8608213846caaecdcb',
  'benchmark-project-fairness.mjs': 'a3d7628c94fd2fcdf7b3420d094f8429819ad1981fd3ab569abc6b5db622126c',
  'benchmark-reading-profile.mjs': '57f0bf4ae115074663399bb66979a5a11c5041e51acfe772911e8ec2702acf7a',
  'benchmark-upload-profile.mjs': '6194ed4ec378169c462b765f49f56a4ce40e8cd5d0540a96d00637f72b834700',
};
const limits = { pg_connections: 12, pool: 2, processing_slots: 1 };
const fieldSet = (row, keys) => assert.deepEqual(Object.keys(row).sort(), keys.split(' ').sort());
const natural = n => Number.isSafeInteger(n) && n >= 0;
const time = n => Number.isFinite(n) && n >= 0 && n <= 180000;
const read = file => {
  const info = lstatSync(file);
  assert.ok(info.isFile() && info.size <= 2 ** 20);
  return JSON.parse(readFileSync(file, 'utf8'));
};

function labels(sha, pairs) {
  assert.ok(typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) && sha !== base);
  assert.ok([1, 6].includes(pairs));
  const arm = sha === lifecycle ? 'n' : 'x';
  return Array.from({ length: pairs }, (_, i) => (i % 2 ? [arm, 'a'] : ['a', arm]).map(c => c + (i + 1))).flat();
}

function sample(row, label, sha) {
  fieldSet(row, 'sha label checksum cancel_http_ms cancel_to_next_ms elapsed_ms loop_p95_ms jobs published trace resources');
  assert.equal(row.label, label);
  assert.equal(row.sha, label.startsWith('a') ? base : sha);
  assert.equal(row.checksum, fixture);
  assert.equal(row.jobs, 64);
  assert.equal(row.published, 63);
  assert.ok([row.cancel_http_ms, row.cancel_to_next_ms, row.elapsed_ms, row.loop_p95_ms].every(time));
  assert.ok(row.cancel_http_ms > 0 && row.cancel_http_ms <= Math.min(10000, row.elapsed_ms));
  const r = row.resources;
  fieldSet(r, 'affinity old_space_mib node_data_limit_mib postgres_data_limit_mib samples verified_samples application database sum_peak observed_app_data observed_pg_data');
  assert.ok(Object.values(r).every(natural));
  assert.deepEqual([r.affinity, r.old_space_mib, r.node_data_limit_mib, r.postgres_data_limit_mib], [0, 256, 4096, 192]);
  assert.ok(r.verified_samples > 0 && 10 * r.verified_samples <= r.samples);
  assert.ok(r.observed_app_data > 0 && r.observed_app_data <= 4096 * 2 ** 20);
  assert.ok(r.observed_pg_data > 0 && r.observed_pg_data <= 192 * 2 ** 20);
  assert.ok(r.application > 0 && r.database > 0 && r.sum_peak <= 2 ** 30);
  assert.ok(Math.max(r.application, r.database) <= r.sum_peak && r.sum_peak <= r.application + r.database);

  fieldSet(row.trace, 'calls ticks marks cpu_us');
  const { calls, ticks, marks: m, cpu_us: cpu } = row.trace;
  fieldSet(m, 'receive handler finish end');
  assert.ok(natural(cpu) && Object.values(m).every(natural));
  assert.ok(m.receive <= m.handler && m.handler <= m.finish && m.finish <= m.end);
  assert.ok(Math.abs(m.end / 1000 - row.cancel_http_ms) <= 0.006);
  assert.ok(Array.isArray(ticks) && ticks.length < 4000 && ticks.every((t, i) =>
    natural(t) && t >= (ticks[i - 1] ?? 0) && t <= m.end));
  const spans = [0, ...ticks, m.end];
  const gaps = spans.slice(1).map((end, i) => [spans[i] + 5000, end]).filter(([a, b]) => b > a);
  const late = (a, b) => gaps.reduce((sum, [x, y]) => sum + Math.max(0, Math.min(y, b) - Math.max(x, a)), 0);
  const totals = {
    http: m.end, to_request: m.receive, auth: 0, first: 0, write: 0, reread: 0,
    other_server: m.finish - m.receive, to_client: m.end - m.finish,
    pool: 0, after_acquire: 0, process_cpu: cpu, late_max: Math.max(0, ...gaps.map(([a, b]) => b - a)),
    pool_late_overlap: 0, after_late_overlap: 0, cancel_to_next: row.cancel_to_next_ms * 1000,
  };
  assert.ok(Array.isArray(calls) && calls.length <= 64);
  let last = m.receive, post = false;
  const allowed = 'auth touch job doc revision project write checkout begin commit other'.split(' ');
  for (const c of calls) {
    fieldSet(c, 'kind waiting idle start acquired end');
    const { kind, start: a, acquired: t, end: b } = c;
    assert.ok(allowed.includes(kind) && [c.waiting, c.idle, a, t, b].every(natural) && c.idle <= 2);
    assert.ok(last <= a && a <= t && t <= b && b <= m.finish);
    last = b;
    const auth = kind === 'auth' || kind === 'touch';
    assert.ok(auth ? b <= m.handler : a >= m.handler);
    const bucket = auth ? 'auth' : kind === 'write' ? 'write' : post ? 'reread' : 'first';
    const step = auth || kind === 'write' ? kind : bucket + '_' + kind;
    if (kind === 'write') post = true;
    totals[bucket] += b - a;
    totals.other_server -= b - a;
    totals.pool += t - a;
    totals.after_acquire += b - t;
    totals.pool_late_overlap += late(a, t);
    totals.after_late_overlap += late(t, b);
    for (const [suffix, value] of [['.pool', t - a], ['.after', b - t]]) {
      totals[step + suffix] = (totals[step + suffix] ?? 0) + value;
    }
  }
  const phases = calls.map(c => c.kind);
  for (const kind of ['auth', 'write']) assert.equal(phases.filter(k => k === kind).length, 1);
  if ([base, lifecycle].includes(row.sha)) {
    const access = ['job', 'doc', 'revision'];
    assert.deepEqual(phases, ['auth', ...(row.sha === base ? ['touch'] : []), ...access, 'write', ...access]);
  } else if (combinedAccess.includes(row.sha)) {
    assert.deepEqual(phases, ['auth', 'job', 'write', 'job']);
  }
  assert.ok(totals.other_server >= 0);
  assert.equal(totals.http, totals.to_request + totals.auth + totals.first + totals.write +
    totals.reread + totals.other_server + totals.to_client);
  return totals;
}

function lab(dir) {
  const m = read(join(dir, 'manifest.json'));
  const order = labels(m.candidate, m.pairs);
  assert.deepEqual(m, {
    protocol: 'cancel-1', baseline: base, candidate: m.candidate, pairs: m.pairs, labels: order, ...limits,
    sha256: { ...harness, 'report.py': 'b1cf8c314aba7e1fd2777e2ec8ad06207d9f103d2c686aee4312ec0ae3674b9f',
      'run.py': '0547373d83c2a1891b9d2930d7c4747253686e37406ecb67c3777593cc8edf2a' },
  });
  const files = order.map(tag => tag + '.json');
  assert.deepEqual(readdirSync(dir).sort(), ['manifest.json', ...files].sort());
  return { candidate: m.candidate, pairs: m.pairs, rows: files.map(f => read(join(dir, f))) };
}

function capture() {
  for (const [file, hash] of Object.entries(harness)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL(file, import.meta.url))).digest('hex'), hash);
  }
  const lines = readFileSync(0, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const { candidate, pairs } = lines.shift();
  const rows = labels(candidate, pairs).map(label => {
    const [tag, client, server, resources] = lines.splice(0, 4);
    assert.equal(tag.label, label);
    assert.ok(server.compiled && server.hints === null);
    assert.equal(client.attempts.length, 64);
    assert.equal(server.jobs.length, 64);
    const stopped = server.jobs.filter(j => j.status === 'cancelled');
    assert.equal(stopped.length, 1);
    assert.ok(!stopped[0].short && !stopped[0].published);
    return { sha: tag.sha, label, checksum: client.checksum, cancel_http_ms: server.cancel_http_ms,
      cancel_to_next_ms: stopped[0].next_ms, elapsed_ms: server.elapsed_ms, loop_p95_ms: server.loop_p95,
      jobs: server.jobs.length, published: server.jobs.filter(j => j.published).length,
      trace: server.cancel_profile, resources };
  });
  assert.equal(lines.length, 0);
  return { candidate, pairs, rows };
}

const pair = values => {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.5, 0.95].map(p => (sorted[Math.ceil(p * sorted.length) - 1] / 1000).toFixed(3)).join(' / ');
};
function table(group) {
  fieldSet(group, 'candidate pairs rows');
  const { candidate, pairs, rows } = group;
  const order = labels(candidate, pairs);
  assert.equal(rows.length, order.length);
  const cases = new Map(rows.map((r, i) => [order[i], sample(r, order[i], candidate)]));
  const metrics = new Set([...cases.values()].flatMap(row => Object.keys(row)));
  const lines = [pairs === 1 ? '单对先导' : '六对诊断', base + ' → ' + candidate,
    '阶段\t基线 P50 / P95 ms\t候选 P50 / P95 ms\t同序号差值 P50 / P95 ms\t变慢对数'];
  for (const key of metrics) {
    const col = arm => Array.from({ length: pairs }, (_, i) => cases.get(arm + (i + 1))[key] ?? 0);
    const before = col('a'), after = col(candidate === lifecycle ? 'n' : 'x');
    const delta = after.map((n, i) => n - before[i]);
    lines.push([key, pair(before), pair(after), pair(delta), delta.filter(d => d > 0).length].join('\t'));
  }
  return lines.join('\n');
}

function main(args) {
  let data;
  const header = { protocol: 'cancel-1', baseline: base, harness, ...limits };
  if (args[0] === '--export') data = { ...header, groups: args.slice(1).map(lab) };
  else if (args[0] === '--capture') data = { ...header, groups: [capture()] };
  else {
    assert.ok(args.length <= 1);
    data = read(args[0] ?? new URL('../docs/backend-benchmarks/cancel-timing.json', import.meta.url));
  }
  assert.deepEqual(data, { ...header, groups: data.groups });
  assert.ok(Array.isArray(data.groups) && data.groups.length);
  const tables = data.groups.map(table);
  assert.equal(new Set(data.groups.map(g => g.candidate + '-' + g.pairs)).size, tables.length);
  if (args[0] === '--capture' || args[0] === '--export') console.log(JSON.stringify(data, null, 2));
  else console.log(tables.join('\n\n'));
}
try { main(process.argv.slice(2)); }
catch { console.error('取消诊断数据缺失、字段异常或采集器版本不符'); process.exitCode = 1; }
