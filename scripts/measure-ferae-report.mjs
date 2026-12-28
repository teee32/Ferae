#!/usr/bin/env node
// Offline replay of the published, rounded samples. No service or database.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const data = JSON.parse(await readFile(process.argv[2] ??
  new URL('../docs/architecture/performance-samples.json', import.meta.url), 'utf8'));
assert.equal(data.kind, 'ferae-performance-v1');
const { builds, service, processors, agent } = data;

function table(name, groups) {
  console.log('\n' + name + '  P50 / P95');
  console.log(['项目', '每组 n', ...Object.keys(groups)].join('\t'));
  return (label, extract) => {
    let count;
    const cells = Object.values(groups).map(runs => {
      const values = runs.flatMap(extract).sort((a, b) => a - b);
      assert.ok(values.length && values.every(v => Number.isFinite(v) && v >= 0), label);
      count ??= values.length;
      assert.equal(values.length, count, label);
      return [.5, .95].map(p => values[Math.ceil(p * count) - 1].toFixed(2)).join(' / ');
    });
    console.log([label, count, ...cells].join('\t'));
  };
}

function serviceReport({ builds, service }, { versions, rounds, order, title }) {
  for (const version of versions) {
    assert.match(builds[version].source_id, /^[0-9a-f]{64}$/);
    assert.match(builds[version].build_id ?? builds[version].compiled_sha256, /^[0-9a-f]{64}$/);
  }
  const groups = Object.fromEntries(versions.map(key => [key, service.runs.filter(run => run.version === key)]));
  for (const values of Object.values(groups)) assert.deepEqual(values.map(r => r.round), rounds);
  assert.equal(service.runs.map(r => r.version).join(' '), order, 'Unbalanced service order');
  assert.equal(service.transfer.bytes, 128 * 2 ** 20);
  assert.match(service.transfer.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(service.batch, { files: 12, jobs: 36, bytes: 277224, blocks: 192 });
  for (const run of service.runs) {
    assert.equal(run.ready_ms.length, 4);
    assert.equal(run.transfer.put_ms.length, 16);
    assert.equal(run.sql_page_ms.length, 80);
    assert.equal(run.events.cancel_ms.length, 4);
    assert.equal(run.events.first_ms.length, 16);
    assert.equal(run.events.terminal_ms.length, 16);
    for (const load of [run.reads, run.concurrent]) {
      for (const key of ['repeat_search_ms', 'varied_search_ms', 'blocks_ms', 'position_ms']) assert.equal(load[key].length, 24);
    }
    for (const task of Object.values(run.batch.tasks)) {
      assert.equal(task.wait_ms.length, service.batch.files);
      assert.equal(task.run_ms.length, service.batch.files);
    }
  }
  const api = table(title, groups);
  api('首次迁移与 API 就绪 ms', x => x.bootstrap_ms);
  api('含 Worker 的进程就绪 ms', x => x.ready_ms);
  api('空闲末应用 RSS MiB', x => x.windows.idle.app_end / 2 ** 20);
  api('空闲应用单核 CPU %', x => x.windows.idle.app_cpu_ms / x.windows.idle.ms * 100);
  api('分片 PUT ms', x => x.transfer.put_ms);
  api('断点续传 API 重启 ms', x => x.transfer.restart_ms);
  api('组装至回执 ms', x => x.transfer.publish_ms);
  api('SSE 首帧 ms', x => x.events.first_ms);
  api('取消 HTTP ms', x => x.events.cancel_ms);
  api('发起取消至 SSE 完成 ms', x => x.events.terminal_ms);
  api('导入清单 ms', x => x.batch.manifest_ms);
  api('单件原件保存 ms', x => x.batch.upload_ms);
  api('全部原件保存 ms', x => x.batch.uploaded_ms);
  api('全部索引完成 ms', x => x.batch.indexed_ms);
  api('批次任务/秒', x => service.batch.jobs * 1000 / x.batch.indexed_ms);
  for (const kind of ['parse', 'structure', 'lexical']) {
    api(kind + ' 排队 ms', x => x.batch.tasks[kind].wait_ms);
    api(kind + ' 执行 ms', x => x.batch.tasks[kind].run_ms);
  }
  api('批次和读取应用 CPU ms', x => x.windows.batch_and_reads.app_cpu_ms);
  api('批次和读取数据库 CPU ms', x => x.windows.batch_and_reads.db_cpu_ms);
  api('批次和读取应用峰值 MiB', x => x.windows.batch_and_reads.app_peak / 2 ** 20);
  for (const key of ['concurrent', 'reads']) {
    const operations = ['repeat_search_ms', 'varied_search_ms', 'blocks_ms', 'position_ms'];
    api(key + ' 请求/秒', x => operations.reduce((n, k) => n + x[key][k].length, 0) * 1000 / x[key].elapsed_ms);
    for (const call of operations) api(key + ' ' + call, x => x[key][call]);
  }
  api('SQL 原文分页 ms', x => x.sql_page_ms);
  return groups;
}

const groups = serviceReport(data, {
  versions: ['main', 'foundation', 'ferae'], rounds: [1, 2, 3], title: 'HTTP 和 SQL',
  order: 'foundation ferae main ferae main foundation main foundation ferae',
});
const recovery = groups.ferae.at(-1).recovery;
assert.ok(recovery.new_lease && recovery.retry_ms >= 59_000 && recovery.repeated_blocks === 8, 'Incomplete recovery');
const arms = Object.fromEntries(['B', 'J'].map(id => [id, processors.runs.filter(r => r.arm === id)]));
const n = processors.controls.paired_rounds;
assert.equal(n, 4);
assert.match(processors.canonical_output_sha256, /^[0-9a-f]{64}$/);
assert.deepEqual([processors.files, processors.bytes, processors.blocks, processors.jobs], [23, 10188336, 5683, 64]);
assert.equal(processors.corpus.length, processors.files);
for (const key of ['batch_slots', 'processing_slots', 'pool', 'old_space_mib']) {
  assert.equal(processors.controls[key], service.controls[key], key);
}
assert.equal(processors.runs.map(r => r.arm).join(''), 'BJJB'.repeat(n / 2));
for (const rows of Object.values(arms)) assert.deepEqual(rows.map(r => r.round), Array.from({ length: n }, (_, i) => i + 1));
const pair = table('TypeScript 和 Rust', arms);
pair('上传到索引 ms', x => x.wall_ms);
pair('队列任务/秒', x => processors.jobs * 1000 / x.wall_ms);
pair('应用树 CPU ms', x => x.app_cpu_ms);
pair('数据库 CPU ms', x => x.db_cpu_ms);
pair('应用树峰值 MiB', x => x.app_peak / 2 ** 20);
pair('WAL MiB', x => x.wal_bytes / 2 ** 20);
for (const metric of Object.keys(arms.B[0].modules).sort()) pair(metric + ' ms', x => x.modules[metric]);
assert.equal(agent.source_id, builds.ferae.source_id);
assert.equal(agent.n, 10);
assert.equal(agent.group_1.length, agent.n);
assert.equal(agent.group_4.length, agent.n);
const schedule = table('Agent 调度', { single: agent.group_1, four: agent.group_4 });
for (const metric of ['submit_ms', 'first_ms', 'last_ms', 'done_ms', 'cpu_ms']) schedule(metric, x => x[metric]);
console.log('四任务共同运行窗口', agent.group_4.filter(row => row.overlap_ms > 0).length, '/', agent.n);
const idle = data.idle_diagnostic;
assert.equal(idle.source_id, builds.ferae.source_id);
assert.equal(idle.build_id, builds.ferae.build_id);
assert.equal(idle.runs.map(r => r.mode).join(' '), 'off research agent executor all all executor agent research off');
console.log('\n空闲数据库调用\t窗口 ms\t次数\tBEGIN\tCOMMIT');
for (const { mode, ms, count, calls } of idle.runs) {
  assert.ok(Number.isFinite(ms) && ms >= 4990);
  assert.ok(Object.values(calls).every(n => Number.isSafeInteger(n) && n >= 0));
  assert.equal(count, Object.values(calls).reduce((total, n) => total + n, 0));
  console.log([mode, ms, count, calls.BEGIN, calls.COMMIT].join('\t'));
}

// A second, independently ordered series. Keep the original measurements
// and worker recovery check above so regressions remain visible.
const followUp = JSON.parse(await readFile(process.argv[3] ??
  new URL('../docs/architecture/recheck-samples.json', import.meta.url), 'utf8'));
assert.equal(followUp.kind, 'ferae-service-recheck-v1');
for (const version of ['main', 'foundation']) assert.deepEqual(followUp.builds[version], builds[version]);
assert.deepEqual(followUp.service.transfer, service.transfer);
assert.deepEqual(followUp.service.controls, { ...service.controls, harness_cpus: '0' });
assert.match(followUp.service.harness_sha256, /^[0-9a-f]{64}$/);
assert.equal(followUp.builds.before.source_id, '8a6203097e6dc4cd9ee6cddda691bb637491e28ecce1513ddf934605b5d6b803');
assert.equal(followUp.builds.after.source_id, '8f9ec42238be3741249a73857df61f80ab2d4dcdc3db617bc5994a26808a9b0d');
assert.notEqual(followUp.builds.before.build_id, followUp.builds.after.build_id);
serviceReport(followUp, {
  versions: ['main', 'foundation', 'before', 'after'], rounds: [1, 2, 3, 4], title: '四版交叉复测',
  order: 'main foundation after before foundation before main after before after foundation main after main before foundation',
});

// The long read series keeps per-process percentiles. Each arm has three
// windows. Their median is distinct from a pooled request percentile.
const reads = JSON.parse(await readFile(process.argv[4] ??
  new URL('../docs/architecture/read-samples.json', import.meta.url), 'utf8'));
assert.equal(reads.kind, 'ferae-read-series-v1');
assert.match(reads.harness_sha256, /^[0-9a-f]{64}$/);
assert.deepEqual(reads.controls, { ...followUp.service.controls, recovery: false, read_rounds: 512 });
assert.deepEqual(reads.batch, service.batch);
assert.deepEqual(reads.transfer, service.transfer);
assert.equal(reads.runs.map(r => r.version).join(' '),
  'foundation after before before foundation after after before foundation');
const operations = ['repeat_search_ms', 'varied_search_ms', 'blocks_ms', 'position_ms'];
const versions = ['foundation', 'before', 'after'];
const series = Object.fromEntries(versions.map(id => [id, reads.runs.filter(r => r.version === id)]));
assert.equal(new Set(reads.runs.map(run => run.report_sha256)).size, reads.runs.length);
for (const version of versions) {
  assert.deepEqual(reads.builds[version], followUp.builds[version]);
  assert.deepEqual(series[version].map(r => r.round), [1, 2, 3]);
  for (const run of series[version]) {
    assert.match(run.report_sha256, /^[0-9a-f]{64}$/);
    for (const key of ['elapsed_ms', 'app_cpu_ms', 'db_cpu_ms', 'app_peak_bytes'])
      assert.ok(Number.isFinite(run[key]) && run[key] > 0, key);
    for (const key of operations) {
      const { n, p50, p95, max } = run[key];
      assert.equal(n, reads.controls.read_rounds);
      assert.ok([p50, p95, max].every(Number.isFinite) && 0 <= p50 && p50 <= p95 && p95 <= max, key);
    }
  }
}
const windows = table('索引后长窗口，每版三个进程', series);
windows('请求/秒', run => operations.length * reads.controls.read_rounds * 1000 / run.elapsed_ms);
windows('应用 CPU ms', run => run.app_cpu_ms);
windows('数据库 CPU ms', run => run.db_cpu_ms);
windows('应用峰值 MiB', run => run.app_peak_bytes / 2 ** 20);
for (const key of operations) {
  windows(key + ' 每轮 P50', run => run[key].p50);
  windows(key + ' 每轮 P95', run => run[key].p95);
}
