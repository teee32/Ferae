// Explicit opt-in only. Reads previously reviewed original npm tarballs.
// No registry access and no package manager. The only program execution is
// through Reading's real approved Bubblewrap environment after installation.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { unzipSync, zipSync } from 'fflate';
import { connectPluginAdmin } from '../../domain-sdk/plugin-admin.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';

// A distinct, explicitly repackaged installation. The fixture contains only
// public synthetic records, never a user's library or a database export.
async function readBundledGraph(t, { admin, sdk, zip, initial, digestBefore, catalog }) {
  const { agents } = sdk;
  const files = unzipSync(await readFile(zip));
  const sample = { name: 'Exposure A', entityType: 'experiment', observations: ['Cooling stabilized at 12 C.'] };
  const relation = { from: sample.name, to: 'Notebook B', relationType: 'recorded in' };
  const records = [
    { type: 'entity', ...sample },
    { type: 'entity', name: relation.to, entityType: 'note', observations: ['Not a matching observation.'] },
    { type: 'relation', ...relation },
  ];
  // In Memory 2.2.4 the default path is beside dist/index.js. It remains
  // read-only. All original JS, notices and offline dependencies are intact.
  const graphFile = 'dist/memory.jsonl';
  assert.ok(!Object.hasOwn(files, graphFile));
  const seeded = zipSync({ ...files, [graphFile]: Buffer.from(records.map(row => JSON.stringify(row)).join('\n') + '\n') },
    { level: 0, mtime: new Date(2026, 0, 1, 8) });
  const check = unzipSync(seeded);
  delete check[graphFile];
  assert.deepEqual(check, files);
  assert.equal(digest(seeded), '7526ce988e4e8703edcf3a02eac67018d95fc26bca74b9ed60100e8809eb585d');
  const pkg = await admin.upload(new File([seeded], 'with-graph.zip'));
  assert.equal(pkg.digest, '386e387ca3d44c8a397ed33c5f1ac6b714e31b7265afa4974803b2018f87ef77');
  assert.notEqual(pkg.digest, digestBefore);
  assert.equal(pkg.model.version, '2.2.4');
  const staged = await admin.stage(pkg.id);
  assert.deepEqual(staged.permissions, {});
  assert.equal((await admin.stage(pkg.id)).id, staged.id);
  assert.equal((await admin.show(initial.id)).state, 'enabled');
  const source = { key: 'search', kind: 'tool', goal: 'Search reviewed records', tool: 'memory',
    installation_id: staged.id, version: pkg.digest, environment: 'bubblewrap', mcp: {
      action: 'call', name: 'search_nodes', arguments: { query: 'cooling' }, catalog_digest: catalog,
    } };
  const group = { goal: 'Share a selected result with the report writer', tasks: [
    source, { key: 'report', kind: 'tool', tool: 'research.report', goal: 'Thermal notes',
      depends_on: [source.key], share_from: [source.key], approval: true },
  ] };
  await assert.rejects(agents.start(group), { code: 'plugin_not_enabled' });
  const ready = await admin.grant(staged.id, { version: staged.version, skills: [],
    execution: { tools: ['memory'], environments: ['bubblewrap'] } });
  const enabled = await admin.enable(ready.id, ready.version, ready.catalog_digest);
  const previous = await admin.show(initial.id);
  assert.equal(previous.state, 'disabled');
  const listed = await agents.start({ goal: 'Review tools', tasks: [{ ...source, mcp: { action: 'list' } }] });
  const finish = id => until(() => agents.show(id), g => g.status !== 'running');
  const list = await finish(listed.id);
  assert.equal(list.status, 'succeeded', list.tasks[0].error_code);
  const reviewed = (await agents.execution(list.id, list.tasks[0].run_id)).items[0].report.mcp;
  assert.equal(reviewed.catalog_digest, catalog);
  assert.ok(reviewed.tools.some(tool => tool.name === 'search_nodes'));
  const snapshot = await finish((await agents.start(group)).id);
  const [search, pending] = snapshot.tasks;
  assert.equal(search.status, 'succeeded', search.error_code);
  assert.equal(pending.status, 'waiting_approval');
  assert.equal(pending.attempts, 0);
  const graph = JSON.parse(search.result.text.split('\n').at(-1));
  assert.deepEqual(graph, { entities: [sample], relations: [relation] });
  const trace = await agents.execution(snapshot.id, search.run_id);
  assert.equal(trace.items[0].report.digest, pkg.digest);
  assert.deepEqual(trace.items[0].report.inputs, []);
  await agents.act(snapshot.id, { action: 'approve', task_key: pending.key, revision: snapshot.revision });
  const published = await finish(snapshot.id);
  assert.equal(published.status, 'succeeded', published.tasks[1].error_code);
  assert.equal(published.charged.tool_calls, 2);
  const version = await sdk.version(published.tasks[1].result.version_id);
  const bytes = Buffer.from(await sdk.download(version.id));
  assert.equal(version.sha256, digest(bytes));
  assert.equal(version.sha256, 'a61514649f78fbdc3b1a5af6fdcda1c65a9f3d2741844bf031cb22e0aaf8db83');
  assert.equal(version.kind, 'markdown');
  assert.ok(bytes.toString().includes(sample.observations[0]));
  assert.ok(bytes.toString().includes(relation.to));
  assert.ok(!bytes.toString().includes(records[1].observations[0]));
  const restored = await admin.enable(previous.id, previous.version, previous.catalog_digest);
  assert.equal((await admin.show(enabled.id)).state, 'disabled');
  await assert.rejects(agents.start(group), { code: 'plugin_not_enabled' });
  const rollback = await finish((await agents.start({ goal: 'Check rollback', tasks: [{
    ...source, installation_id: restored.id, version: digestBefore,
  }] })).id);
  assert.equal(rollback.status, 'succeeded', rollback.tasks[0].error_code);
  assert.deepEqual(JSON.parse(rollback.tasks[0].result.text.split('\n').at(-1)), { entities: [], relations: [] });
  assert.deepEqual(Buffer.from(await sdk.download(version.id)), bytes);
  t.diagnostic(JSON.stringify({ package_sha256: pkg.digest, entry_sha256: digest(files['dist/index.js']),
    archive_sha256: digest(seeded), report_sha256: version.sha256, bytes: bytes.length }));
  return restored;
}

test('reproduce the audited Memory ZIP, upload via the CLI and call the reviewed catalog in Reading', async t => {
  assert.equal(process.env.VIBE_INTEGRATION_TESTS, '1');
  assert.equal(process.env.VIBE_PLUGIN_REQUIRE_SANDBOX, '1');
  process.env.VIBE_PLUGIN_SANDBOX = 'bubblewrap';
  const dir = await mkdtemp(join(tmpdir(), 'reading-memory-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cache = resolve(process.env.VIBE_PLUGIN_MEMORY_CACHE ?? 'work/platform-memory');
  const releases = JSON.parse(await readFile('tests/fixtures/plugin-memory/releases.json', 'utf8'));
  const lock = join(dir, 'memory.json'), zip = join(dir, 'memory-2.2.4.zip');
  await writeFile(lock, JSON.stringify({
    name: 'memory', server: '@modelcontextprotocol/server-memory', entry: 'dist/index.js', releases,
  }));
  const run = promisify(execFile);
  const env = { PATH: process.env.PATH, TMPDIR: dir };
  const built = await run(process.execPath, ['--import', 'tsx', 'domain-sdk/stdio-bundle/cli.ts', lock, cache, '--out', zip], { env });
  const review = JSON.parse(built.stdout);
  assert.equal(review.executed, false);
  assert.equal(review.archive_sha256, 'd77192e581d99ef89cbe0e05ddd729472331e1bb394ceda206ef8ef472353723');
  assert.equal(review.package_sha256, 'b550cec96ff817f598a878ad58596575e48bff5c4f14e5f6f1af3d72c272251e');
  assert.equal(digest(await readFile(zip)), review.archive_sha256);
  assert.equal(review.releases.length, 8);
  assert.ok(review.releases.every(r => r.license_files.includes('LICENSE')));
  const { app, owner } = await fixture(t, { agentWorker: true });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = origin + '/api/v1';
  const admin = connectPluginAdmin({ api, headers: owner });
  const upload = await run(process.execPath, ['--import', 'tsx', 'domain-sdk/plugin-cli.ts', 'upload', zip], {
    env: { ...env, VIBE_SESSION: owner.cookie.slice('vibe_session='.length), VIBE_ORIGIN: origin, VIBE_PUBLIC_ORIGIN: owner.origin },
  });
  const pkg = JSON.parse(upload.stdout);
  assert.equal(pkg.digest, review.package_sha256);
  assert.equal(pkg.source.sha256, review.archive_sha256);
  assert.equal(pkg.model.execution.tools[0].dependencies.length, 7);
  assert.equal((await admin.list()).items.length, 0);
  const staged = await admin.stage(pkg.id);
  const ready = await admin.grant(staged.id, { version: staged.version, skills: [],
    execution: { tools: ['memory'], environments: ['bubblewrap'] } });
  const active = await admin.enable(ready.id, ready.version, ready.catalog_digest);
  const project = await client(app, owner).request('POST', 'projects', { title: 'Offline stdio', visibility: 'private' }, 201);
  const sdk = connectReading({ project_id: project.id, api, headers: owner });
  const { agents } = sdk;
  async function task(mcp) {
    const group = await agents.start({ goal: 'Read reviewed Memory', tasks: [{
      kind: 'tool', key: 'memory', tool: 'memory', goal: 'Read Memory', version: pkg.digest,
      installation_id: active.id, environment: 'bubblewrap', input_version_ids: [], mcp,
    }] });
    const result = await until(() => agents.show(group.id), row => ['failed', 'succeeded', 'cancelled'].includes(row.status));
    assert.equal(result.status, 'succeeded', result.tasks[0].error_code);
    return { group: group.id, task: result.tasks[0] };
  }
  const listed = await task({ action: 'list' });
  const { report } = (await agents.execution(listed.group, listed.task.run_id)).items[0];
  const { catalog_digest, tools } = report.mcp;
  assert.equal(catalog_digest, '81db469bfe6897e108345dcc105ac2e5d52cbef6975d361b87adb7a131f923f7');
  assert.equal(tools.length, 9);
  const called = await task({ action: 'call', name: 'read_graph', arguments: {}, catalog_digest });
  assert.deepEqual(JSON.parse(called.task.result.text.split('\n').at(-1)), { entities: [], relations: [] });
  const restored = await readBundledGraph(t, { admin, sdk, zip, initial: active, digestBefore: pkg.digest, catalog: catalog_digest });
  await admin.disable(restored.id, restored.version);
  t.diagnostic(JSON.stringify({ tools: tools.length, catalog_digest, archive_sha256: review.archive_sha256 }));
});
