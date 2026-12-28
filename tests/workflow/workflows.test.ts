import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { csvPlan, portable, validate, type Step } from '../../server/research/workflows/definition.js';

test('only forward, typed references survive selection and copy', () => {
  const { steps } = csvPlan({ file: { document_id: randomUUID(), revision_id: randomUUID() },
    x: 'time', y: 'temperature', style: 'line', limit: 100 });
  assert.throws(() => validate(steps.slice(2), steps), /两列数据/);
  assert.throws(() => validate([...steps].reverse(), steps));
  assert.throws(() => validate([...steps, steps[0]], steps));
  const copy = portable(steps);
  validate(copy);
  assert.ok(!JSON.stringify(copy).includes('temperature'));
  assert.throws(() => validate(copy, undefined, { s1_file: 'token' }));
  assert.throws(() => validate([{ ...steps[0], tool: 'scratch.write' }], steps));
});

test('CSV → private versioned template → new project → inspect, retry, revoke', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90000,
}, async () => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL!;
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  const schema = 'workflows_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(original);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const { db, migrate, transaction, closeDb } = await import('../../server/db.js');
  const { createApp } = await import('../../server/app.js');
  const { hashToken } = await import('../../server/auth.js');
  const { config } = await import('../../server/config.js');
  const { startResearchWorker } = await import('../../server/research/worker.js');
  const app = await createApp({ logger: false });
  const owner = randomUUID(), reader = randomUUID(), workspace = randomUUID(), a = randomUUID(), b = randomUUID();
  const sessions = new Map<string, string>();
  const base = (project: string) => '/projects/' + project + '/workflows';
  const headers = (id = reader) => ({ cookie: 'ferae_session=' + sessions.get(id), origin: config.publicOrigin });
  const request = async (method: 'GET' | 'POST' | 'PUT', path: string, payload?: object, status = 200, key = randomUUID(), user = reader) => {
    const result = await app.inject({ method, url: '/api/v1' + path, headers: { ...headers(user), 'idempotency-key': key },
      ...(payload ? { payload } : {}) });
    assert.equal(result.statusCode, status, path + ' ' + result.body.slice(0, 500));
    return result.json();
  };
  const upload = async (project: string, content: string) => {
    const body = new FormData();
    body.append('project_id', project);
    body.append('file', new Blob([content], { type: 'text/csv' }), 'private.csv');
    const data = new Response(body);
    const res = await app.inject({ method: 'POST', url: '/api/v1/documents', headers: {
      ...headers(owner), 'content-type': data.headers.get('content-type')!,
    }, payload: Buffer.from(await data.arrayBuffer()) });
    assert.equal(res.statusCode, 201, res.body);
    return { document_id: res.json().id, revision_id: res.json().revision_id };
  };
  const wait = async (id: string, status = 'succeeded') => {
    for (let n = 0; n < 120; n++) {
      const job = await request('GET', '/jobs/' + id);
      if (['queued', 'running'].includes(job.status)) { await delay(250); continue; }
      assert.equal(job.status, status, job.error ?? job.status);
      return job;
    }
    assert.fail('Job timed out');
  };
  const inspect = async (id: string) => (await request('GET', '/jobs/' + id + '/steps')).items;
  const disabled = process.env.FERAE_DISABLED_WORKFLOW_TOOLS;
  let stop: (() => Promise<void>) | undefined;
  try {
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631001)');
      await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    });
    await migrate();
    await migrate();
    await app.ready();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Templates')", [workspace]);
    for (const [id, role] of [[owner, 'owner'], [reader, 'member']]) {
      const token = randomBytes(32).toString('hex');
      sessions.set(id, token);
      await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$3)', [id, workspace, role]);
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [randomUUID(), id, hashToken(token)]);
    }
    for (const id of [a, b]) {
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Project')", [id, workspace, owner]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [id, reader]);
    }
    const f1 = await upload(a, 'time,temp\nA,11\nB,17');
    const f2 = await upload(b, '\uFEFFday,value\r\n"Mon, PM",91\r\n"<script>",43');
    const raw = { file: f1, x: 'time', y: 'temp', style: 'line', limit: 100 };
    const cancelled = await request('POST', base(a) + '/runs', raw, 202);
    await request('POST', '/jobs/' + cancelled.id + '/cancel');
    assert.deepEqual(await inspect(cancelled.id), []);
    const key = randomUUID();
    const [first, same] = await Promise.all([1, 2].map(() => request('POST', base(a) + '/runs', raw, 202, key)));
    assert.equal(first.id, same.id);
    await request('POST', base(a) + '/runs', { ...raw, limit: 50 }, 409, key);
    stop = await startResearchWorker();
    await wait(first.id);
    const originalSteps = await inspect(first.id);
    assert.deepEqual(originalSteps[2].output.points, [{ x: 'A', y: 11 }, { x: 'B', y: 17 }]);
    const draft = await request('GET', base(a) + '/runs/' + first.id + '/draft');
    const save = (steps: Step[], status = 201) => request('POST', base(a) + '/templates',
      { source_job_id: first.id, name: 'My chart', steps }, status);
    await save(draft.steps.slice(2), 400);
    const last = structuredClone(draft.steps[2]);
    last.inputs.data = { parameter: 's3_data' };
    const tail = await save([last]);
    const tailJob = await request('POST', base(a) + '/runs', { template_id: tail.id, version: 1, parameters: { s3_data: f1 } }, 202);
    await wait(tailJob.id);
    assert.deepEqual((await inspect(tailJob.id))[0].output, originalSteps[2].output);
    const steps = portable(draft.steps);
    steps[2].inputs.limit = { parameter: 's3_limit' };
    steps[2].inputs.style = { parameter: 's3_style' };
    const saved = await save(steps);
    const path = base(a) + '/templates/' + saved.id;
    await request('GET', path, undefined, 404, randomUUID(), owner);
    await request('GET', path + '?version=2147483647', undefined, 404);
    await request('GET', path + '?version=2147483648', undefined, 400);
    await request('POST', base(a) + '/runs', { template_id: saved.id, version: 2147483648, parameters: {} }, 400);
    const target = { target_project_id: b, version: 1 };
    const preview = await request('POST', path + '/preview', target);
    assert.equal(preview.tools.length, 3);
    assert.ok(preview.environment);
    assert.equal(preview.bindings.length, 5);
    const copy = await request('POST', path + '/copy', target, 201);
    for (const secret of [f1.document_id, f1.revision_id, 'private.csv', first.id, 'temp"', 'grant_revision']) {
      assert.ok(!JSON.stringify(copy).includes(secret));
    }
    assert.equal(copy.source_job_id, null);
    const params = { s1_file: f2, s2_x: 'day', s2_y: 'value', s3_limit: 50, s3_style: 'bar' };
    const rerun = (parameters: object, status = 202) => request('POST', base(b) + '/runs',
      { template_id: copy.id, version: 1, parameters }, status);
    const next = await rerun(params);
    const job = await wait(next.id);
    assert.equal(job.payload.files.s1.revision_id, f2.revision_id);
    assert.deepEqual(job.payload.parameters, params);
    const chart = (await inspect(next.id))[2].output;
    assert.deepEqual(chart.points, [{ x: 'Mon, PM', y: 91 }, { x: '<script>', y: 43 }]);
    assert.doesNotMatch(chart.svg, /<script>/);
    assert.notEqual(chart.svg, originalSteps[2].output.svg);
    const edit = { name: 'Edited', version: 1, steps };
    const copiedPath = base(b) + '/templates/' + copy.id;
    assert.equal((await request('PUT', copiedPath, edit)).version, 2);
    await request('PUT', copiedPath, edit, 409);
    assert.equal((await request('GET', copiedPath + '?version=1')).name, 'My chart');
    assert.equal((await request('GET', '/jobs/' + next.id)).payload.version, 1);
    assert.equal((await rerun({ ...params, s1_file: f1 }, 403)).error.code, 'workflow_file_denied');
    await rerun({ ...params, s3_limit: -1 }, 400);
    await rerun({ ...params, s3_style: 'unknown' }, 400);
    await rerun({ ...params, grant: 'leak' }, 400);
    const failed = await rerun({ ...params, s2_y: 'absent' });
    const failure = await wait(failed.id, 'failed');
    assert.equal(failure.error_code, 'missing_column');
    assert.match(failure.error, /第 2 步「选择两列」.*找不到列「absent」/);
    const partial = await inspect(failed.id);
    assert.deepEqual(partial.map((s: Step & { status: string }) => s.status), ['succeeded', 'failed']);
    assert.deepEqual(partial[0].output, (await inspect(next.id))[0].output);
    assert.equal(partial[1].reason_code, 'missing_column');
    process.env.FERAE_DISABLED_WORKFLOW_TOOLS = 'chart.plot';
    assert.equal((await rerun(params, 409)).error.code, 'tool_unavailable');
    assert.equal((await inspect(next.id))[2].output.svg, chart.svg);
    assert.deepEqual(await inspect(first.id), originalSteps);
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [b, reader]);
    await request('GET', '/jobs/' + next.id + '/steps', undefined, 404);
    await request('GET', copiedPath, undefined, 404);
    await rerun(params, 404);
  } finally {
    if (disabled === undefined) delete process.env.FERAE_DISABLED_WORKFLOW_TOOLS;
    else process.env.FERAE_DISABLED_WORKFLOW_TOOLS = disabled;
    await stop?.();
    await app.close();
    await closeDb();
    process.env.DATABASE_URL = original;
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
