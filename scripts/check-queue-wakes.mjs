// Node 22+. No application, database or environment access during replay.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const base = 'c1a9360752fca8a096d10a9dcf28b7240635b0e2';
const lifecycle = 'e4bd25614a9a013a5d0c48898f6bea5d72dbc915';
const lookup = '50a38e1e4f1ae640b3bd6c09987e305f238d80fb';
const narrow = 'ad87f52a279ec65c1bdbe54226f95f0a2b784318';
const lease = 'fa255ea875c740c92565be3f11001ff6a04c4614';
const revisions = { a: base, n: lifecycle, p: lifecycle, q: lookup, r: narrow, s: lease };
const revision = label => revisions[label[0]];
const thirdArms = { wakes: 'p', lookup: 'q', narrow: 'r', lease: 's' };
const original = {
  'benchmark-limited.mjs': '333f3bce9aee57dce5dfc1d6f10087d4ae4e82b1188ac9a2ad7acaacb3cb3d18',
  'benchmark-project-fairness.mjs': 'f42c07ccb8d76fb0d052f027ed338250036d472a4e0aa219f7c916686ba1048b',
  'benchmark-reading-profile.mjs': '57f0bf4ae115074663399bb66979a5a11c5041e51acfe772911e8ec2702acf7a',
  'benchmark-upload-profile.mjs': 'd835e22d49fd3f3811070cf563a0170f459188e12d198355b6f1ac63795bb1c6',
};
const wakeTools = {
  ...original,
  'benchmark-project-fairness.mjs': '82f3ec5f2bae2d9f69a1f6a54f14bfdb26c46fe6bd0f1322ffb471baa0d20b0f',
};
const digest = data => createHash('sha256').update(data).digest('hex');

function panel(group) {
  const [family, variant] = group.split('-');
  const arm = thirdArms[family];
  const middle = family === 'lease' ? 'r' : 'n';
  const candidate = arm !== 'p';
  const fair = variant === 'fair';
  if (candidate) {
    assert.match(revision(arm), /^[a-f0-9]{40}$/);
    assert.equal(new Set([base, lifecycle, lookup, narrow, lease]).size, 5);
  }
  const first = 'a1 n1 x1 n2 x2 a2 x3 a3 n3 x4 n4 a4 n5 a5 x5 a6 x6 n6';
  const second = 'x1 n1 a1 a2 x2 n2 n3 a3 x3 a4 n4 x4 x5 a5 n5 n6 x6 a6';
  const order = (variant === 'recheck' ? second : first).replaceAll('n', middle).replaceAll('x', arm).split(' ');
  const tools = candidate ? original : wakeTools;
  const manifest = Object.entries(tools).map(([name, sha]) => sha + '  ' + name + '\n').join('');
  const settings = {
    cpu_affinity: fair ? [0, 1] : [0],
    node_old_space_mib: fair ? 512 : 256,
    pool_size: fair ? 5 : 2,
    processing_slots: 1,
    postgres_major: 17,
    max_connections: fair ? 24 : 12,
    shared_buffers_mib: fair ? 96 : 32,
    track_io_timing: fair,
    fsync: true,
    synchronous_commit: true,
  };
  return { group, arm, middle, candidate, fair, order, tools, manifest, settings };
}

const read = file => readFileSync(file, 'utf8');
const save = (file, data) => writeFileSync(file, data, { flag: 'wx', mode: 0o600 });

// Only change the measurement script in a fresh directory. Do not modify either release.
function prepare(source, output, { candidate, tools, manifest }) {
  mkdirSync(output);
  for (const [name, sha] of Object.entries(original)) {
    let code = read(join(source, name));
    assert.equal(digest(code), sha, 'Unexpected original ' + name);
    if (!candidate && name === 'benchmark-project-fairness.mjs') {
      code = code.replace('assert.ok(!poll || profile);',
        "assert.ok(!poll || profile || (process.argv.includes('--compiled') && !sparse));")
        .replace('...(uploads ? { uploads: uploads(), hints: hints?.() ?? null } : {}),',
          '...(uploads ? { uploads: uploads(), hints: hints?.() ?? null } : hints ? { hints: hints() } : {}),');
    }
    assert.equal(digest(code), tools[name]);
    save(join(output, name), code);
  }
  process.stdout.write(manifest);
}

function capture(dir, { arm, middle, candidate, fair, group, settings, order, tools, manifest }) {
  const load = file => read(join(dir, file));
  assert.equal(load('complete'), '');
  assert.equal(load('measured.sha256'), manifest);
  if (candidate) {
    assert.equal(load('group'), group + '\n');
    assert.equal(load('settings'), fair ? '0-1|--max-old-space-size=512|5|1|17|24|96MB|on|on|on\n'
      : '0|--max-old-space-size=256|2|1|17|12|32MB|off|on|on\n');
  }
  const dirs = ['work', 'a/work', middle + '/work'];
  if (candidate) dirs.push(arm + '/work');
  for (const subdir of dirs) {
    for (const [name, sha] of Object.entries(tools)) assert.equal(digest(load(join(subdir, name))), sha);
  }
  let rounds = '', hashes = '';
  const runs = order.map(label => {
    const sha = revision(label);
    const flags = fair ? '--import tsx work/benchmark-project-fairness.mjs --fair'
      : 'profile --compiled --heap-256' + (label[0] === 'p' ? ' --poll' : '');
    rounds += label + ' ' + sha + ' ' + flags + '\n';
    const raw = load(label + '.raw');
    hashes += digest(raw) + '  ' + label + '.raw\n';
    const lines = raw.trim().split('\n');
    assert.equal(lines.length, fair ? 2 : 3);
    const [client, server, limits] = lines.map(line => JSON.parse(line));
    return { sha, label, client, server, ...(fair ? {} : { limits }) };
  });
  assert.equal(load('rounds'), rounds);
  assert.equal(load('raw.sha256'), hashes);
  return candidate ? { group, settings, tools, runs } : { tools, runs };
}

const mib = 1024 ** 2;
const schedule = [
  ...Array.from({ length: 40 }, (_, i) => ({ at: i * 200, short: false })),
  ...Array.from({ length: 24 }, (_, i) => ({ at: 80 + 333 * i, short: true })),
].sort((a, b) => a.at - b.at);
const checksum = 'e7d4d11fd405f33377f0988e2852321e904666b3f2e29edc735c3602a950a3eb';
const keys = (obj, list) => assert.deepEqual(Object.keys(obj).sort(), list.split(' ').sort());
const count = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => Number.isFinite(n) && n > 0;
const nonnegative = n => Number.isFinite(n) && n >= 0;

function verifyLimits(s, r) {
  keys(r, 'application database sum_peak samples verified_samples old_space_mib affinity node_data_limit_mib postgres_data_limit_mib observed_app_data observed_pg_data');
  assert.equal(r.affinity, 0);
  assert.equal(r.old_space_mib, 256);
  assert.equal(r.node_data_limit_mib, 4096);
  assert.equal(r.postgres_data_limit_mib, 192);
  assert.ok(Object.values(r).every(count) && r.verified_samples > 0 && r.verified_samples * 10 <= r.samples);
  assert.ok(positive(r.observed_app_data) && r.observed_app_data <= r.node_data_limit_mib * mib);
  assert.ok(positive(r.observed_pg_data) && r.observed_pg_data <= r.postgres_data_limit_mib * mib);
  assert.ok(positive(r.application) && positive(r.database) && r.sum_peak >= Math.max(r.application, r.database));
  assert.ok(r.sum_peak <= r.application + r.database && r.sum_peak <= 1024 * mib);
  const m = s.memory;
  keys(m, 'heap_limit start_used peak_used major_collections major_ms total_gc_ms max_gc_ms');
  assert.ok([m.start_used, m.peak_used, m.heap_limit].every(positive) && m.start_used <= m.peak_used && m.peak_used <= m.heap_limit);
  assert.ok(count(m.major_collections) && [m.major_ms, m.max_gc_ms, m.total_gc_ms].every(nonnegative));
  assert.ok(Math.max(m.major_ms, m.max_gc_ms) <= m.total_gc_ms);
}

// Explicitly check every field before allowing an export. No uploads, request bodies, URLs or free-form strings.
function verifyObservation({ client, server: s, limits }, poll, fair) {
  keys(s, 'elapsed_ms attempt_audit cancel_http_ms peak waiting loop_p95 cpu jobs'
    + (fair ? '' : ' compiled memory') + (poll ? ' hints' : ''));
  keys(s.cpu, 'user system');
  assert.ok(positive(s.peak) && count(s.waiting) && positive(s.loop_p95) && positive(s.cpu.user) && nonnegative(s.cpu.system));
  if (!fair) {
    assert.equal(s.compiled, true);
    verifyLimits(s, limits);
  }
  if (poll) {
    const h = s.hints;
    keys(h, 'mode hints wakes first_hint_ms first_wake_ms');
    assert.equal(h.mode, 'poll');
    assert.equal(h.hints, 64);
    assert.equal(h.wakes, 0);
    assert.ok(positive(h.first_hint_ms));
    assert.equal(h.first_wake_ms, null);
  }
  keys(s.attempt_audit, 'rechecks elapsed_ms');
  assert.ok(count(s.attempt_audit.rechecks) && nonnegative(s.attempt_audit.elapsed_ms));
  assert.ok(positive(s.elapsed_ms) && s.elapsed_ms <= 180_000);
  assert.ok(positive(s.cancel_http_ms) && s.cancel_http_ms <= 10_000);
  keys(client, 'checksum attempts');
  assert.equal(client.checksum, checksum);
  assert.ok(Array.isArray(client.attempts) && client.attempts.length === schedule.length);
  for (const [i, a] of client.attempts.entries()) {
    keys(a, 'short at sent duration bytes');
    const { at, short } = schedule[i];
    assert.equal(a.at, at);
    assert.equal(a.short, short);
    assert.equal(a.bytes, (short ? 96 : 261890) + (i >= 10 ? (short ? 2 : 200) : 0));
    assert.ok(nonnegative(a.sent) && positive(a.duration) && a.duration <= 30_000);
    assert.ok(a.sent >= at - 2.01 && a.sent + a.duration <= s.elapsed_ms + 0.02);
  }
  assert.ok(Array.isArray(s.jobs) && s.jobs.length === schedule.length);
  for (const [i, j] of s.jobs.entries()) {
    keys(j, 'short status attempt_status attempts published queue_ms execution_ms next_ms');
    assert.equal(typeof j.short, 'boolean');
    assert.equal(j.attempts, 1);
    assert.equal(j.attempt_status, j.status);
    assert.ok(['succeeded', 'cancelled'].includes(j.status));
    assert.equal(j.published, j.status === 'succeeded');
    assert.ok(nonnegative(j.queue_ms) && positive(j.execution_ms));
    assert.ok(j.queue_ms + j.execution_ms <= s.elapsed_ms + 0.02);
    if (i + 1 === s.jobs.length) assert.equal(j.next_ms, null);
    else assert.ok(nonnegative(j.next_ms));
    if (!j.published) assert.ok(!j.short && j.next_ms !== null);
  }
  assert.equal(s.jobs.filter(j => j.short).length, 24);
  assert.equal(s.jobs.filter(j => j.published).length, 63);
}

function verify(report, { candidate, fair, group, settings, tools, order }) {
  keys(report, candidate ? 'group settings tools runs' : 'tools runs');
  if (candidate) {
    assert.equal(report.group, group);
    assert.deepEqual(report.settings, settings);
  }
  assert.deepEqual(report.tools, tools);
  assert.deepEqual(report.runs.map(run => run.label), order);
  assert.equal(new Set(report.runs.map(r => digest(JSON.stringify(r.client.attempts)))).size, order.length);
  assert.equal(new Set(report.runs.map(r => digest(JSON.stringify(r.server.jobs)))).size, order.length);
  for (const run of report.runs) {
    keys(run, fair ? 'sha label client server' : 'sha label client server limits');
    assert.equal(run.sha, revision(run.label));
    try { verifyObservation(run, run.label[0] === 'p', fair); }
    catch (error) { throw new Error('Invalid observation ' + run.label, { cause: error }); }
  }
}

const sum = xs => xs.reduce((s, x) => s + x, 0);
const rank = (xs, p = 0.95) => xs.toSorted((a, b) => a - b)[Math.ceil(p * xs.length) - 1];
const fixed = n => n.toFixed(2);
const pair = xs => fixed(rank(xs, 0.5)) + ' / ' + fixed(rank(xs));
const change = (a, b) => a ? (b / a - 1) * 100 : NaN;
const percent = n => Number.isFinite(n) ? fixed(n) + '%' : '—';
const row = (...values) => console.log('| ' + values.join(' | ') + ' |');
function header(...fields) {
  console.log();
  row(...fields);
  row('---', ...fields.slice(1).map(() => '---:'));
}

function metrics(runs) {
  const uploads = runs.flatMap(r => r.client.attempts);
  const jobs = runs.flatMap(r => r.server.jobs);
  const short = jobs.filter(j => j.short);
  const total = j => j.queue_ms + j.execution_ms;
  return {
    '上传 HTTP': uploads.map(a => a.duration),
    '首秒 HTTP': uploads.filter(a => a.at < 1000).map(a => a.duration),
    '400–800 ms HTTP': uploads.filter(a => a.at >= 400 && a.at <= 800).map(a => a.duration),
    '后续 HTTP': uploads.filter(a => a.at >= 1000).map(a => a.duration),
    '派发迟滞': uploads.map(a => Math.max(0, a.sent - a.at)),
    '计划至响应': uploads.map(a => a.sent + a.duration - a.at),
    '首个短作业排队': runs.map(r => r.server.jobs.find(j => j.short).queue_ms),
    '末个短作业领取序号': runs.map(r => r.server.jobs.findLastIndex(j => j.short) + 1),
    '短作业排队': short.map(j => j.queue_ms),
    '短作业执行': short.map(j => j.execution_ms),
    '短作业排队加执行': short.map(total),
    '长作业排队加执行': jobs.filter(j => j.published && !j.short).map(total),
    '取消 HTTP': runs.map(r => r.server.cancel_http_ms),
    '取消结束至再领取': jobs.filter(j => !j.published).map(j => j.next_ms),
    '每轮发布数/s': runs.map(r => 63000 / r.server.elapsed_ms),
    ...(runs[0].limits
      ? { '应用和 PG 峰值 RSS MiB': runs.map(r => r.limits.sum_peak / mib) }
      : { '服务峰值 RSS MiB': runs.map(r => r.server.peak / mib) }),
    '事件循环 P95': runs.map(r => r.server.loop_p95),
    '服务 CPU': runs.map(r => (r.server.cpu.user + r.server.cpu.system) / 1000),
    ...(runs[0].limits ? { '服务 GC': runs.map(r => r.server.memory.total_gc_ms) } : {}),
    '连接池等待人数峰值': runs.map(r => r.server.waiting),
  };
}

function describe(arm, runs) {
  return {
    arm,
    rows: runs.map(r => metrics([r])),
    pooled: metrics(runs),
    omit: runs.map((_, i) => metrics(runs.filter((_, j) => i !== j))),
    throughput: 63000 * runs.length / sum(runs.map(r => r.server.elapsed_ms)),
  };
}

function report({ runs }, enforce, { arm, middle, candidate, fair, group }) {
  const labels = ['A', middle.toUpperCase(), arm.toUpperCase()];
  const arms = labels.map(arm => describe(arm, runs.filter(r => r.label[0] === arm.toLowerCase())));
  const [a, reference, third] = arms;
  const rss = fair ? '服务峰值 RSS MiB' : '应用和 PG 峰值 RSS MiB';
  if (candidate) {
    console.log(group, '· A', base, '· ' + labels[1], revision(middle), '· ' + labels[2], revision(arm));
    console.log(fair ? '双核 tsx，池 5，512 MiB。仅采样服务 RSS。' : '单核正式构建，池 2，256 MiB。');
    console.log('三组均保留各自默认唤醒机制，关闭逐次上传插桩。每侧 6 轮，384 次上传，378 次发布，6 次取消，0 次重试。');
  } else {
    console.log('A 为主线，N 为候选，P 与 N 同一构建，仅屏蔽本地批处理唤醒。每侧 6 轮，384 次上传，378 次发布，6 次取消，0 次重试。');
  }
  console.log('每格为 P50 / P95，除标注外均为毫秒。首秒按计划时刻划分，首个短作业按领取顺序选取。');
  header('指标', '每侧 n', ...labels);
  for (const [metric, values] of Object.entries(a.pooled)) {
    row(metric, values.length, ...arms.map(t => pair(t.pooled[metric])));
  }
  header('汇总', ...labels);
  row('每秒发布数', ...arms.map(t => fixed(t.throughput)));
  row(fair ? rss : '应用和 PG 合计峰值 RSS MiB', ...arms.map(t => fixed(Math.max(...t.pooled[rss]))));
  row('计时后复核重查数', ...arms.map(t => sum(runs.filter(r => r.label[0] === t.arm.toLowerCase()).map(r => r.server.attempt_audit.rechecks))));

  const details = ['上传 HTTP', '首秒 HTTP', '短作业排队加执行', '首个短作业排队', '取消 HTTP', '取消结束至再领取', '每轮发布数/s', rss];
  header('运行顺序', 'HTTP P95', '首秒 P95', '短排队加执行 P95', ...details.slice(3));
  for (const run of runs) {
    const m = metrics([run]);
    row(run.label, ...details.map(metric => fixed(rank(m[metric]))));
  }

  for (const [before, after] of [[a, reference], [reference, third], [a, third]]) {
    const name = before.arm + '→' + after.arm;
    header(name, 'P95 变化', '后者更低的轮数', '每次去掉一整轮三组的变化范围');
    for (const metric of Object.keys(before.pooled)) {
      const delta = (x, y) => change(rank(x[metric]), rank(y[metric]));
      const lower = after.rows.filter((r, i) => rank(r[metric]) < rank(before.rows[i][metric])).length;
      const omitted = before.omit.map((r, i) => delta(r, after.omit[i]));
      row(metric, percent(delta(before.pooled, after.pooled)), lower + '/6',
        percent(Math.min(...omitted)) + ' 至 ' + percent(Math.max(...omitted)));
    }
    if (candidate) {
      // With one cancellation per process, each six-round P95 is the maximum.
      header(name, 'P50 变化', '后者更低的轮数', '每次去掉一整轮三组的变化范围');
      for (const metric of ['取消 HTTP', '取消结束至再领取']) {
        const median = sample => rank(sample[metric], 0.5);
        const lower = after.rows.filter((r, i) => median(r) < median(before.rows[i])).length;
        const omitted = before.omit.map((r, i) => change(median(r), median(after.omit[i])));
        row(metric, percent(change(median(before.pooled), median(after.pooled))), lower + '/6',
          percent(Math.min(...omitted)) + ' 至 ' + percent(Math.max(...omitted)));
      }
      console.log('\n' + name, '每秒发布数按总量计算的变化', percent(change(before.throughput, after.throughput)));
    }
    const gate = before === a && after === (candidate ? third : reference);
    const b = rank(before.pooled['上传 HTTP']), c = rank(after.pooled['上传 HTTP']);
    const failed = c > b * 1.1;
    console.log('\n' + name, gate ? '合并上传 HTTP P95 门槛' : '合并上传 HTTP P95 诊断',
      fixed(b), '→', fixed(c), 'ms，', percent(change(b, c)), failed ? '超过 10%' : '未超过 10%');
    if (enforce && gate && failed) process.exitCode = 2;
  }
}

function main() {
  const str = { type: 'string' };
  const modes = ['lookup', 'narrow', 'lease'].flatMap(name => [name, name + '-recheck', name + '-fair']);
  const { values: args } = parseArgs({ options: {
    ...Object.fromEntries(modes.map(name => [name, { type: 'boolean' }])),
    prepare: str, source: str, capture: str, write: str, file: str, 'enforce-ts': { type: 'boolean' },
  } });
  const selected = modes.filter(name => args[name]);
  assert.ok(selected.length < 2, 'Select one measurement group');
  const config = panel(selected[0] ?? 'wakes');
  assert.ok([args.capture, args.file, args.prepare].filter(Boolean).length <= 1);
  assert.ok(!args.source || args.prepare);
  assert.ok(!args.write || args.capture);
  if (args.prepare) {
    assert.ok(!args['enforce-ts']);
    return prepare(args.source ?? fileURLToPath(new URL('.', import.meta.url)), args.prepare, config);
  }
  const sample = args.capture ? capture(args.capture, config) :
    JSON.parse(read(args.file ?? new URL('../docs/backend-benchmarks/queue-' + config.group + '.json', import.meta.url)));
  verify(sample, config);
  if (args.write) save(args.write, JSON.stringify(sample) + '\n');
  report(sample, args['enforce-ts'], config);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
