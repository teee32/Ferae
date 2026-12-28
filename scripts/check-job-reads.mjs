// Job GET measurements. The benchmark asserts permissions, payloads and shape
// before exporting timings. Never forward HTTP bodies or session identifiers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: {
  narrow: { type: 'boolean' }, file: { type: 'string' },
  'enforce-ts': { type: 'boolean' },
} });
const input = name => readFileSync(name, 'utf8').trim();
const arm = args.narrow ? 'r' : 'q';
const candidate = arm.toUpperCase();
// Source IDs are SHA-256 of the original revision strings, never Git targets.
const ids = {
  a: '14aefad750bb98c2fa4c43e92e6cfa967aad26e63a4d41e0887bfacc0f445293',
  n: '5181e56fd3047801c036b622caf3aac91758f05fa78befc047d036c30085853d',
  [arm]: args.narrow ? '9662dd55f5569bf9b3aa16970c0e9641d4cafb19d50ad7cdc3468f509791b307' : '876fe208c855afcc9306fea69ea0c1d228df9711f68a9bcc1e05862e5605156f',
};
const tool = '6d8960b82c59d59682ffb4bb8012e2b21e42e77c4fcd5a4a14e49b9ee00f0181';
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const order = 'a1 n1 x1 n2 x2 a2 x3 a3 n3 x4 n4 a4 n5 a5 x5 a6 x6 n6'.replaceAll('x', arm).split(' ');
const fields = (obj, names) => assert.deepEqual(Object.keys(obj).sort(), names.split(' ').sort());
const rank = (xs, p) => [...xs].sort((a, b) => a-b)[Math.ceil(xs.length*p)-1];
const pair = xs => [rank(xs, 0.5), rank(xs, 0.95)].map(v => v.toFixed(2)).join(' / ');

const file = 'job-reads' + (args.narrow ? '-narrow' : '') + '.json';
const published = new URL('../docs/architecture/' + file, import.meta.url);
// Pin the published samples themselves. Replays remain independent of
// changes to the active driver; every input must still name the original tool.
assert.equal(digest(published), args.narrow
  ? 'ac8a3fb4794b7b6cf70d1b6b372409191da78000fd6386fdb6c931ec8acd6d1f'
  : 'b6a5d0b5eff7182dde6dd1bf5fbaa22e0b905a1b61f326c97dde56abe63c4e10');
const data = JSON.parse(input(args.file ?? published));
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
// A supplied copy may differ in whitespace, never in a measured value.
if (args.file) assert.deepEqual(data, JSON.parse(input(published)), 'Sample was modified');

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
