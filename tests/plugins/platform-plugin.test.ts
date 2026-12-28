import assert from 'node:assert/strict';
import memoryPins from '../fixtures/plugin-memory/artifacts.json' with { type: 'json' };
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCatalog } from './platform-marketplace-catalog.mjs';
import test from 'node:test';
import { zipSync } from 'fflate';
import { connectReading } from '../../domain-sdk/reading.js';
import type { AgentGroup, TaskSpec } from '../../server/platform/orchestration/types.js';
import { fixture } from '../domain/database.js';
import { client, until } from '../agents/platform-client.js';
import { refuseSensitiveReceipt } from './platform-sensitive-receipt.js';

test('Ferae executes approved offline packages and revokes publication and history independently', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1' || process.env.FERAE_PLUGIN_REQUIRE_SANDBOX !== '1',
}, async t => {
  const { app, db, member, owner, workspace } = await fixture(t, { agentWorker: true });
  const admin = client(app, owner);
  const { request } = client(app, member);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const { id: project } = await admin.request('POST', 'projects', { title: 'Plugin lab', visibility: 'private' }, 201);
  const editor = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0].id;
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'editor')", [project, editor]);
  const sdk = connectReading({ api, project_id: project, headers: member });
  const directory = 'tests/fixtures/plugin-skill-report/';
  const catalog = await mkdtemp(join(tmpdir(), 'ferae-offline-sources-'));
  t.after(() => rm(catalog, { recursive: true, force: true }));
  process.env.FERAE_PLUGIN_CATALOG_FILE = await createCatalog(catalog);
  const list = await admin.request('GET', 'plugin-catalog?q=Anthropic&ecosystem=agent-plugin');
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, 'report');
  const { sha256 } = list.items[0];
  const pkg = await admin.request('POST', 'plugin-catalog/report/preview', { sha256 }, 201);
  assert.equal(pkg.source.sha256, sha256);
  assert.equal(pkg.compatibility.level, 'environment');
  assert.equal((await admin.request('GET', 'plugins')).items.length, 0);
  const staged = await admin.request('POST', 'plugins', { package_id: pkg.id }, 201);
  const path = 'plugins/' + staged.id;
  assert.equal((await admin.request('POST', 'plugins', { package_id: pkg.id }, 201)).id, staged.id);
  const tool = pkg.model.execution.tools[0].name;
  const grant = { version: staged.version, skills: [], execution: { tools: [tool], environments: ['bubblewrap'] } };
  assert.equal(tool, 'generate_report');
  delete process.env.FERAE_PLUGIN_SANDBOX;
  await admin.request('PUT', path + '/grant', grant, 503);
  assert.equal((await request('GET', 'plugin-capabilities')).l2, false);
  process.env.FERAE_PLUGIN_SANDBOX = 'bubblewrap';
  const caps = await request('GET', 'plugin-capabilities');
  assert.equal(caps.l2, true);
  assert.ok(caps.programs.includes('python') && caps.programs.includes('node'));
  await request('PUT', path + '/grant', grant, 403);
  await admin.request('PUT', path + '/grant', { ...grant, execution: { ...grant.execution, tools: ['other'] } }, 422);
  await admin.request('PUT', path + '/grant', { ...grant, scripts: true }, 503);
  const installed = await admin.enable(path, grant);
  const history = await sdk.save({ kind: 'json' }, JSON.stringify({ history: [{ iteration: 1, description: 'Ferae report' }] }));
  const root = 'projects/' + project;
  const options = await request('GET', root + '/agent-options');
  assert.ok(options.tools.some((entry: TaskSpec) => entry.tool === tool && entry.version === pkg.digest));
  function start(task: TaskSpec, key = randomUUID(), status = 202): Promise<AgentGroup> {
    return request('POST', root + '/agent-groups', { goal: task.goal, tasks: [task] }, status, { 'idempotency-key': key });
  }
  const get = (id: string): Promise<AgentGroup> => request('GET', 'agent-groups/' + id);
  const settled = (id: string) => until(() => get(id), g => ['failed', 'succeeded', 'cancelled'].includes(g.status));
  const task: TaskSpec = { kind: 'tool', tool, key: 'run', goal: 'Run the upstream skill report',
    version: pkg.digest, installation_id: installed.id, environment: 'bubblewrap', input_version_ids: [history.id] };
  const key = randomUUID();
  await start({ ...task, version: '0'.repeat(64) }, randomUUID(), 409);
  const a = await start(task, key);
  assert.equal((await start(task, key)).id, a.id);
  const [complete] = (await settled(a.id)).tasks;
  assert.equal(complete.status, 'succeeded', JSON.stringify(complete));
  assert.ok(complete.result?.version_id);
  const output = complete.result.version_id;
  assert.equal((await sdk.version(output)).kind, 'html');
  const report = Buffer.from(await sdk.download(output));
  assert.match(report.toString(), /Ferae report/);
  assert.equal(report.length, 6078);
  const route = 'agent-runs/' + complete.run_id;
  const ledger = await request('GET', route + '/execution');
  assert.equal(ledger.items[0].report.exit_code, 0);
  assert.equal(ledger.items[0].report.digest, pkg.digest);
  assert.equal(ledger.items[0].report.inputs[0].version_id, history.id);
  assert.deepEqual(ledger.outputs, [{ name: 'report.html', version_id: output }]);
  assert.equal((await request('GET', route + '/steps')).items.length, 1);
  await admin.request('GET', route + '/execution', undefined, 404);
  await request('GET', 'jobs/' + complete.run_id, undefined, 404);
  const broken = await sdk.save({ kind: 'json' }, '{"history":[]}');
  const bad = await settled((await start({ ...task, input_version_ids: [broken.id] })).id);
  assert.equal(bad.tasks[0].error_code, 'plugin_nonzero_exit');
  const failure = await request('GET', 'agent-runs/' + bad.tasks[0].run_id + '/execution');
  assert.notEqual(failure.items[0].report.exit_code, 0);
  assert.match(failure.items[0].report.stderr, /ValueError/);
  assert.deepEqual(failure.outputs, []);

  await t.test('a rejected stdout receipt never enters the task result or history',
    () => refuseSensitiveReceipt(admin, sdk, 'bubblewrap'));

  await t.test('cancelling or revoking an in-flight script leaves no sealed result', async () => {
    const source = JSON.parse((await readFile(directory + 'plugin.json')).toString());
    const slow = await admin.stage(zipSync({ 'plugin.json': Buffer.from(JSON.stringify({ ...source, name: 'slow-script' })),
      'scripts/generate_report.py': Buffer.from('import time\ntime.sleep(3)\nopen("/output/report.html","w").write("late")\n') }));
    const active = await admin.enable(slow.path, { ...grant, version: slow.staged.version });
    for (const reason of ['cancel', 'disable']) {
      const group = await start({ ...task, installation_id: active.id, version: slow.pkg.digest });
      const running = await until(() => get(group.id), g => g.tasks[0].stage === 'sandbox');
      if (reason === 'cancel') {
        await request('POST', 'agent-groups/' + group.id + '/actions',
          { action: 'cancel', revision: running.revision, task_key: 'run' });
      } else await admin.request('POST', slow.path + '/disable', { version: active.version });
      const after = await settled(group.id);
      assert.equal(after.tasks[0].status, reason === 'cancel' ? 'cancelled' : 'failed');
      assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [after.tasks[0].run_id])).rowCount, 0);
    }
  });

  if (process.env.FERAE_PLUGIN_MEMORY_ZIP) await t.test('Ferae calls the real npm memory server by reviewed catalog digest', async () => {
    const server = await admin.stage(await readFile(process.env.FERAE_PLUGIN_MEMORY_ZIP!));
    assert.equal(server.pkg.digest, memoryPins.package_sha256);
    const active = await admin.enable(server.path, { version: server.staged.version, skills: [],
      execution: { tools: ['memory'], environments: ['bubblewrap'] } });
    const mcpTask: TaskSpec = { ...task, tool: 'memory', version: server.pkg.digest, installation_id: active.id,
      input_version_ids: [], mcp: { action: 'list' } };
    const list = (await settled((await start(mcpTask)).id)).tasks[0];
    assert.equal(list.status, 'succeeded', JSON.stringify(list));
    const receipt = (await request('GET', 'agent-runs/' + list.run_id + '/execution')).items[0].report;
    assert.equal(receipt.mcp.tools.length, 9);
    assert.equal(receipt.mcp.catalog_digest, '81db469bfe6897e108345dcc105ac2e5d52cbef6975d361b87adb7a131f923f7');
    const call = (await settled((await start({ ...mcpTask, mcp: { action: 'call', arguments: {},
      name: 'read_graph', catalog_digest: receipt.mcp.catalog_digest } })).id)).tasks[0];
    assert.equal(call.status, 'succeeded', JSON.stringify(call));
    assert.deepEqual(JSON.parse(call.result!.text!.split('\n').at(-1)!), { entities: [], relations: [] });
    t.diagnostic('tools/list ' + receipt.execution_ms + 'ms, ' + receipt.dependencies.length + ' bundled dependencies');
  });
  await admin.request('POST', path + '/disable', { version: installed.version });
  await start(task, randomUUID(), 409);
  assert.equal((await start(task, key)).id, a.id);
  assert.deepEqual(Buffer.from(await sdk.download(output)), report);
  assert.equal((await request('GET', route + '/execution')).items.length, 1);
  assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [complete.run_id])).rowCount, 1);
  await db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2', [editor, project]);
  await request('GET', route + '/execution', undefined, 404);
  await request('GET', 'agent-groups/' + a.id, undefined, 404);
  await request('GET', 'artifact-versions/' + output + '/content', undefined, 404);
});
