import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../domain/database.ts';
import { connectReading } from '../../domain-sdk/reading.ts';

test('a personal executor cannot change environment identity, input bytes or authorization on restart', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 30000,
}, async t => {
  const { owner, workspace, db, app } = await fixture(t);
  const { submitRun } = await import('../../server/runs/store.ts');
  const { processRun, startExecutors } = await import('../../server/runs/executor.ts');
  const { linuxExecutor } = await import('../../server/execution/runs.ts');
  const api = (await app.listen({ host:'127.0.0.1', port:0 })) + '/api/v1';
  const actor = (await db.query("SELECT id,workspace_id,name,role FROM users WHERE workspace_id=$1 AND role='owner'", [workspace])).rows[0];
  const project = await app.inject({ method:'POST', url:'/api/v1/projects', headers:owner, payload:{ title:'Physics', visibility:'private' } });
  assert.equal(project.statusCode, 201);
  const project_id = project.json().id;
  const client = connectReading({ api, project_id, headers:owner });
  const input = await client.save({ kind:'csv' }, 'x,y\n1,2\n');
  const first = randomUUID(), replacement = randomUUID();
  for (const id of [first, replacement]) await db.query(
    "INSERT INTO research_environments(id,project_id,owner_id,target,mode) VALUES ($1,$2,$3,'lab','workspace')",
    [id, project_id, actor.id]);
  const tool = { tool:'solver', version:'1', environment:'node' };
  const request = { ...tool, kind:'csv', project_id, input_version_ids:[input.id] };
  const old = process.env.FERAE_EXECUTION_SOCKET;
  process.env.FERAE_EXECUTION_SOCKET = '/nonexistent/' + randomUUID();
  t.after(() => {
    if (old === undefined) delete process.env.FERAE_EXECUTION_SOCKET;
    else process.env.FERAE_EXECUTION_SOCKET = old;
  });
  const actual = linuxExecutor({ ...tool, binding:{ project_id, user_id:actor.id }, environmentId:first, requireMode:'workspace',
    program:'python', args:['--version'], inputNames:['input.csv'], output:'answer.csv', kind:'csv', enabled:() => true });
  const submit = async () => (await submitRun(actor, request, randomUUID(), [actual])).id;
  const state = async id => (await db.query('SELECT j.status,j.error_code,j.result,x.cancel_sent_at,x.submit_reservations,' +
    'EXISTS (SELECT 1 FROM local_execution_reservations l WHERE l.job_id=j.id) AS reserved ' +
    'FROM research_jobs j JOIN executor_runs x ON j.id=x.job_id WHERE j.id=$1', [id])).rows[0];

  const changed = await submit();
  const wrong = { ...actual, binding: { ...actual.binding, environment_id:replacement },
    submit: async () => assert.fail('rebound alias submitted work'), lookup: async () => assert.fail('rebound alias looked up work') };
  assert.equal(await processRun(wrong), true);
  assert.equal((await state(changed)).error_code, 'tool_unavailable');
  assert.equal((await state(changed)).submit_reservations, 0);

  const tampered = await submit();
  await db.query('UPDATE work_chunks SET content=$2 WHERE version_id=$1', [input.id, Buffer.from('x,y\n9,9\n')]);
  assert.equal(await processRun(actual), true);
  assert.equal((await state(tampered)).error_code, 'executor_failed');
  assert.equal((await state(tampered)).result, null);
  assert.equal((await state(tampered)).reserved, false);
  await db.query('UPDATE work_chunks SET content=$2 WHERE version_id=$1', [input.id, Buffer.from('x,y\n1,2\n')]);

  const active = await submit();
  let cancellation = 0;
  const executor = { ...actual, submit: async () => ({ status:'running', external_id:active }),
    async cancel(handle) {
      assert.equal(handle.run_id, active);
      assert.equal(handle.user_id, actor.id);
      assert.equal(handle.project_id, project_id);
      assert.equal(handle.external_id, active);
      if (++cancellation === 1) throw new Error('unconfirmed stop');
    } };
  assert.equal(await processRun(executor), true);
  await db.query('UPDATE users SET active=false WHERE id=$1', [actor.id]);
  await db.query('UPDATE research_jobs SET available_at=now() WHERE id=$1', [active]);
  assert.equal(await processRun(executor), true);
  assert.equal((await state(active)).error_code, 'access_changed');
  assert.equal((await state(active)).reserved, true);
  const until = AbortSignal.timeout(8000);
  async function runUntil(predicate) {
    const stop = startExecutors([executor]);
    try { while (!await predicate()) await delay(25, undefined, { signal:until }); }
    finally { await stop(); }
  }
  await runUntil(() => cancellation === 1);
  assert.equal((await state(active)).reserved, true);
  assert.equal((await state(active)).cancel_sent_at, null);
  await runUntil(async () => (await state(active)).cancel_sent_at);
  assert.equal(cancellation, 2);
  assert.equal((await state(active)).reserved, false);
  assert.equal((await state(active)).result, null);
});
