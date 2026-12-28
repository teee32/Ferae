// Linux only during collection. Pipe synthetic START / END labels from the
// driver. Data are differences over whole processes, never absolute host values.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: {
  series: { type: 'string' }, capture: { type: 'boolean' }, file: { type: 'string' },
} });
const { series } = args;
assert.ok(['lookup-fair', 'narrow-fair', 'narrow', 'scale', 'lease', 'lease-recheck', 'lease-fair'].includes(series), 'Choose --series=lookup-fair, narrow-fair, narrow, scale, lease, lease-recheck or lease-fair');
assert.ok(!args.capture || !args.file);
const isLease = series.startsWith('lease');
const rounds = series === 'lease-recheck'
  ? 'x1 n1 a1 a2 x2 n2 n3 a3 x3 a4 n4 x4 x5 a5 n5 n6 x6 a6'
  : 'a1 n1 x1 n2 x2 a2 x3 a3 n3 x4 n4 a4 n5 a5 x5 a6 x6 n6';
const order = series === 'scale'
  ? 'a1l b1l b1r a1r a2r b2r b2l a2l a3l b3l b3r a3r'.split(' ').map(k => 'n_' + k + '_scale')
  : rounds.replaceAll('n', isLease ? 'r' : 'n').replaceAll('x', isLease ? 's' : series.startsWith('lookup') ? 'q' : 'r').split(' ');
const read = path => readFileSync(path, 'utf8').trim();
const counters = path => Object.fromEntries(read(path).split('\n').map(s => s.split(/\s+/)));
const limits = { quota_us: 400000, period_us: 100000, memory_bytes: 17179869184 };
const fields = (obj, names) => assert.deepEqual(Object.keys(obj).sort(), names.split(' ').sort());
const count = value => Number.isSafeInteger(value) && value >= 0;

function sample() {
  const elapsed_ms = Math.round(performance.now());
  const rows = read('/proc/stat').split('\n');
  const ticks = [0,1].map(i => {
    const values = rows.find(line => line.startsWith('cpu' + i + ' ')).trim().split(/\s+/);
    // user, nice, system, idle, iowait, irq, softirq, steal.
    // guest and guest_nice are already included in the first two counters.
    const values8 = values.slice(1,9).map(Number);
    assert.ok(values8.length === 8 && values8.every(count));
    return values8;
  });
  const cpu = counters('/sys/fs/cgroup/cpu.stat');
  const memory = counters('/sys/fs/cgroup/memory.events');
  const [quota_us, period_us] = read('/sys/fs/cgroup/cpu.max').split(/\s+/).map(Number);
  assert.deepEqual({ quota_us, period_us, memory_bytes: Number(read('/sys/fs/cgroup/memory.max')) }, limits);
  return { elapsed_ms, ticks, throttled_us: Number(cpu.throttled_usec), throttles: Number(cpu.nr_throttled),
    periods: Number(cpu.nr_periods), oom_kills: Number(memory.oom_kill), memory_max_events: Number(memory.max) };
}

async function capture() {
  const runs = [];
  let start;
  for await (const text of createInterface({input: process.stdin, crlfDelay: Infinity})) {
    const line = /^(START|END) (\S+)(?: |$)/.exec(text);
    if (!line) continue;
    const [, action, label] = line;
    assert.ok(label === order[runs.length], 'Unexpected test order');
    if (action === 'START') {
      assert.ok(!start);
      start = sample();
    } else {
      assert.ok(start);
      const after = sample();
      const row = { label };
      for (const key of Object.keys(start)) {
        row[key] = key === 'ticks'
          ? after.ticks.map((cpu,i) => cpu.map((n, j) => n - start.ticks[i][j]))
          : after[key] - start[key];
      }
      runs.push(row);
      start = null;
    }
  }
  assert.ok(!start);
  return { series, limits, runs };
}

const file = '../docs/backend-benchmarks/host-' + series + '.json';
const data = args.capture ? await capture() : JSON.parse(read(args.file ?? new URL(file, import.meta.url)));
fields(data, 'limits series runs');
assert.equal(data.series, series);
assert.deepEqual(data.limits, limits);
assert.deepEqual(data.runs.map(r => r.label), order);
const report = [];
for (const row of data.runs) {
  fields(row, 'label elapsed_ms ticks throttled_us throttles periods oom_kills memory_max_events');
  const { label, ticks, ...stats } = row;
  assert.ok(Object.values(stats).every(count) && stats.elapsed_ms > 0);
  assert.ok(ticks.length === 2 && ticks.every(v => Array.isArray(v) && v.length === 8));
  for (const cpu of ticks) {
    // Linux documents that iowait can occasionally go backwards.
    assert.ok(cpu.every((n,i) => i === 4 ? Number.isSafeInteger(n) : count(n)));
  }
  // Both raw CPU counters are available in every panel. The constrained
  // application and its database share CPU 0 in the single-core repeat.
  const all = ['narrow', 'lease', 'lease-recheck'].includes(series) ? ticks[0] : ticks[0].map((n, j) => n + ticks[1][j]);
  const sum = all.reduce((a,b) => a+b,0);
  assert.ok(sum > 0 && all[7] <= sum);
  const rate = j => (100 * all[j] / sum).toFixed(2);
  report.push([label, stats.elapsed_ms, rate(7), rate(4), stats.throttles, stats.periods,
    (stats.throttled_us/1000).toFixed(1), stats.memory_max_events, stats.oom_kills].join(' | '));
}
if (args.capture) console.log(JSON.stringify(data));
else {
  console.log('| 轮次 | 进程窗口 ms | steal % | iowait % | 限流次数 | 周期 | 限流 ms | 内存上限事件 | OOM 终止 |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const line of report) console.log('| ' + line + ' |');
}
