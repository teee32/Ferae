// Job GET measurements. The benchmark asserts permissions, payloads and shape
// before exporting timings. Never forward HTTP bodies or session identifiers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: {
  narrow: { type: 'boolean' }, pack: { type: 'string' }, file: { type: 'string' }, driver: { type: 'string' },
  'enforce-ts': { type: 'boolean' },
} });
assert.ok(!args.pack || (!args.file && !args['enforce-ts']));
assert.ok(!args.driver || args.pack, '--driver belongs to --pack');
const input = name => readFileSync(name, 'utf8').trim();
const arm = args.narrow ? 'r' : 'q';
const candidate = arm.toUpperCase();
const ids = {
  a: 'c1a9360752fca8a096d10a9dcf28b7240635b0e2',
  n: 'e4bd25614a9a013a5d0c48898f6bea5d72dbc915',
  [arm]: args.narrow ? 'ad87f52a279ec65c1bdbe54226f95f0a2b784318' : '50a38e1e4f1ae640b3bd6c09987e305f238d80fb',
};
const tool = '6d8960b82c59d59682ffb4bb8012e2b21e42e77c4fcd5a4a14e49b9ee00f0181';
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const order = 'a1 n1 x1 n2 x2 a2 x3 a3 n3 x4 n4 a4 n5 a5 x5 a6 x6 n6'.replaceAll('x', arm).split(' ');
const fields = (obj, names) => assert.deepEqual(Object.keys(obj).sort(), names.split(' ').sort());
const rank = (xs, p) => [...xs].sort((a, b) => a-b)[Math.ceil(xs.length*p)-1];
const pair = xs => [rank(xs, 0.5), rank(xs, 0.95)].map(v => v.toFixed(2)).join(' / ');
function collect(dir) {
  // New raw captures of this historical comparison require the original
  // driver, even when packing from a newer API-only checkout.
  const driver = args.driver ?? new URL('./benchmark-job-read.mjs', import.meta.url);
  assert.equal(digest(driver), tool, 'Use --driver with the exact historical benchmark-job-read.mjs');
  assert.equal(input(join(dir, 'fixture')), tool + '  benchmark-job-read.mjs');
  assert.equal(input(join(dir, 'complete')), '');
  assert.deepEqual(input(join(dir, 'verified')).split('\n'), order.map(label => label + ' ' + ids[label[0]]));
  const results = order.map(label => {
    const lines = input(join(dir, label+'.raw')).split('\n').filter(row => row.startsWith('{"offset":'));
    assert.equal(lines.length, 1);
    const values = JSON.parse(lines[0]);
    assert.ok(!Object.hasOwn(values, 'label'));
    return { label, ...values };
  });
  return { ids, tool, results };
}

const file = 'job-reads' + (args.narrow ? '-narrow' : '') + '.json';
const published = new URL('../docs/backend-benchmarks/' + file, import.meta.url);
// Pin the published samples themselves. Replays remain independent of
// changes to the active driver; every input must still name the original tool.
if (!args.pack && !args.file) assert.equal(digest(published), args.narrow
  ? '0f0635aa794a386ad5df7654089ae67027ee2495ee7d4414cf5871b532f270f0'
  : '83b16f9864a4faa508a82d9cb70918fcb836e3f201631d39aeae8b4e8d96c520');
const data = args.pack ? collect(args.pack) : JSON.parse(input(args.file ?? published));
fields(data, 'ids tool results');
assert.deepEqual(data.ids, ids);
assert.equal(data.tool, tool);
assert.deepEqual(data.results.map(r => r.label), order);
for (const row of data.results) {
  fields(row, 'label samples offset rss waiting cpu_us loop_p95_ns');
  assert.equal(row.offset, (Number(row.label[1])-1)%3);
  assert.ok(Array.isArray(row.samples) && row.samples.length === 315);
  assert.ok(Number.isSafeInteger(row.waiting) && row.waiting >= 0);
  for (const value of [row.rss, row.cpu_us, row.loop_p95_ns]) assert.ok(Number.isSafeInteger(value) && value > 0);
  for (const values of row.samples) {
    assert.ok(Array.isArray(values) && values.length === 2);
    assert.ok(Number.isFinite(values[0]) && values[0] >= -5);
    assert.ok(Number.isFinite(values[1]) && values[1] > 0);
  }
}
if (args.pack) console.log(JSON.stringify(data));
else {
  const arms = Object.keys(ids).map(key => data.results.filter(r => r.label.startsWith(key)));
  let failures = 0;
  console.log('| 组别 | 每侧 n | A | N | ' + candidate + ' | A→' + candidate + ' P95 | N→' + candidate + ' P95 |');
  console.log('|---|---:|---:|---:|---:|---:|---:|');
  const delta = (a, b) => ((b/a-1)*100).toFixed(1)+'%';
  for (const early of [true, false]) {
    for (const [index, scope] of ['文档解析', '项目建议', '指定项目的解析'].entries()) {
      const groups = arms.map(rows => rows.flatMap(row => row.samples
        .filter((_, i) => (i<60) === early && (i+row.offset)%3 === index)
        .map(v => v[1])));
      assert.ok(groups.every(xs => xs.length === (early ? 120 : 510)));
      const [a, n, x] = groups.map(xs => rank(xs, 0.95));
      if (x > a*1.1) failures++;
      console.log('| ' + [scope + (early ? '启动' : '热读'), groups[0].length,
        ...groups.map(pair), delta(a,x), delta(n,x)].join(' | ')+' |');
    }
  }
  console.log('');
  for (const [i, rows] of arms.entries()) {
    console.log('-', Object.keys(ids)[i].toUpperCase(), '发出偏差 ms', pair(rows.flatMap(r => r.samples.map(v => v[0]))),
      '进程 CPU ms', pair(rows.map(r => r.cpu_us/1000)), '峰值 RSS MiB', (Math.max(...rows.map(r => r.rss))/1048576).toFixed(1),
      '池等待峰值', Math.max(...rows.map(r => r.waiting)), '事件循环 P95 ms', pair(rows.map(r => r.loop_p95_ns/1e6)));
  }
  console.log('\nA→' + candidate + ' P95 超过 10%', failures, '/ 6');
  if (args['enforce-ts'] && failures) process.exitCode=2;
}
