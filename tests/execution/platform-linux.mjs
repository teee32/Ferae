// On a checkout with the phase-one Linux service. Starts a dedicated
// non-root local service and uses only a disposable database and filesystem.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { connectReading } from '../../domain-sdk/reading.ts';
import { fixture } from '../domain/database.ts';
import { client, until } from '../agents/platform-client.ts';
import { refuseSensitiveReceipt } from '../plugins/platform-sensitive-receipt.ts';

test('Ferae uses the authorized Linux service across handoff and revoked access', async t => {
  assert.notEqual(process.getuid(), 0);
  assert.ok(existsSync('execution/service.py'), 'Use the integrated Linux execution checkout');
  const root = await mkdtemp('/tmp/ferae-platform-linux-');
  const socket = join(root, 'service.sock');
  const workspaceDir = join(root, 'projects');
  const bindings = join(root, 'bindings.json');
  process.env.FERAE_PLUGIN_REMOTE_MODES = 'workspace';
  process.env.FERAE_EXECUTION_SOCKET = socket;
  delete process.env.FERAE_PLUGIN_SANDBOX;
  const { app, owner, member, db, workspace } = await fixture(t);
  const { readingHost } = await import('../../server/platform/reading.ts');
  const { startAgentWorker } = await import('../../server/platform/orchestration/worker.ts');
  const { id: user } = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0];
  const admin = client(app, owner);
  const reader = client(app, member);
  const { id: project } = await admin.request('POST', 'projects', { title: 'Linux', visibility: 'private' }, 201);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'editor')", [project, user]);
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  const sdk = connectReading({ api: origin + '/api/v1', project_id: project, headers: member });
  const environment = randomUUID(), target = 'personal';
  await writeFile(bindings, JSON.stringify({
    hosts: { local: { access: 'local' } },
    targets: { [target]: { host: 'local', label: 'Linux', owner: user,
      modes: { workspace: { account: 'self', base: workspaceDir } } } },
  }), { mode: 0o600 });
  const service = spawn('python3', ['-B', resolve('execution/service.py'), bindings, socket], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { PATH: process.env.PATH, HOME: root },
  });
  const closed = once(service, 'close');
  let stop;
  // Node test hooks execute in insertion order. Dispose our worker before
  // fixture() closes Fastify and the PostgreSQL pool.
  try {
    await until(async () => existsSync(socket), Boolean);
    const path = 'projects/' + project + '/execution/environments';
    await reader.request('POST', path, { id: environment, target, mode: 'workspace', directory: '' });
    const script = `import time
time.sleep(4)
open("/output/report.txt","w").write("complete")
`;
    const pkg = await admin.stage(zipSync({
      'plugin.json': Buffer.from(JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'lease-test', version: '1.0.0',
        extensions: { 'ferae-execution': { schema_version: 1, network: 'none', tools: [
          { name: 'run', runtime: 'python', entry: 'scripts/run.py', outputs: ['report.txt'], timeout_ms: 30000 },
        ] } },
      })), 'scripts/run.py': Buffer.from(script),
    }));
    const grant = { version: pkg.staged.version, skills: [], execution: { environments: ['workspace'], tools: ['run'] } };
    const active = await admin.enable(pkg.path, grant);
    assert.ok((await sdk.agents.options()).tools.some(b => b.installation_id === active.id && b.environment === environment));
    const tool = { key: 'py', goal: 'Non-root process', kind: 'tool', installation_id: active.id,
      version: pkg.pkg.digest, environment, tool: 'run' };
    const submit = () => sdk.agents.start({ goal: 'Linux adapter', tasks: [tool] });
    const runRoot = id => join(workspaceDir, environment, 'runs', 'agent-' + id);
    const inFlight = async id => {
      const record = join(runRoot(id), 'process.json');
      await until(async () => existsSync(record), Boolean, 30_000);
      return readFile(record, 'utf8');
    };
    const finished = async id => {
      const get = async () => (await db.query('SELECT phase,cancel_after FROM agent_tasks WHERE job_id=$1', [id])).rows[0];
      return until(get, row => ['succeeded', 'failed', 'cancelled'].includes(row.phase) && !row.cancel_after, 30_000);
    };
    const worker = () => startAgentWorker(readingHost([]), { concurrency: 2, pollMs: 100 });
    stop = worker();

    const first = await submit();
    const id = first.tasks[0].run_id;
    const processRecord = await inFlight(id);
    await stop();
    stop = worker();
    assert.equal((await finished(id)).phase, 'succeeded');
    assert.equal(await inFlight(id), processRecord);
    const { tasks: [done] } = await sdk.agents.show(first.id);
    assert.equal(done.attempts, 1);
    assert.equal(Buffer.from(await sdk.download(done.result.version_id)).toString(), 'complete');
    assert.equal((await sdk.agents.execution(first.id, id)).items.length, 1);
    assert.equal((await db.query('SELECT count(*) FROM work_versions WHERE run_id=$1', [id])).rows[0].count, '1');
    assert.ok((await sdk.agents.history(first.id)).items.some(event => event.kind === 'reconciling'));

    await refuseSensitiveReceipt(admin, sdk, environment);

    for (const reason of ['cancel', 'membership', 'disable']) {
      const group = await submit(), run = group.tasks[0].run_id;
      await inFlight(run);
      if (reason === 'cancel') await sdk.agents.act(group.id, { action: 'cancel', task_key: 'py', revision: group.revision });
      else if (reason === 'membership') await db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2', [user, project]);
      else await admin.request('POST', pkg.path + '/disable', { version: active.version });
      const state = await finished(run);
      assert.equal(state.phase, reason === 'cancel' ? 'cancelled' : 'failed');
      assert.ok(existsSync(join(runRoot(run), 'cancelled')), 'Remote cancellation tombstone for ' + reason);
      assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [run])).rowCount, 0);
      if (reason === 'membership') {
        await assert.rejects(sdk.agents.show(group.id), { status: 404 });
        await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'editor')", [project, user]);
      }
    }
  } finally {
    if (stop) await stop();
    service.kill();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});
