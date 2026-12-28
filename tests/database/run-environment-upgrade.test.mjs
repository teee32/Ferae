import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { importBindings } from '../../scripts/import-run-environments.mjs';
import { canonicalJson, digest } from '../../server/research/text.ts';
import { requireDisposableDatabase } from './disposable-database.mjs';

test('legacy run import requires an archived definition and an explicit one-time environment mapping', async () => {
  const run = { run_id: randomUUID(), environment_id: randomUUID() };
  const tools = Buffer.from('[]');
  const approval = { tools_sha256: digest(tools), runs: [run] };
  const offline = { query() { assert.fail('Invalid approval reached PostgreSQL'); } };
  await assert.rejects(importBindings(offline, Buffer.from('[ ]'), approval), /checksum mismatch/);
  await assert.rejects(importBindings(offline, tools, { ...approval, runs: [run, run] }), /Duplicate run/);
  await assert.rejects(importBindings(offline, tools, { ...approval, runs: [{ run_id: run.run_id }] }), /environment_id/);
  await assert.rejects(importBindings(offline, tools, { ...approval, runs: [{ ...run, environment: 'guess' }] }), /environment/);
});

test('041 → Ferae preserves Linux dispatch identity, outstanding capacity and revoked cancellation', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 30000,
}, async t => {
  requireDisposableDatabase();
  assert.ok(!process.env.DATABASE_URL_FILE, 'Use an explicit disposable DATABASE_URL');
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const directory = await mkdtemp(join(tmpdir(), 'ferae-bind-'));
  cleanup.defer(() => rm(directory, { recursive: true, force: true }));
  const original = process.env.DATABASE_URL;
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  cleanup.defer(() => admin.end());
  const schema = 'legacy_env_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE SCHEMA ' + schema);
  cleanup.defer(() => admin.query('DROP SCHEMA ' + schema + ' CASCADE'));
  const url = new URL(original);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  cleanup.defer(() => { process.env.DATABASE_URL = original; });
  const { db, transaction, migrate, closeDb } = await import('../../server/db.ts');
  cleanup.defer(closeDb);
  const migrations = new URL('../../server/migrations/', import.meta.url);
  const names = (await readdir(migrations)).filter(n => n.endsWith('.sql')).sort();
  const ledger = async () => (await db.query('SELECT name,applied_at::text FROM schema_migrations ORDER BY name')).rows;
  await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(7631001)');
    await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of names.filter(n => n < '042-')) {
      await client.query(await readFile(new URL(name, migrations), 'utf8'));
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
    }
  });
  const user_id = randomUUID(), workspace_id = randomUUID(), project_id = randomUUID();
  const originalEnv = randomUUID(), replacement = randomUUID(), later = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Upgraded')", [workspace_id]);
  const user = (await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Reader','member') RETURNING *",
    [user_id, workspace_id])).rows[0];
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Lab')", [project_id, workspace_id, user_id]);
  const addEnvironment = (id, target) => db.query(`INSERT INTO research_environments(id,project_id,owner_id,target,mode)
    VALUES($1,$2,$3,$4,'workspace')`, [id, project_id, user_id, target]);
  await addEnvironment(originalEnv, 'original');
  await addEnvironment(replacement, 'replacement');
  const retired = randomUUID();
  await addEnvironment(retired, 'will-be-deleted');
  const tool = {
    tool: 'copy', version: '1', environment: 'lab', kind: 'csv', enabled: true,
    binding: { user_id, project_id }, environmentId: originalEnv, requireMode: 'workspace',
    program: 'python', args: ['copy.py'], inputNames: ['input.csv'], inputKinds: ['csv'], output: 'output.csv',
  };
  const { readVersion } = await import('../../server/runs/versions.ts');
  const bytes = Buffer.from('x,y\n1,2\n');
  // Current publication checks use columns that first shipped after 041.
  // Seed only the columns written by the old host, including the sealed head.
  const artifact = randomUUID(), upload = { id: randomUUID() };
  await transaction(async client => {
    await client.query("INSERT INTO work_artifacts(id,project_id,kind,head_id) VALUES($1,$2,'csv',$3)",
      [artifact,project_id,upload.id]);
    await client.query(`INSERT INTO work_versions(id,artifact_id,author_id,byte_size,sha256,sealed_at)
      VALUES($1,$2,$3,$4,$5,now())`, [upload.id,artifact,user_id,bytes.length,digest(bytes)]);
    await client.query('INSERT INTO work_chunks(version_id,ordinal,sha256,content) VALUES($1,0,$2,$3)',
      [upload.id,digest(bytes),bytes]);
  });
  const input = { project_id, kind: 'csv', artifact_id: null, expected_version_id: null,
    input_version_ids: [upload.id], tool: tool.tool, version: tool.version, environment: tool.environment };
  // Seed the actual pre-044 tables, with no environment column or reservation table.
  async function legacy(status, dispatched = false, error = null) {
    const id = randomUUID();
    await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,payload,
        idempotency_key,request_fingerprint,status,error_code,cancel_requested,available_at)
      VALUES($1,$2,$3,$4,'external_run','external',$5,$6,$7,$8,$9,$8='cancelled','infinity')`,
    [id, user_id, workspace_id, project_id, input, randomUUID(), digest(canonicalJson({ route: 'runs', input })), status, error]);
    await db.query(`INSERT INTO executor_runs(job_id,dispatched_at,submit_reservations)
      VALUES($1,CASE WHEN $2 THEN clock_timestamp() END,CASE WHEN $2 THEN 1 ELSE 0 END)`, [id, dispatched]);
    return id;
  }
  const queued = await legacy('queued'), lost = await legacy('queued', true), revoked = await legacy('failed', true, 'access_changed');
  const unavailable = await legacy('failed', true, 'tool_unavailable');
  const cancelled = await legacy('cancelled', true), completed = await legacy('succeeded', true);
  const active = await legacy('running', true), stopped = await legacy('cancelled', true);
  const unlisted = await legacy('queued'), neverSent = await legacy('cancelled');
  const foreignReceipt = await legacy('queued', true), tampered = await legacy('queued');
  await db.query('UPDATE executor_runs SET external_id=$2 WHERE job_id=$1', [foreignReceipt, randomUUID()]);
  await db.query("UPDATE research_jobs SET payload=payload || jsonb_build_object('environment_id',$2::text) WHERE id=$1",
    [tampered, replacement]);
  await db.query("UPDATE research_jobs SET lease_owner=$2,lease_until=now()+interval '1 hour' WHERE id=$1", [active, randomUUID()]);
  await db.query('UPDATE executor_runs SET cancel_sent_at=now() WHERE job_id=$1', [stopped]);
  const uncollected = await legacy('queued', true), cancellation = await legacy('cancelled', true);
  const withoutReceipt = await legacy('cancelled', true), withoutDispatch = await legacy('queued');
  const falseReceipt = await legacy('cancelled', true), leased = await legacy('running', true);
  const unresolved = await legacy('failed', true, 'access_changed');
  await db.query('UPDATE executor_runs SET external_id=job_id::text WHERE job_id=ANY($1::uuid[])',
    [[uncollected, cancellation, unresolved]]);
  await db.query('UPDATE executor_runs SET external_id=$2 WHERE job_id=$1', [falseReceipt, randomUUID()]);
  await db.query("UPDATE research_jobs SET lease_owner=$2,lease_until=now()+interval '1 hour' WHERE id=$1", [leased, randomUUID()]);
  await db.query("UPDATE research_environments SET deleted_at=clock_timestamp(),target='',directory='' WHERE id=$1", [retired]);
  await addEnvironment(later, 'created-after-run');
  const before = await ledger();
  await migrate();
  const upgraded = await ledger();
  assert.deepEqual(upgraded.map(r => r.name), names);
  assert.deepEqual(upgraded.slice(0, before.length), before);
  await migrate();
  assert.deepEqual(await ledger(), upgraded);
  const state = async id => (await db.query(`SELECT x.*,j.status,j.result,j.error_code,l.cpu_cores,l.memory_mb
    FROM executor_runs x JOIN research_jobs j ON j.id=x.job_id
    LEFT JOIN local_execution_reservations l ON l.job_id=x.job_id WHERE j.id=$1`, [id])).rows[0];
  const bind = (run_id, environment_id = originalEnv) => ({ run_id, environment_id });
  const runs = [lost, queued, cancelled, revoked, unavailable].map(id => bind(id));
  const archive = Buffer.from(JSON.stringify([tool]));
  const approval = { tools_sha256: digest(archive), runs };
  const apply = async (runs, old = tool) => {
    const client = await db.connect();
    const tools = Buffer.from(JSON.stringify([old]));
    try { return await importBindings(client, tools, { tools_sha256: digest(tools), runs }, true); }
    finally { client.release(); }
  };
  await t.test('rejects ambiguous provenance or a closed run and rolls back the complete import', async () => {
    for (const invalid of [completed, active, stopped, neverSent, foreignReceipt, tampered, await legacy('queued')]) {
      await assert.rejects(apply([bind(lost), bind(invalid)]), /Run entry 2/);
      assert.equal((await state(lost)).bound_environment_id, null);
      assert.equal((await state(lost)).cpu_cores, null);
    }
    for (const mismatch of [
      { binding: { user_id: randomUUID(), project_id } }, { binding: { user_id, project_id: randomUUID() } },
      { version: '2' }, { environment: 'new-alias' }, { requireMode: 'container' }, { environmentId: replacement },
    ]) await assert.rejects(apply([bind(queued)], { ...tool, ...mismatch }), /archive or original request/);
    await assert.rejects(apply([bind(queued, later)], { ...tool, environmentId: later }), /creation time/);
    await db.query("UPDATE research_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [active]);
    assert.equal((await apply([bind(active)])).dispatched, 1);
    assert.equal((await state(active)).cpu_cores, 1);
  });

  await t.test('retired runs require a separate operator decision and verified pre-upgrade deletion', async () => {
    const archived = { ...tool, environmentId: retired };
    const submit = async (ids, apply = false, definition = archived) => {
      const client = await db.connect();
      const tools = Buffer.from(JSON.stringify([definition]));
      const manifest = { tools_sha256: digest(tools), runs: ids.map(id => bind(id, definition.environmentId)) };
      try { return await importBindings(client, tools, manifest, apply, true); }
      finally { client.release(); }
    };
    const tombstones = [uncollected, cancellation, withoutReceipt];
    const snapshot = () => Promise.all(tombstones.map(state));
    const before = await snapshot();
    await assert.rejects(apply([bind(cancellation, retired)], archived), /deleted/);
    await assert.rejects(submit([cancellation], true, { ...archived, environmentId: replacement }), /retirement/);
    await assert.rejects(submit([cancellation], true, { ...archived, requireMode: 'vm' }), /archive/);
    for (const invalid of [leased, completed, stopped, withoutDispatch, falseReceipt, unresolved, tampered]) {
      await assert.rejects(submit([...tombstones, invalid], true), /Run entry 4/);
      assert.deepEqual(await snapshot(), before);
    }
    for (const mutation of ["target='left-over'", "directory='left-over'", 'deleted_at=created_at',
      'deleted_at=clock_timestamp()', 'deleted_at=NULL']) {
      const { deleted_at } = (await db.query('SELECT deleted_at::text FROM research_environments WHERE id=$1', [retired])).rows[0];
      await db.query('UPDATE research_environments SET ' + mutation + ' WHERE id=$1', [retired]);
      try { await assert.rejects(submit(tombstones, true), /retirement/); }
      finally {
        await db.query("UPDATE research_environments SET target='',directory='',deleted_at=$2 WHERE id=$1", [retired, deleted_at]);
      }
    }
    await db.query('INSERT INTO local_execution_reservations VALUES($1,1,128,1,1,0)', [cancellation]);
    await assert.rejects(submit(tombstones, true), /Run entry 2/);
    assert.equal((await state(cancellation)).cpu_cores, 1);
    await db.query('DELETE FROM local_execution_reservations WHERE job_id=$1', [cancellation]);
    for (const n of [0, 4, null]) {
      await db.query('UPDATE executor_runs SET submit_reservations=$2 WHERE job_id=$1', [withoutReceipt, n]);
      await assert.rejects(submit(tombstones, true), /Run entry 3/);
    }
    await db.query('UPDATE executor_runs SET submit_reservations=1 WHERE job_id=$1', [withoutReceipt]);
    const lock = await db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT job_id FROM executor_runs WHERE job_id=$1 FOR UPDATE', [cancellation]);
      await assert.rejects(submit(tombstones, true), { code: '55P03' });
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    const expected = { unavailable: 1, confirmed: 2, unchanged: 0 };
    assert.deepEqual(await submit(tombstones), { apply: false, ...expected });
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await submit(tombstones, true), { apply: true, ...expected });
    const after = await snapshot();
    for (const row of after) {
      const cancelled = row.job_id !== uncollected;
      assert.equal(row.bound_environment_id, retired);
      assert.equal(row.environment_id, retired);
      assert.equal(row.binding_recorded, true);
      assert.equal(row.cancel_due_at, null);
      assert.equal(row.status, cancelled ? 'cancelled' : 'failed');
      assert.equal(row.error_code, cancelled ? null : 'tool_unavailable');
      assert.equal(Boolean(row.cancel_sent_at), cancelled);
      assert.equal(row.result, null);
      assert.equal(row.submit_reservations, 1);
      assert.equal(row.cpu_cores, null);
    }
    assert.deepEqual(await submit(tombstones, true), { apply: true, unavailable: 0, confirmed: 0, unchanged: 3 });
    assert.deepEqual(await snapshot(), after);
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=ANY($1::uuid[])', [tombstones])).rowCount, 0);
  });

  const oldFile = join(directory, 'old.json'), currentFile = join(directory, 'current.json');
  const approvals = join(directory, 'approved.json');
  await writeFile(oldFile, archive);
  await writeFile(currentFile, JSON.stringify([{ ...tool, environmentId: replacement }]));
  await writeFile(approvals, JSON.stringify(approval));
  const cli = async (...extra) => JSON.parse((await promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'scripts/import-run-environments.mjs', '--tools', oldFile, '--manifest', approvals, ...extra],
    { env: { ...process.env, FERAE_EXECUTION_TOOLS_FILE: currentFile } })).stdout);
  await t.test('dry run, one-time binding and conservative reservations ignore the live alias', async () => {
    assert.deepEqual(await cli(), { apply: false, bind: 5, unchanged: 0, dispatched: 4 });
    assert.equal((await state(lost)).bound_environment_id, null);
    assert.deepEqual(await cli('--apply'), { apply: true, bind: 5, unchanged: 0, dispatched: 4 });
    assert.deepEqual(await apply(runs), { apply: true, bind: 0, unchanged: 5, dispatched: 0 });
    assert.equal((await state(unlisted)).bound_environment_id, null);
    for (const id of [lost, revoked, cancelled, queued, unavailable]) {
      const row = await state(id);
      assert.equal(row.bound_environment_id, originalEnv);
      assert.equal(row.environment_id, originalEnv);
      assert.equal(row.binding_recorded, true);
      assert.equal(Boolean(row.cancel_due_at), [cancelled,revoked,unavailable].includes(id));
      assert.equal(row.cpu_cores, id === queued ? null : 1);
      assert.equal(row.memory_mb, id === queued ? null : 128);
    }
    await assert.rejects(apply([bind(lost, replacement)], { ...tool, environmentId: replacement }), /already bound/);
  });

  // A deterministic Unix peer records the real adapter's target, operation
  // and run ID. Only the transport peer is substituted, never the database.
  const calls = [];
  let confirmed = false;
  const socket = join(directory, 'broker.sock');
  const server = createServer(connection => {
    let line = '';
    connection.on('data', chunk => {
      line += chunk;
      if (!line.endsWith('\n')) return;
      const request = JSON.parse(line);
      calls.push(request);
      const result = {
        status: { state: 'succeeded', outputs: [tool.output] },
        fetch: { content: bytes.toString('base64'), sha256: digest(bytes) },
        cancel: { state: confirmed ? 'cancelled' : 'running' },
      }[request.op];
      connection.end(JSON.stringify(result ?? { error: 'unexpected operation' }) + '\n');
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  cleanup.defer(() => server.close());
  const oldSocket = process.env.FERAE_EXECUTION_SOCKET;
  process.env.FERAE_EXECUTION_SOCKET = socket;
  cleanup.defer(() => {
    if (oldSocket === undefined) delete process.env.FERAE_EXECUTION_SOCKET;
    else process.env.FERAE_EXECUTION_SOCKET = oldSocket;
  });
  const { configuredLinuxExecutors } = await import('../../server/execution/configured.ts');
  const { processRun, startExecutors } = await import('../../server/runs/executor.ts');
  const { submitRun } = await import('../../server/runs/store.ts');
  const [executor] = configuredLinuxExecutors(oldFile), [wrong] = configuredLinuxExecutors(currentFile);
  await t.test('reconciles a lost receipt without resubmission and never transfers queued work to a reused alias', async () => {
    // Register the archived deployment before permitting new submissions.
    // Reuse of the same version cannot silently redirect a run to a new host.
    const { registerBindings } = await import('../../server/runs/bindings.ts');
    await registerBindings([executor]);
    await assert.rejects(submitRun(user, input, randomUUID(), [wrong]), { code: 'tool_unavailable' });
    await writeFile(currentFile, JSON.stringify([{ ...tool, version: '2', environmentId: replacement }]));
    const [replacementTool] = configuredLinuxExecutors(currentFile);
    const modern = await submitRun(user, { ...input, version: '2', environmentId: originalEnv }, randomUUID(), [replacementTool]);
    assert.equal((await state(modern.id)).bound_environment_id, replacement);
    await assert.rejects(apply([bind(modern.id)]), /creation time/);
    await db.query("UPDATE research_jobs SET available_at='infinity' WHERE id=$1", [modern.id]);
    await db.query('UPDATE research_jobs SET available_at=now() WHERE id=$1', [lost]);
    assert.equal(await processRun(executor), true);
    const restored = await state(lost);
    assert.equal(restored.status, 'succeeded');
    assert.equal(restored.submit_reservations, 1);
    assert.equal(restored.cpu_cores, null);
    const version = await readVersion(user, restored.result.version_id);
    assert.equal(version.run_id, lost);
    assert.equal(version.sha256, digest(bytes));
    assert.deepEqual(version.input_version_ids, [upload.id]);
    await db.query('UPDATE research_jobs SET available_at=now() WHERE id=$1', [active]);
    assert.equal(await processRun(executor), true);
    assert.equal((await state(active)).status, 'succeeded');
    assert.equal((await state(active)).cpu_cores, null);
    assert.ok(calls.every(r => [lost, active].includes(r.task) && ['status','fetch'].includes(r.op)));
    await db.query('UPDATE research_jobs SET available_at=now() WHERE id=$1', [queued]);
    assert.equal(await processRun(wrong), true);
    assert.equal((await state(queued)).error_code, 'tool_unavailable');
    assert.equal((await state(queued)).submit_reservations, 0);
  });
  await t.test('revocation still allows only the original stop, retaining capacity until acknowledgment', async () => {
    await db.query('UPDATE users SET active=false WHERE id=$1', [user_id]);
    const signal = AbortSignal.timeout(15000);
    const stop = startExecutors([wrong, executor]);
    try {
      for (const id of [cancelled, revoked, unavailable]) {
        while (!calls.some(r => r.op === 'cancel' && r.task === id)) await delay(25, undefined, { signal });
        const pending = await state(id);
        assert.equal(pending.cancel_sent_at, null);
        assert.equal(pending.cpu_cores, 1);
        assert.ok(pending.cancel_due_at - pending.last_checked_at >= 5000);
      }
      confirmed = true;
      // Advance the synthetic deadlines after observing the durable backoff.
      await db.query('UPDATE executor_runs SET cancel_due_at=now() WHERE job_id=ANY($1::uuid[])',
        [[cancelled, revoked, unavailable]]);
      for (const id of [cancelled, revoked, unavailable]) {
        while (!(await state(id)).cancel_sent_at) await delay(25, undefined, { signal });
        assert.equal((await state(id)).cpu_cores, null);
        assert.equal((await state(id)).result, null);
      }
    } finally { await stop(); }
    assert.deepEqual(new Set(calls.filter(r => r.op === 'cancel').map(r => r.task)), new Set([cancelled, revoked, unavailable]));
    assert.ok(calls.every(r => r.agent && r.id === originalEnv && r.owner === user_id && r.target === 'original'));
    assert.equal((await apply(runs)).unchanged, 5);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM local_execution_reservations')).rows[0].n, 0);
  });
});
