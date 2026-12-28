// Offline regression checks. Only the separately invoked integration drivers start a service.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const run = (script, args, env = {}) => spawnSync(process.execPath, ['scripts/' + script + '.mjs', ...args], {
  cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, timeout: 15_000,
});
const check = (...args) => run('check-job-reads', args);

test('published job-read samples retain both historical P95 decisions', () => {
  assert.equal(check('--enforce-ts').status, 2);
  assert.equal(check('--narrow', '--enforce-ts').status, 0);
});
test('historical sample provenance, order and driver digest are mandatory', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'ferae-job-reads-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const data = JSON.parse(await readFile(join(root, 'docs/architecture/job-reads.json'), 'utf8'));
  const path = join(temp, 'sample.json');
  const probe = async value => {
    await writeFile(path, JSON.stringify(value));
    return check('--file', path).status;
  };
  assert.equal(await probe(data), 0);
  assert.equal(await probe({ ...data, tool: '0'.repeat(64) }), 1);
  assert.equal(await probe({ ...data, results: data.results.toReversed() }), 1);
  assert.equal(await probe({ ...data, ids: { ...data.ids, a: '0'.repeat(64) } }), 1);
  const altered = structuredClone(data);
  altered.results[0].samples[0][1] += 0.1;
  assert.equal(await probe(altered), 1);
  const packed = check('--pack', temp, '--driver', path);
  assert.equal(packed.status, 1);
  assert.match(packed.stderr, /Unknown option '--pack'/);
});
test('service measurements refuse ordinary databases before setup', () => {
  for (const [script, args] of [['measure-ferae', ['--report', 'unused.json']], ['measure-ferae-idle', ['--mode', 'off']],
    ['benchmark-mixed', ['--matched']], ['benchmark-job-read', ['0']]]) {
    const result = run(script, args, {
      FERAE_INTEGRATION_TESTS: '1', DATABASE_URL: 'postgresql://127.0.0.1:1/ordinary',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /name ends in _test/);
  }
});
test('extended read measurements reject unbounded work and smoke runs', () => {
  for (const options of [['23'], ['1025'], ['24.5'], ['512', '--smoke']]) {
    const result = run('measure-ferae', ['--report', 'unused.json', '--read-rounds', ...options]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /24\.\.1024 only for full runs/);
  }
});
test('paired measurements require balanced rounds and a compiled candidate', () => {
  const runPaired = args => run('benchmark-processing-matrix', ['--smoke', '--paired', ...args]);
  assert.match(runPaired(['3', '--compiled']).stderr, /even number of rounds/);
  assert.match(runPaired(['2']).stderr, /--paired N --compiled/);
  assert.match(runPaired(['2', '--compiled', '--local', '--corpus', 'unused']).stderr, /--local or --corpus/);
});
test('the published service, processor and Agent measurements replay only with complete runs', async t => {
  const result = run('measure-ferae-report', []);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /四任务共同运行窗口 10 \/ 10/);
  const temp = await mkdtemp(join(tmpdir(), 'ferae-samples-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'samples.json');
  const original = await readFile(join(root, 'docs/architecture/performance-samples.json'), 'utf8');
  for (const mutate of [
    data => data.service.runs[0].transfer.put_ms.pop(),
    data => { data.service.runs.at(-1).recovery.new_lease = false; },
    data => { data.processors.runs[1].arm = 'B'; },
    data => data.agent.group_4.pop(),
  ]) {
    const data = JSON.parse(original);
    mutate(data);
    await writeFile(path, JSON.stringify(data));
    assert.equal(run('measure-ferae-report', [path]).status, 1);
  }
});

test('service recheck preserves the two baselines, input, CPU controls and crossover order', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'ferae-recheck-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'recheck.json');
  const original = await readFile(join(root, 'docs/architecture/recheck-samples.json'), 'utf8');
  const replay = () => run('measure-ferae-report', ['docs/architecture/performance-samples.json', path]);
  await writeFile(path, original);
  const result = replay();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /四版交叉复测/);
  for (const mutate of [
    data => { data.builds.foundation.compiled_sha256 = '0'.repeat(64); },
    data => { data.builds.before.source_id = '0'.repeat(64); },
    data => { data.service.transfer.sha256 = '0'.repeat(64); },
    data => { data.service.controls.service_cpus = '1,2'; },
    data => data.service.runs.at(-1).events.terminal_ms.pop(),
    data => data.service.runs.splice(0, 2, ...data.service.runs.slice(0, 2).reverse()),
  ]) {
    const data = JSON.parse(original);
    mutate(data);
    await writeFile(path, JSON.stringify(data));
    assert.equal(replay().status, 1);
  }
});

test('sustained reads need independent balanced runs with equal controls and complete timings', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'ferae-reads-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'reads.json');
  const original = await readFile(join(root, 'docs/architecture/read-samples.json'), 'utf8');
  const replay = () => run('measure-ferae-report', [
    'docs/architecture/performance-samples.json', 'docs/architecture/recheck-samples.json', path,
  ]);
  await writeFile(path, original);
  const result = replay();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /索引后长窗口/);
  for (const mutate of [
    d => { d.controls.http_concurrency++; },
    d => { d.runs[1].report_sha256 = d.runs[0].report_sha256; },
    d => { d.runs[0].blocks_ms.n--; },
    d => { d.runs[1].position_ms.p95 = -1; },
    d => { d.runs[2].elapsed_ms = null; },
    d => d.runs.reverse(),
  ]) {
    const data = JSON.parse(original);
    mutate(data);
    await writeFile(path, JSON.stringify(data));
    assert.equal(replay().status, 1);
  }
});
