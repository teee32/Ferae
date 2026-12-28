// Offline opt-in on Linux with a disposable PostgreSQL database. Only Reading
// launches the original programs, after pinning the uploaded ZIP and grants.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { bundlePython, readPythonLock } from '../../domain-sdk/python-bundle/index.js';
import { connectPluginAdmin } from '../../domain-sdk/plugin-admin.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';

const cache = resolve(process.env.VIBE_PLUGIN_WHEEL_CACHE ?? 'work/python-bundle/cache');
const examples = 'domain-sdk/python-bundle/examples/';
const cases = [{
  name: 'markdown', kind: 'markdown', input: '# Field notes\n\n**Measure** twice.\n',
  archive: '604fc04271db6c0cf6748730ad9d63511e32a02d1125490ebfb47ba5195571ac',
  output: 'c638f4f41b44ea4fb140ac62d55e81dc062fa069dd6b179930d73f2ebd2a7c18',
  result: /<h1>Field notes<\/h1>\s*<p><strong>Measure<\/strong> twice\.<\/p>/,
}, {
  name: 'pygments', kind: 'py', input: 'def area(side):\n    return side * side\n',
  archive: 'b5d409236da55ef05e84122eba5745fe672318e59c42c8baa6426b800e1d906b',
  output: '701ac15392253b65b781c3f134e6a03edf33a270b9628de812deddc7587e0f8b',
  result: /<span class="k">def<\/span>.*<span class="nf">area<\/span>/,
}];

test('an original platform-specific PyYAML wheel fails closed before execution', async () => {
  const pin = {
    name: 'PyYAML', version: '6.0.3',
    file: 'pyyaml-6.0.3-cp313-cp313-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl',
    sha256: '0f29edc409a6392443abf94b9cf89ce99889a1dd5376d94316ae5145dfedd5d6',
  };
  const lock = await readPythonLock(examples + 'markdown.json');
  await assert.rejects(bundlePython({ ...lock, distribution: pin.name, wheels: [pin] }, cache), /py3-none-any/);
});

test('offline PyPI console scripts in Reading publish reviewed HTML and keep immutable history after disable', async t => {
  assert.equal(process.env.VIBE_INTEGRATION_TESTS, '1');
  assert.equal(process.env.VIBE_PLUGIN_REQUIRE_SANDBOX, '1');
  process.env.VIBE_PLUGIN_SANDBOX = 'bubblewrap';
  const dir = await mkdtemp(join(tmpdir(), 'reading-wheels-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { app, owner } = await fixture(t, { agentWorker: true });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = origin + '/api/v1';
  const admin = connectPluginAdmin({ api, headers: owner });
  const project = await client(app, owner).request('POST', 'projects', { title: 'Offline wheels', visibility: 'private' }, 201);
  const sdk = connectReading({ project_id: project.id, api, headers: owner });
  const run = promisify(execFile);
  const env = { PATH: process.env.PATH, TMPDIR: dir };
  for (const sample of cases) await t.test(sample.name, async () => {
    const zip = join(dir, sample.name + '.zip'), file = examples + sample.name + '.json';
    const lock = await readPythonLock(file);
    const built = await run(process.execPath, ['--import', 'tsx', 'domain-sdk/python-bundle/cli.ts', file, cache, '--out', zip], { env });
    const review = JSON.parse(built.stdout);
    assert.equal(review.archive_sha256, sample.archive);
    assert.equal(review.archive_sha256, digest(await readFile(zip)));
    assert.equal(review.executed, false);
    assert.ok(review.releases[0].license_files.length);
    const upload = await run(process.execPath, ['--import', 'tsx', 'domain-sdk/plugin-cli.ts', 'upload', zip], {
      env: { ...env, VIBE_SESSION: owner.cookie.slice('vibe_session='.length), VIBE_ORIGIN: origin, VIBE_PUBLIC_ORIGIN: owner.origin },
    });
    const pkg = JSON.parse(upload.stdout);
    assert.equal(pkg.source.sha256, sample.archive);
    assert.equal(pkg.digest, review.package_sha256);
    assert.equal(pkg.model.execution.tools[0].dependencies[0].sha256, lock.wheels[0].sha256);
    const staged = await admin.stage(pkg.id);
    assert.deepEqual(staged.permissions, {});
    const ready = await admin.grant(staged.id, { version: staged.version, skills: [],
      execution: { tools: [lock.name], environments: ['bubblewrap'] } });
    const active = await admin.enable(ready.id, ready.version, ready.catalog_digest);
    const input = await sdk.save({ kind: sample.kind }, sample.input);
    const task = { kind: 'tool', key: 'convert', tool: lock.name, goal: 'Prepare HTML', version: pkg.digest,
      installation_id: active.id, environment: 'bubblewrap', input_version_ids: [input.id] };
    const start = () => sdk.agents.start({ goal: 'Publish HTML', tasks: [task] });
    const group = await start();
    const result = await until(() => sdk.agents.show(group.id), row => ['failed', 'succeeded', 'cancelled'].includes(row.status));
    assert.equal(result.status, 'succeeded', result.tasks[0].error_code);
    const { report } = (await sdk.agents.execution(group.id, result.tasks[0].run_id)).items[0];
    assert.equal(report.exit_code, 0);
    assert.equal(report.runtime, 'python');
    assert.equal(report.inputs[0].version_id, input.id);
    assert.equal(report.dependencies[0].sha256, lock.wheels[0].sha256);
    const version = result.tasks[0].result.version_id;
    assert.equal((await sdk.version(version)).kind, 'html');
    const bytes = Buffer.from(await sdk.download(version));
    assert.match(bytes.toString('utf8'), sample.result);
    assert.equal(digest(bytes), sample.output);
    await admin.disable(active.id, active.version);
    await assert.rejects(start(), { status: 409 });
    assert.deepEqual(Buffer.from(await sdk.download(version)), bytes);
    t.diagnostic(JSON.stringify({ tool: lock.name, output_bytes: bytes.length, sha256: digest(bytes), ms: report.execution_ms }));
  });
});
