// Run explicitly on a disposable local PostgreSQL database as a non-root Linux user.
// Only suspend the adapter's next step. Admission, execution and deletion are real.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { client } from '../scripts/work-client.mjs';
import { fixture } from '../tests/domain/database.ts';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

async function until(read, done, label) {
  const deadline = Date.now() + 20000;
  do {
    const value = await read();
    if (done(value)) return value;
    await delay(80);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

test('retiring a workspace after process exit cannot strand a project', { timeout: 120000 }, async t => {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  requireDisposableDatabase();
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid(), 0);
  for (const key of ['DATABASE_URL_FILE', 'DATA_DIR_FILE', 'MASTER_KEY_FILE', 'MASTER_KEY']) delete process.env[key];
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const dir = await mkdtemp(join(tmpdir(), 'ferae-retire-'));
  cleanup.defer(() => rm(dir, { recursive: true, force: true }));
  const user = randomUUID(), file = join(dir, 'bindings.json'), socket = join(dir, 'broker.sock');
  await writeFile(file, JSON.stringify({
    hosts: { local: { access: 'local' } },
    targets: { lab: { owner: user, host: 'local', label: 'temporary', modes: {
      workspace: { account: 'self', base: join(dir, 'workspaces') },
    } } },
  }));
  const service = spawn('python3', ['execution/service.py', file, socket], { stdio: 'inherit' });
  const stopped = once(service, 'close');
  cleanup.defer(async () => { service.kill(); await stopped; });
  await until(async () => existsSync(socket), Boolean, 'the local broker');
  process.env.FERAE_EXECUTION_SOCKET = socket;
  process.env.DATA_DIR = join(dir, 'data');

  const scenarios = [false, true].map(cancel => ({
    cancel, project: randomUUID(), environment: randomUUID(),
    tool: cancel ? 'retire_cancel' : 'retire_read', release: Promise.withResolvers(), attempts: 0,
  }));
  const { db, app, workspace, login } = await fixture(t, async () => {
    const { linuxExecutor } = await import('../server/execution/runs.ts');
    const executors = scenarios.map(s => {
      const linux = linuxExecutor({
        tool: s.tool, version: '1', environment: 'lab', environmentId: s.environment,
        binding: { user_id: user, project_id: s.project }, requireMode: 'workspace', enabled: () => true,
        program: 'python', inputNames: ['input.csv'], inputKinds: ['csv'], output: 'result.txt', kind: 'txt',
        args: ['-I', '-c', 'from pathlib import Path; Path("result.txt").write_bytes(Path("input.csv").read_bytes())'],
      });
      return {
        ...linux,
        async lookup(handle) { await s.release.promise; return linux.lookup(handle); },
        async cancel(handle) {
          await s.release.promise;
          try { await linux.cancel(handle); } finally { s.attempts++; }
        },
      };
    });
    return { executors };
  });
  const { execute } = await import('../server/execution/client.ts');
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'researcher','member')", [user, workspace]);
  const headers = await login(user);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = client(origin, headers.cookie.split('=')[1], headers.origin);
  for (const s of scenarios) {
    await t.test(s.cancel ? 'cancel requested before deletion' : 'result pending before collection', async () => {
      const project = s.project, id = s.environment;
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'temporary')",
        [project, workspace, user]);
      const path = '/projects/' + project;
      const remove = () => api.request(path, { method: 'DELETE', signal: AbortSignal.timeout(5000) });
      const base = path + '/execution/environments';
      const env = { id, target: 'lab', mode: 'workspace', directory: '' };
      await api.post(base, env);
      const source = await api.save({ project_id: project, kind: 'csv' }, Buffer.from('x,y\n1,2\n'));
      const old = await api.save({ project_id: project, kind: 'txt' }, Buffer.from('kept'));
      const input = { project_id: project, kind: 'txt', artifact_id: old.artifact_id, expected_version_id: old.id,
        tool: s.tool, version: '1', environment: 'lab', input_version_ids: [source.id] };
      const key = randomUUID(), job = await api.submit(input, key);
      const status = () => api.get('/runs/' + job.id);
      const ledger = async () => (await db.query(`SELECT j.cancel_requested AS requested,
          x.cancel_sent_at IS NOT NULL AS sent, x.submit_reservations AS reservations
        FROM executor_runs x JOIN research_jobs j ON j.id=x.job_id WHERE j.id=$1`, [job.id])).rows[0];
      try {
        await until(status, row => row.stage === 'waiting_external', 'the dispatch receipt');
        // Ask only for status. The adapter must not have collected result.txt.
        const state = await until(() => execute({ ...env, agent: true, owner: user, task: job.id, op: 'status' }),
          report => report.state !== 'running', 'natural Python exit');
        assert.equal(state.state, 'succeeded');
        assert.equal((await status()).result, null);
        if (s.cancel) await api.post('/jobs/' + job.id + '/cancel');
        assert.deepEqual(await ledger(), { requested: s.cancel, sent: false, reservations: 1 });
        await assert.rejects(remove(), { status: 409, code: 'PROJECT_HAS_ACTIVE_RUNS' });
        await api.post(base + '/' + id + '/actions/delete', { confirm: id });
        const tombstone = await db.query(`SELECT id FROM research_environments WHERE id=$1 AND owner_id=$2
          AND project_id=$3 AND deleted_at IS NOT NULL AND target='' AND directory=''`, [id, user, project]);
        assert.equal(tombstone.rowCount, 1);
      } finally {
        s.release.resolve();
      }

      const end = await until(status, row => ['succeeded', 'failed', 'cancelled'].includes(row.status), 'settlement');
      if ((await ledger()).requested) {
        // Show the actual stuck state after two rejected attempts, not a generic timeout.
        await until(ledger, row => row.sent || s.attempts >= 2, 'cancellation reconciliation');
      }
      assert.equal((await api.submit(input, key)).id, job.id);
      assert.equal((await api.get('/artifacts/' + old.artifact_id)).id, old.id);
      assert.equal(await (await api.content(old.id)).text(), 'kept');
      assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [job.id])).rowCount, 0);
      const receipt = await ledger();
      // A successful project delete would cascade the reservation. Verify
      // that retirement itself has already returned the slot to other work.
      assert.equal((await db.query('SELECT 1 FROM local_execution_reservations WHERE job_id=$1', [job.id])).rowCount, 0);
      const deletion = await remove().then(r => r.json(), e => ({ status: e.status, code: e.code }));
      assert.deepEqual({ status: end.status, code: end.error_code, result: end.result, receipt, deletion }, {
        status: s.cancel ? 'cancelled' : 'failed', code: s.cancel ? null : 'tool_unavailable', result: null,
        receipt: { requested: s.cancel, sent: s.cancel, reservations: 1 }, deletion: { deleted: true },
      });
    });
  }
});
