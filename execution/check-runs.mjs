/** Integration-only. Requires the backend foundation's public run/version API. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { client } from '../scripts/work-client.mjs';

test('public versions → Linux CSV chart → versioned download, replay and revocation', { timeout: 120000 }, async t => {
  requireDisposableDatabase();
  assert.notEqual(process.getuid(), 0);
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const schema = 'linux_' + randomUUID().replaceAll('-', '');
  const user = randomUUID(), project = randomUUID(), workspace = randomUUID(), id = randomUUID();
  const token = randomUUID(), reader = randomUUID(), secondToken = randomUUID();
  const otherProject = randomUUID(), otherEnvironment = randomUUID();
  await mkdir('work', { recursive: true });
  const dir = await mkdtemp(resolve('work/run-'));
  const socket = dir + '/executor.sock';
  const file = dir + '/bindings.json';
  await writeFile(file, JSON.stringify({
    hosts: { local: { access: 'local' } },
    targets: { lab: { owner: user, host: 'local', label: 'test', modes: {
      workspace: { account: 'self', base: dir + '/project' },
    } } },
  }));
  const service = spawn('python3', ['execution/service.py', file, socket], { stdio: 'inherit' });
  t.after(async () => {
    service.kill();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  });
  for (let n = 0; n < 100 && !existsSync(socket); n++) await delay(50);
  assert.ok(existsSync(socket));
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  process.env.FERAE_EXECUTION_SOCKET = socket;
  process.env.DATA_DIR = dir;
  const { db, migrate, closeDb } = await import('../server/db.ts');
  const { createApp } = await import('../server/app.ts');
  const { hashToken } = await import('../server/auth.ts');
  const { config } = await import('../server/config.ts');
  const { linuxExecutor, cancelLinuxRun } = await import('../server/execution/runs.ts');
  await migrate();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'chart')", [workspace]);
  for (const [actor, cookie] of [[user, token], [reader, secondToken]]) {
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [actor, workspace]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), actor, hashToken(cookie)]);
  }
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'chart','workspace')", [project, workspace, user]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, reader]);
  // Keep one dedicated self-mode broker. Its owner is an editor in a second project.
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'editor','private')", [otherProject, workspace, reader]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [otherProject, user]);
  let enabled = true;
  const tool = { tool: 'chart', version: '1', environment: 'research', kind: 'svg' };
  const binding = { user_id: user, project_id: project };
  const definition = { ...tool, binding, enabled: () => enabled, environmentId: id, requireMode: 'workspace',
    program: 'python', inputNames: ['input.csv'], inputKinds: ['csv'], output: 'chart.svg' };
  const chartConfig = { ...definition, inputNames: ['input.csv'], inputKinds: ['csv'], args: ['-c', `import csv
with open("input.csv") as source:
    points = " ".join(f"{int(r['x'])},{int(r['y'])}" for r in csv.DictReader(source))
with open("chart.svg","w") as output:
    output.write(f'<svg xmlns="http://www.w3.org/2000/svg"><polyline points="{points}" stroke="black" fill="none"/></svg>')`] };
  const adapter = linuxExecutor(chartConfig);
  // A caller mutating registration data must not change the program actually run below.
  chartConfig.args[1] = 'raise RuntimeError("mutated")';
  chartConfig.inputNames[0] = 'other.csv';
  chartConfig.inputKinds[0] = 'txt';
  chartConfig.output = 'other.svg';
  const slow = linuxExecutor({ ...definition, tool: 'slow', args: ['-c', 'import time; time.sleep(120)'] });
  const isolated = linuxExecutor({ ...definition, tool: 'isolated', requireMode: 'vm', args: ['-c', 'pass'] });
  let stagedEnabled = true, afterStaging;
  const staged = linuxExecutor({ ...definition, tool: 'staged', environmentId: otherEnvironment,
    binding: { user_id: user, project_id: otherProject }, enabled: () => stagedEnabled,
    args: ['-c', 'import time; time.sleep(30)'] });
  const handoff = process.env.FERAE_TEST_HANDOFF === '1';
  // Lose one receipt *after* the real workspace accepted it. Later, hold
  // verified bytes in flight while the owner deletes the environment.
  let loseReceipt = true, holdOutput = false;
  const collected = Promise.withResolvers(), release = Promise.withResolvers();
  const executors = [{
    ...adapter,
    async submit(request) {
      const report = await adapter.submit(request);
      if (!loseReceipt || report.status !== 'running') return report;
      loseReceipt = false;
      return { status: 'unknown' };
    },
    async lookup(handle) {
      const report = await adapter.lookup(handle);
      if (!holdOutput || report.status !== 'succeeded') return report;
      return { ...report, bytes: (async function* () {
        yield* report.bytes;
        collected.resolve(handle.run_id);
        await release.promise;
      })() };
    },
  }, slow, isolated, {
    ...staged,
    submit(request) {
      return staged.submit({ ...request, async *read(pin) {
        yield* request.read(pin);
        if (afterStaging) await afterStaging();
      } });
    },
  }];
  if (handoff) {
    const { projectExecutors } = await import('../server/handoff/domains.ts');
    executors.push(...projectExecutors());
  }
  const app = await createApp({ logger: false, serveStatic: false, executors });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const api = client(origin, token, config.publicOrigin);
    let peer = client(origin, secondToken, config.publicOrigin);
    const base = '/projects/' + project + '/execution/environments';
    const tools = '/run-tools?project_id=' + project;
    assert.equal((await api.get(tools)).items.some(t => t.tool === 'chart'), false);
    const input = { project_id: project, kind: 'csv' };
    const csv = await api.save(input, Buffer.from('x,y\n1,2\n2,4\n'));
    await assert.rejects(api.submit({ ...tool, project_id: project, input_version_ids: [csv.id] }),
      { status: 409, code: 'tool_unavailable' });
    await api.post(base, { id, target: 'lab', mode: 'workspace' });
    const chart = async (revision, target = {}) => {
      const key = randomUUID();
      const payload = { ...tool, project_id: project, input_version_ids: [revision.id], ...target };
      const job = await api.submit(payload, key);
      assert.equal((await api.submit(payload, key)).id, job.id);
      let snapshot;
      for await (const event of api.watch(job.id, '', AbortSignal.timeout(35000))) snapshot = event;
      assert.equal(snapshot.status, 'succeeded', JSON.stringify(snapshot));
      assert.equal(snapshot.submit_reservations, 1);
      const version = await api.get('/artifact-versions/' + snapshot.result.version_id);
      assert.equal(version.run_id, job.id);
      assert.deepEqual(version.input_version_ids, [revision.id]);
      return version;
    };
    assert.equal((await api.get(tools)).items.filter(t => t.tool === 'chart').length, 1);
    assert.equal((await peer.get(tools)).items.filter(t => t.tool === 'chart').length, 0);
    await assert.rejects(peer.submit({ ...tool, project_id: project, input_version_ids: [csv.id] }),
      { status: 409, code: 'tool_unavailable' });
    const denied = await api.submit({ ...tool, tool: 'isolated', project_id: project, input_version_ids: [csv.id] });
    const blocked = (await Array.fromAsync(api.watch(denied.id, '', AbortSignal.timeout(35000)))).at(-1);
    assert.equal(blocked.status, 'failed');
    assert.equal(existsSync(dir + '/project/' + id + '/runs/agent-' + denied.id), false);
    const first = await chart(csv);
    assert.equal(loseReceipt, false);
    const handle = run_id => ({ ...binding, run_id, external_id: null, signal: new AbortController().signal });
    await assert.rejects(adapter.cancel(handle(first.run_id)), { code: 'access_changed' });
    const alternateId = randomUUID();
    await api.post(base, { id: alternateId, target: 'lab', mode: 'workspace' });
    // The deployer can remove a target without deleting its project record.
    // A real broker with the grant removed must not send the run into recovery.
    const revokedSocket = dir + '/revoked.sock';
    await writeFile(dir + '/revoked.json', JSON.stringify({ hosts: {}, targets: {} }));
    const revoked = spawn('python3', ['execution/service.py', dir + '/revoked.json', revokedSocket], { stdio: 'inherit' });
    try {
      for (let n = 0; n < 100 && !existsSync(revokedSocket); n++) await delay(50);
      assert.ok(existsSync(revokedSocket));
      process.env.FERAE_EXECUTION_SOCKET = revokedSocket;
      const request = await api.submit({ ...tool, project_id: project, input_version_ids: [csv.id] });
      const result = (await Array.fromAsync(api.watch(request.id, '', AbortSignal.timeout(35000)))).at(-1);
      assert.equal(result.status, 'failed');
      assert.equal(result.error_code, 'access_changed');
      assert.equal(result.submit_reservations, 1);
      assert.equal(result.result, null);
      const pending = handle(request.id);
      await assert.rejects(adapter.cancel({ ...pending, user_id: reader }), { code: 'access_changed' });
      await assert.rejects(adapter.cancel({ ...pending, project_id: randomUUID() }), { code: 'access_changed' });
      await assert.rejects(adapter.cancel({ ...pending, external_id: randomUUID() }), { code: 'access_changed' });
      await assert.rejects(cancelLinuxRun(pending, { ...definition, environmentId: alternateId }), { code: 'access_changed' });
      await assert.rejects(adapter.cancel(pending), { code: 'EXECUTION_REJECTED' });
      // Modern environment pins are immutable. Exercise both forms of a
      // historical NULL with their own receipts in the disposable schema.
      for (const change of ['environment_id=NULL', 'bound_environment_id=NULL', 'binding_recorded=false']) {
        await assert.rejects(db.query('UPDATE executor_runs SET ' + change + ' WHERE job_id=$1', [request.id]),
          { code: '23514', constraint: 'executor_environment_immutable' });
      }
      for (const recorded of [true, false]) {
        const historical = randomUUID();
        await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,payload,
            idempotency_key,request_fingerprint,status,cancel_requested,available_at)
          SELECT $2,user_id,workspace_id,project_id,kind,queue,payload,
            $3,request_fingerprint,'cancelled',true,'infinity'
          FROM research_jobs WHERE id=$1`, [request.id, historical, randomUUID()]);
        try {
          await db.query(`INSERT INTO executor_runs(job_id,dispatched_at,submit_reservations,binding_recorded)
            VALUES ($1,now(),1,$2)`, [historical, recorded]);
          // Neither an explicit global registration nor an unknown pre-044
          // registration grants access to the current private environment.
          await assert.rejects(adapter.cancel(handle(historical)), { code: 'access_changed' });
        } finally {
          await db.query('DELETE FROM research_jobs WHERE id=$1', [historical]);
        }
      }
      await assert.rejects(adapter.cancel(pending), { code: 'EXECUTION_REJECTED' });
      assert.equal((await db.query('SELECT cancel_sent_at FROM executor_runs WHERE job_id=$1', [request.id])).rows[0].cancel_sent_at, null);
    } finally {
      process.env.FERAE_EXECUTION_SOCKET = socket;
      revoked.kill();
    }
    const path = '/projects/' + project + '/handoff';
    const pin = v => ({ artifact_id: v.artifact_id, version_id: v.id });
    const update = async data => (await peer.request(path, { method: 'PUT', data })).json();
    let note, resume;
    if (handoff) {
      const draft = await peer.save({ project_id: project, kind: 'draft' }, Buffer.from('# 首次测量'));
      const job = await peer.submit({ project_id: project, tool: 'markdown_note', version: '1',
        environment: 'local', kind: 'markdown', input_version_ids: [draft.id, csv.id, first.id] });
      const result = (await Array.fromAsync(peer.watch(job.id, '', AbortSignal.timeout(35000)))).at(-1);
      assert.equal(result.status, 'succeeded', result.error_code);
      note = result.result.version_id;
      const body = await (await peer.content(note)).text();
      for (const v of [csv, first]) assert.ok(body.includes(v.id) && body.includes(v.artifact_id));
      await update({ version: 0, decisions: '复核第一版', selected: [pin(first)], todos: '', suggestions: [] });
    }
    const next = await api.save({ ...input, artifact_id: csv.artifact_id, expected_version_id: csv.id }, Buffer.from('x,y\n1,3\n2,9\n'));
    const second = await chart(next, { artifact_id: first.artifact_id, expected_version_id: first.id });
    assert.equal(first.artifact_id, second.artifact_id);
    assert.notEqual(first.id, second.id);
    assert.equal(second.parent_id, first.id);
    await assert.rejects(chart(next, { artifact_id: first.artifact_id, expected_version_id: first.id }),
      { status: 409, code: 'version_conflict' });
    const job = await api.submit({ ...tool, tool: 'slow', project_id: project, input_version_ids: [csv.id] });
    const jobDirectory = dir + '/project/' + id + '/runs/agent-' + job.id;
    for (let n = 0; n < 100 && !existsSync(jobDirectory + '/process.json'); n++) await delay(100);
    assert.ok(existsSync(jobDirectory + '/process.json'));
    await api.post('/jobs/' + job.id + '/cancel');
    for (let n = 0; n < 100 && !existsSync(jobDirectory + '/cancelled'); n++) await delay(100);
    assert.ok(existsSync(jobDirectory + '/cancelled'));
    assert.equal((await api.get('/runs/' + job.id)).status, 'cancelled');
    await api.post('/projects/' + otherProject + '/execution/environments',
      { id: otherEnvironment, target: 'lab', mode: 'workspace' });
    const otherInput = await api.save({ ...input, project_id: otherProject }, Buffer.from('x,y\n3,4\n'));
    const operation = { ...tool, tool: staged.tool, input_version_ids: [otherInput.id] };
    const runStaged = approval_id => api.submit({ ...operation, project_id: otherProject, approval_id });
    const directory = task => dir + '/project/' + otherEnvironment + '/runs/agent-' + task.id;
    const stopped = async (task, code, launched) => {
      const deadline = Date.now() + 15000;
      let row;
      do {
        await delay(100);
        row = (await db.query(`SELECT j.status,j.error_code,j.progress->>'stage' AS stage,
          x.cancel_sent_at,x.environment_id FROM research_jobs j JOIN executor_runs x ON x.job_id=j.id
          WHERE j.id=$1`, [task.id])).rows[0];
      } while (!row.cancel_sent_at && Date.now() < deadline);
      assert.equal(row.environment_id, otherEnvironment);
      assert.equal(row.status, 'failed');
      assert.equal(row.error_code, code);
      assert.ok(row.cancel_sent_at, 'missing broker acknowledgement');
      assert.equal(existsSync(directory(task) + '/process.json'), launched);
      assert.ok(existsSync(directory(task) + '/cancelled'));
      assert.equal((await db.query('SELECT FROM work_versions WHERE run_id=$1', [task.id])).rowCount, 0);
      return row;
    };
    // Both decisions change after the last input byte, before the first run RPC.
    const approvals = '/projects/' + otherProject + '/run-approvals';
    const review = approvals + '/' + (await api.post(approvals, operation)).id + '/review';
    const grant = await peer.post(review, { action: 'approve', reason: 'One calculation', max_runs: 1,
      expires_at: new Date(Date.now() + 3600000).toISOString() });
    afterStaging = () => peer.post(review, { action: 'revoke', reason: 'Cancel before execution' });
    await stopped(await runStaged(grant.id), 'approval_required', false);
    afterStaging = () => { stagedEnabled = false; };
    assert.equal((await stopped(await runStaged(), 'tool_unavailable', false)).stage, 'dispatch_refused');
    afterStaging = undefined;
    stagedEnabled = true;
    const live = await runStaged();
    for (let n = 0; n < 100 && !existsSync(directory(live) + '/process.json'); n++) await delay(100);
    assert.ok(existsSync(directory(live) + '/process.json'));
    await assert.rejects(staged.cancel({ ...handle(live.id), project_id: otherProject }), { code: 'access_changed' });
    await db.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [otherProject, user]);
    await stopped(live, 'access_changed', true);
    await assert.rejects(api.get('/runs/' + live.id), { status: 404 });
    if (handoff) {
      const change = { version: 1, decisions: '采用手动更正后的读数', selected: [pin(second)],
        todos: '核对单位', suggestions: ['补充误差条'] };
      const record = await update(change);
      await assert.rejects(update(change), { status: 409, code: 'version_conflict' });
      await db.query('DELETE FROM sessions WHERE user_id=$1', [reader]);
      await assert.rejects(peer.get(path), { status: 401 });
      const fresh = randomUUID();
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [randomUUID(), reader, hashToken(fresh)]);
      peer = client(origin, fresh, config.publicOrigin);
      const thread = await peer.post('/threads', { project_id: project, title: '续接科研项目' });
      resume = '/threads/' + thread.id + '/handoff';
      assert.equal((await db.query('SELECT FROM research_messages WHERE thread_id=$1', [thread.id])).rowCount, 0);
      assert.deepEqual(await peer.get(resume), record);
      assert.deepEqual(record.selected, [pin(second)]);
      assert.match(await (await peer.content(next.id)).text(), /2,9/);
    }
    enabled = false;
    await assert.rejects(chart(next), { code: 'tool_unavailable' });
    if (handoff) {
      const body = await (await peer.content(note)).text();
      assert.ok(body.includes(first.id) && !body.includes(second.id));
      assert.match(await (await peer.content(csv.id)).text(), /2,4/);
    }
    assert.match(await (await peer.content(first.id)).text(), /1,2 2,4/);
    assert.match(await (await peer.content(second.id)).text(), /1,3 2,9/);
    await db.query("UPDATE projects SET visibility='private' WHERE id=$1", [project]);
    await db.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [project, reader]);
    await assert.rejects(peer.content(second.id), { status: 404 });
    if (handoff) {
      await assert.rejects(peer.get(resume), { status: 404 });
      await assert.rejects(peer.content(note), { status: 404 });
      await assert.rejects(peer.content(first.id), { status: 404 });
      await assert.rejects(peer.content(csv.id), { status: 404 });
    }
    enabled = true;
    holdOutput = true;
    const late = await api.submit({ ...tool, project_id: project, input_version_ids: [csv.id],
      artifact_id: second.artifact_id, expected_version_id: second.id });
    try {
      assert.equal(await collected.promise, late.id);
      await api.post(base + '/' + id + '/actions/delete', { confirm: id });
    } finally {
      release.resolve();
    }
    const end = (await Array.fromAsync(api.watch(late.id, '', AbortSignal.timeout(35000)))).at(-1);
    assert.equal(end.status, 'failed');
    assert.equal(end.error_code, 'tool_unavailable');
    assert.equal((await api.get('/artifacts/' + second.artifact_id)).id, second.id);
    assert.equal((await db.query('SELECT FROM work_versions WHERE run_id=ANY($1::uuid[])', [[late.id, job.id]])).rowCount, 0);
    assert.equal((await api.get(tools)).items.some(t => t.tool === 'chart'), false);
    await assert.rejects(chart(next), { status: 409, code: 'tool_unavailable' });
    assert.match(await (await api.content(first.id)).text(), /1,2 2,4/);
  } finally {
    await app.close();
    await closeDb();
  }
});
