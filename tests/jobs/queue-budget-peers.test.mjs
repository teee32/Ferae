import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../domain/database.ts';
import { connectReading } from '../../domain-sdk/reading.ts';

const peer = async () => {
  const file = fileURLToPath(new URL('./queue-claim-peer.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', file], { timeout: 15000 });
  return JSON.parse(stdout);
};
const eventually = async predicate => {
  const signal = AbortSignal.timeout(10000);
  while (!await predicate()) await delay(20, undefined, { signal });
};

test('independent claimers share the local budget with a bound solver', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000,
}, async t => {
  assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
  const root = await mkdtemp(join(tmpdir(), 'queue-peer-'));
  const socket = join(root, 'broker.sock');
  const settings = { FERAE_LOCAL_CPU_CORES: '1', FERAE_BATCH_SLOTS: '8', DATABASE_POOL_SIZE: '4',
    FERAE_LOCAL_MEMORY_MB: '320', FERAE_LOCAL_GPU_MEMORY_MB: '32', FERAE_LOCAL_CHILD_SLOTS: '1',
    FERAE_LOCAL_IO_SLOTS: '1', FERAE_EXECUTION_SOCKET: socket };
  const saved = { ...process.env };
  Object.assign(process.env, settings);
  t.after(async () => {
    for (const key of Object.keys(settings)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  const { owner, member, login, db, workspace, app } = await fixture(t);
  const api = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
  const { transaction } = await import('../../server/db.ts');
  const { claimJob, finishJob } = await import('../../server/research/jobs.ts');
  const { lockBudget, activeBudget } = await import('../../server/scheduling/budget.ts');
  const budget = () => transaction(async client => { await lockBudget(client); return activeBudget(client); });
  const project = async (headers, title) => {
    const result = await app.inject({ method: 'POST', url: '/api/v1/projects', headers, payload: { title, visibility: 'private' } });
    assert.equal(result.statusCode, 201);
    const id = result.json().id;
    const { rows: [actor] } = await db.query('SELECT u.id,u.workspace_id,u.name,u.role FROM users u JOIN projects p ON p.owner_id=u.id WHERE p.id=$1', [id]);
    return { id, actor, headers };
  };
  const bulk = await project(owner, 'Bulk');
  const short = await project(member, 'Short');
  const enqueue = async (scope, age) => {
    const id = randomUUID();
    await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,created_at,payload)
      VALUES($1,$2,$3,$4,'suggestions',now()-interval '1 second'*$5,$6)`,
    [id, scope.actor.id, workspace, scope.id, age, { priority: 'foreground', cpu_cores: 0, batch_slots: 64 }]);
    return id;
  };
  const cancel = async (scope, id) => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/jobs/' + id + '/cancel', headers: scope.headers });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().status, 'cancelled');
  };

  await t.test('a new project takes the next free half core after saturation even across worker loss', async () => {
    const abandoned = await enqueue(bulk, 7200);
    const second = await enqueue(bulk, 7100);
    const last = await enqueue(bulk, 7000);
    assert.equal(await peer(), abandoned);
    const running = await claimJob('batch');
    assert.equal(running?.id, second);
    const urgent = await enqueue(short, 0);
    assert.equal(await peer(), null);
    assert.equal((await budget()).cpuCores, 1);
    await finishJob(running, 'succeeded', {});
    const racing = await Promise.all([peer(), peer()]);
    assert.deepEqual(racing.filter(Boolean), [urgent]);
    assert.equal((await budget()).batchCount, 2);
    await cancel(short, urgent);
    assert.equal((await budget()).batchCount, 1);
    await db.query("UPDATE research_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [abandoned]);
    for (const id of [abandoned, last]) {
      const job = await claimJob('batch');
      assert.equal(job?.id, id);
      await finishJob(job, 'succeeded', {});
    }
    const attempts = await db.query('SELECT status FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt', [abandoned]);
    assert.deepEqual(attempts.rows.map(row => row.status), ['lease_expired', 'succeeded']);
    assert.equal((await budget()).batchCount, 0);
  });

  await t.test('an actual pool backlog pauses the dispatcher until a client returns', async () => {
    const { startResearchWorker } = await import('../../server/research/worker.ts');
    const events = channel('ferae.scheduling.admission');
    const seen = [];
    const listen = event => seen.push(event);
    const held = [];
    let stop;
    events.subscribe(listen);
    try {
      for (let i = 0; i < db.options.max; i++) held.push(await db.connect());
      const waiting = db.query('SELECT 1');
      assert.ok(db.waitingCount > db.idleCount);
      stop = await startResearchWorker();
      await eventually(() => seen.some(x => x.waiting > 0 && x.limit === 0));
      while (held.length) held.pop().release();
      await waiting;
      await eventually(() => seen.some(x => !x.waiting && x.limit > 0));
    } finally {
      while (held.length) held.pop().release();
      if (stop) await stop();
      events.unsubscribe(listen);
    }
    assert.equal(db.waitingCount, 0);
  });

  await t.test('client hints cannot alter the bound solver or release its reservation before acknowledgement', async () => {
    const { createApp } = await import('../../server/app.ts');
    const { linuxExecutor } = await import('../../server/execution/runs.ts');
    const { submitRun } = await import('../../server/runs/store.ts');
    const { startExecutors } = await import('../../server/runs/executor.ts');
    const config = { tool: 'circuit', version: '1', environment: 'local' };
    const original = randomUUID(), replacement = randomUUID();
    for (const id of [original, replacement]) await db.query(`INSERT INTO research_environments(id,project_id,owner_id,target,mode)
      VALUES($1,$2,$3,'lab','workspace')`, [id, bulk.id, bulk.actor.id]);
    const solver = (environmentId, version = config.version) => linuxExecutor({ ...config, version, environmentId, requireMode: 'workspace',
      binding: { project_id: bulk.id, user_id: bulk.actor.id }, resources: { gpu_memory_mb: 32 },
      program: 'ngspice', args: ['-b', 'model.cir'], inputNames: ['model.cir'], output: 'result.csv', kind: 'csv', enabled: () => true });
    const current = solver(original), remapped = solver(replacement), other = solver(replacement, '2');
    const client = connectReading({ api, project_id: bulk.id, headers: owner });
    const input = await client.save({ kind: 'csv' }, 'x,y\n1,2\n');
    const params = { ...config, project_id: bulk.id, input_version_ids: [input.id], kind: 'csv' };
    const requests = [];
    let acknowledged = false, failed = false;
    // The real Linux adapter sends its protocol to this test-only broker.
    // No host program is executed. A nonterminal reply cannot free capacity.
    const broker = createServer(connection => {
      let line = '';
      connection.setEncoding('utf8');
      connection.on('data', chunk => {
        line += chunk;
        if (!line.includes('\n')) return;
        const request = JSON.parse(line);
        requests.push(request);
        const state = request.op === 'cancel' && acknowledged ? 'cancelled'
          : request.op === 'status' && failed ? 'failed' : 'running';
        connection.end(JSON.stringify({ state }));
      });
    });
    broker.listen(socket);
    await once(broker, 'listening');
    const instance = await createApp({ logger: false, executors: [current] });
    const key = randomUUID();
    const state = async id => (await db.query(`SELECT j.status,j.progress->>'stage' AS stage,j.result,
      x.bound_environment_id,x.cancel_sent_at,x.submit_reservations FROM research_jobs j
      JOIN executor_runs x ON x.job_id=j.id WHERE j.id=$1`, [id])).rows[0];
    const reserved = { batchCount: 0, cpuCores: 1, memoryMb: 256, gpuMemoryMb: 32, childSlots: 1, ioSlots: 1 };
    const poll = async (executor, done) => {
      const stop = startExecutors([executor]);
      try { await eventually(done); } finally { await stop(); }
    };
    try {
      let id;
      try {
        const send = (headers, hints) => instance.inject({ method: 'POST', url: '/api/v1/runs',
          headers: { ...headers, 'idempotency-key': key }, payload: { ...params, ...hints } });
        const secondSession = await login(bulk.actor.id);
        const responses = await Promise.all([send(owner, {
          environment_id: replacement, binding: { environment_id: replacement }, priority: 'foreground',
          resources: { cpu_cores: 0, gpu_memory_mb: 0, child_slots: 0, memory_mb: 16, io_class: 'normal' },
        }), send(secondSession, { queue: 'interactive', resources: { cpu_cores: 64 }, threads: 64 })]);
        for (const response of responses) {
          assert.equal(response.statusCode, 202);
          const run = response.json();
          id ??= run.id;
          assert.equal(run.id, id);
          assert.deepEqual(run.input, { ...params, artifact_id: null, expected_version_id: null });
          assert.ok(!response.body.includes(original) && !response.body.includes(replacement));
        }
        await eventually(async () => (await state(id)).stage === 'waiting_external');
      } finally { await instance.close(); }
      assert.equal((await state(id)).bound_environment_id, original);
      assert.equal((await state(id)).submit_reservations, 1);
      const runs = requests.filter(x => x.op === 'run');
      assert.equal(runs.length, 1);
      assert.equal(runs[0].spec.program, 'ngspice');
      assert.equal(runs[0].spec.threads ?? 1, 1);
      assert.deepEqual(await budget(), reserved);
      const queued = await enqueue(short, 0);
      assert.equal(await peer(), null);
      await client.cancel(id);
      assert.deepEqual(await budget(), reserved);
      // An existing deployment and its outstanding receipt remain pinned to
      // the original UUID. Only a new version can use the replacement.
      await assert.rejects(submitRun(bulk.actor, params, randomUUID(), [remapped]), { code: 'tool_unavailable' });
      assert.equal((await state(id)).bound_environment_id, original);
      assert.equal((await state(id)).cancel_sent_at, null);
      const updated = { ...params, version: other.version };
      const next = await submitRun(bulk.actor, updated, randomUUID(), [other]);
      assert.equal((await state(next.id)).bound_environment_id, replacement);
      await poll(other, async () => (await state(next.id)).stage === 'waiting_resources');
      assert.equal((await state(next.id)).submit_reservations, 0);
      assert.equal(requests.filter(x => x.op === 'cancel').length, 0);
      await client.cancel(next.id);
      await poll(current, () => requests.some(x => x.op === 'cancel'));
      assert.equal((await state(id)).cancel_sent_at, null);
      assert.deepEqual(await budget(), reserved);
      assert.equal(await peer(), null);
      acknowledged = true;
      await poll(current, async () => (await state(id)).cancel_sent_at);
      assert.ok(requests.every(x => x.id === original && x.task === id));
      assert.equal((await state(id)).status, 'cancelled');
      assert.equal((await state(id)).result, null);
      assert.equal((await db.query('SELECT 1 FROM local_execution_reservations')).rowCount, 0);
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [id])).rowCount, 0);
      assert.equal(await peer(), queued);
      await cancel(short, queued);
      assert.equal((await budget()).cpuCores, 0);

      // A fresh request may use the replacement binding. A terminal failure
      // releases only that run, without requiring a cancellation RPC.
      const replacementApp = await createApp({ logger: false, executors: [other] });
      let retry;
      try {
        const response = await replacementApp.inject({ method: 'POST', url: '/api/v1/runs',
          headers: { ...owner, 'idempotency-key': randomUUID() },
          payload: { ...updated, resources: { cpu_cores: 64, gpu_memory_mb: 0 }, threads: 64, queue: 'interactive' } });
        assert.equal(response.statusCode, 202);
        assert.equal(response.json().input.version, '2');
        retry = response.json().id;
        assert.notEqual(retry, id);
        await eventually(async () => (await state(retry)).stage === 'waiting_external');
      } finally { await replacementApp.close(); }
      assert.equal((await state(retry)).bound_environment_id, replacement);
      assert.deepEqual(await budget(), reserved);
      const replacementRuns = requests.filter(x => x.op === 'run' && x.task === retry);
      assert.equal(replacementRuns.length, 1);
      assert.equal(replacementRuns[0].id, replacement);
      assert.equal(replacementRuns[0].spec.threads ?? 1, 1);
      failed = true;
      await db.query('UPDATE research_jobs SET available_at=now() WHERE id=$1', [retry]);
      await poll(other, async () => (await state(retry)).status === 'failed');
      assert.equal((await client.task(retry)).error_code, 'executor_failed');
      assert.equal((await state(retry)).submit_reservations, 1);
      assert.equal((await db.query('SELECT 1 FROM local_execution_reservations')).rowCount, 0);
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [retry])).rowCount, 0);
      assert.equal(requests.filter(x => x.op === 'cancel' && x.task === retry).length, 0);
      assert.deepEqual(await budget(), { batchCount: 0, cpuCores: 0, memoryMb: 0, gpuMemoryMb: 0, childSlots: 0, ioSlots: 0 });
    } finally { await new Promise(resolve => broker.close(resolve)); }
  });
});
