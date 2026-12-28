import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { client, sha } from '../../scripts/work-client.mjs';
import { circuit, measureRC } from '../../scripts/rc-client.mjs';
import { linuxFixture } from './local-run-worker.mjs';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

const runFile = promisify(execFile);
const output = (bytes) => ({
  status: 'succeeded',
  content: { byte_size: bytes.length, sha256: sha(bytes) },
  tool_calls: 1,
  bytes: (async function* () {
    yield bytes.subarray(0, 3);
    yield bytes.subarray(3);
  })(),
});
async function collect(request) {
  const parts = [];
  for await (const chunk of request.read(request.input.input_version_ids[0])) parts.push(chunk);
  return Buffer.concat(parts);
}
async function simulate(request, root) {
  // Only the two fixed synthetic circuits enter the test executable. Never run uploaded directives.
  const bytes = await collect(request);
  assert.ok(bytes.equals(circuit(1)) || bytes.equals(circuit(2)));
  const cwd = await mkdtemp(join(root, 'rc-'));
  try {
    const start = performance.now();
    await writeFile(join(cwd, 'rc.cir'), bytes);
    await runFile('ngspice', ['-n', '-b', 'rc.cir'], { cwd, timeout: 8000, signal: request.signal });
    return { ...output(await readFile(join(cwd, 'data'))), execution_ms: performance.now() - start };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
const failure = (code, status = 409) => ({ code, status });
const deadline = () => AbortSignal.timeout(15000);
async function terminal(api, id, cursor = '') {
  let last;
  for await (const row of api.watch(id, cursor, deadline())) last = row;
  assert.ok(last && ['succeeded', 'cancelled', 'failed'].includes(last.status));
  assert.equal(last.id, id);
  return last;
}

test('Job detail and cancellation model null SQL values without widening job creation', async () => {
  const api = JSON.parse(await readFile(new URL('../../docs/openapi.json', import.meta.url), 'utf8'));
  for (const operation of [api.paths['/api/v1/jobs/{id}'].get, api.paths['/api/v1/jobs/{id}/cancel'].post]) {
    assert.equal(operation.responses[200].content['application/json'].schema.$ref, '#/components/schemas/Job');
  }
  const input = api.paths['/api/v1/jobs'].post.requestBody.content['application/json'].schema.properties;
  const fields = api.components.schemas.Job.properties;
  for (const key of ['document_id', 'revision_id', 'project_id', 'provider_id', 'embedding_provider_id']) {
    assert.equal(fields[key].nullable, true, key);
    assert.equal(input[key].format, 'uuid', key);
    assert.ok(!input[key].nullable, key);
  }
  assert.equal(fields.result.nullable, true);
  assert.ok(!Object.hasOwn(input, 'result'));
});

test('HTTP errors before SSE and downloads are JSON, range errors are empty and upload checks report 422', async () => {
  const api = JSON.parse(await readFile(new URL('../../docs/openapi.json', import.meta.url), 'utf8'));
  const replies = (path, method = 'get') => api.paths['/api/v1/' + path][method].responses;
  const error = (response) => {
    assert.deepEqual(Object.keys(response.content), ['application/json']);
    assert.equal(response.content['application/json'].schema.$ref, '#/components/schemas/ApiError');
  };
  for (const form of ['jobs', 'runs']) {
    const events = replies(form + '/{id}/events');
    assert.deepEqual(Object.keys(events[200].content), ['text/event-stream']);
    for (const code of [401, 404, 503]) error(events[code]);
  }
  const file = replies('artifact-versions/{id}/content');
  for (const code of [200, 206]) assert.equal(file[code].content['application/octet-stream'].schema.format, 'binary');
  for (const code of [401, 404]) error(file[code]);
  assert.equal(file[416].content, undefined);
  const upload = api.paths['/api/v1/artifact-uploads'].post;
  const target = upload.requestBody.content['application/json'].schema.properties;
  assert.equal(target.byte_size.minimum, 0);
  assert.equal(target.sha256.pattern, '^[a-f0-9]{64}$');
  for (const op of [upload, api.paths['/api/v1/runs'].post]) {
    const key = op.parameters.find((param) => param.name === 'idempotency-key');
    assert.equal(key.required, true);
    assert.equal(key.schema.maxLength, 200);
    assert.equal(key.schema.minLength, 1);
  }
  const chunk = replies('artifact-uploads/{id}/chunks/{index}', 'put');
  for (const code of [415, 422, 429, 503]) error(chunk[code]);
  error(replies('artifact-uploads/{id}/complete', 'post')[422]);
});

test(
  'project runs and work versions',
  // This suite can exercise both a real Linux environment and a full
  // pg_dump/restore. Keep each dispatch and request deadline independent.
  { skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 300000 },
  async (t) => {
    requireDisposableDatabase();
    assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
    await mkdir('work', { recursive: true });
    const root = await mkdtemp(resolve('work', 'project-runs-'));
    const url = new URL(process.env.DATABASE_URL);
    const admin = new pg.Client({ connectionString: url.href });
    await admin.connect();
    const schema = 'project_test_' + randomUUID().replaceAll('-', '');
    await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await admin.query('CREATE SCHEMA ' + schema);
    await admin.query(
      'CREATE TABLE ' +
        schema +
        '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const isolated = new URL(url);
    isolated.searchParams.set('options', '-csearch_path=' + schema + ',public');
    process.env.DATABASE_URL = isolated.href;
    process.env.DATA_DIR = root;
    const { db, migrate, transaction } = await import('../../server/db.ts');
    const { createApp } = await import('../../server/app.ts');
    const { config } = await import('../../server/config.ts');
    const { hashToken } = await import('../../server/auth.ts');
    const workspace = randomUUID(),
      owner = randomUUID(),
      editor = randomUUID(),
      project = randomUUID();
    const a = randomUUID(),
      b = randomUUID(),
      c = randomUUID();
    let app;
    t.after(async () => {
      try {
        await app?.close();
        await db.end();
        // Cancellation can occur after the dump dropped this schema.
        await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await admin.end();
        await rm(root, { recursive: true, force: true });
      }
    });
    await migrate();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'work')", [workspace]);
    for (const id of [owner, editor])
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'tester','member')", [id, workspace]);
    for (const [id, token] of [
      [owner, a],
      [editor, b],
      [owner, c],
    ])
      await db.query(
        "INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [randomUUID(), id, hashToken(token)],
      );
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'synthetic')", [
      project,
      workspace,
      owner,
    ]);
    const grant = () =>
      db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor') ON CONFLICT DO NOTHING", [
        project,
        editor,
      ]);
    const revoke = () => db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, editor]);
    await grant();
    await t.test('batch turns rotate across projects without moving enrichment ahead of normal jobs', async () => {
      const { claimJob, finishJob } = await import('../../server/research/jobs.ts');
      const other = randomUUID();
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'secondary')", [
        other, workspace, owner,
      ]);
      const add = async (scope, kind) => {
        const id = randomUUID();
        await db.query(
          'INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id) VALUES($1,$2,$3,$4,$5)',
          [id, owner, workspace, kind, scope],
        );
        return id;
      };
      const take = async (id) => {
        const job = await claimJob('batch');
        assert.equal(job?.id, id, 'unexpected ' + job?.kind);
        await finishJob(job, 'succeeded', {});
      };
      const a1 = await add(project, 'suggestions');
      const a2 = await add(project, 'suggestions');
      const b1 = await add(other, 'suggestions');
      const b2 = await add(other, 'index_enrichment');
      await take(a1);
      await take(b1);
      await take(a2);
      await take(await add(project, 'suggestions'));
      await take(b2);
    });
    let enabled = true,
      submit,
      lookup,
      submits = 0,
      unavailableCancel;
    const cancellations = new Map();
    const tool = { tool: 'chart', version: '1', environment: 'test' };
    const adapter = {
      ...tool,
      enabled: () => enabled,
      idempotent: false,
      submit: (request) => {
        submits++;
        return submit(request);
      },
      lookup: (request) => lookup(request),
      cancel: async ({ run_id, user_id, project_id, external_id }) => {
        cancellations.set(run_id, { user_id, project_id, external_id });
        if (run_id === unavailableCancel) throw Error('disconnected');
      },
    };
    const rc = { tool: 'ngspice', version: '44.2', environment: 'local-test' };
    const executors = [adapter];
    if (process.env.FERAE_NGSPICE_TESTS === '1')
      executors.push({
        ...adapter,
        ...rc,
        idempotent: true,
        submit: (req) => simulate(req, root),
        lookup: async () => ({ status: 'missing' }),
      });
    const start = async () => {
      t.signal.throwIfAborted();
      app = await createApp({ logger: false, executors });
      const origin = await app.listen({ port: 0, host: '127.0.0.1' });
      return [a, b, c].map((token) => client(origin, token, config.publicOrigin));
    };
    let [alice, bob, again] = await start();
    const target = (kind) => ({ project_id: project, kind });
    const edit = (row) => ({ ...target(row.kind), artifact_id: row.artifact_id, expected_version_id: row.id });
    const task = (row) => ({ ...target('svg'), input_version_ids: [row.id], ...tool });
    const read = async (api, id) => Buffer.from(await (await api.content(id)).arrayBuffer());
    const meta = (api, id) => api.get('/artifact-versions/' + id);
    const poll = async (id, stage) => {
      for (let i = 0; i < 120; i++) {
        const row = await alice.get('/runs/' + id);
        if (row.stage === stage) return row;
        await delay(75);
      }
      throw Error('stage timeout: ' + stage);
    };
    for (const route of ['jobs', 'runs']) {
      await t.test('SSE /' + route + ' skips a connection closed during initial authorization', async (ctx) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id,queue,payload)
           VALUES($1,$2,$3,'external_run',$4,'external',$5)`,
          [id, owner, workspace, project, { tool: 'offline' }],
        );
        await db.query('INSERT INTO executor_runs(job_id) VALUES($1)', [id]);
        const path = '/' + route + '/' + id + '/events';
        const stop = new AbortController();
        const disconnected = new Promise((resolve) => {
          app.server.once('request', (_, response) => response.once('close', () => resolve(response)));
        });
        const sizes = [];
        const query = db.query.bind(db);
        ctx.mock.method(db, 'query', async (sql, args) => {
          const result = await query(sql, args);
          if (!stop.signal.aborted && args?.includes(id)) {
            stop.abort();
            // Hold the first read until the server has observed the socket closing.
            await disconnected;
          }
          const ids = args?.find(value => Array.isArray(value) && value.includes(id));
          if (ids) sizes.push(ids.length);
          return result;
        });
        await assert.rejects(alice.request(path, { signal: stop.signal }), { name: 'AbortError' });
        const closed = await disconnected;
        const live = await again.request(path, { signal: deadline() });
        await db.query("UPDATE research_jobs SET status='cancelled' WHERE id=$1", [id]);
        assert.match(await live.text(), /event: complete/);
        assert.ok(sizes.length && sizes.every(size => size === 1), 'only the new socket should poll: ' + sizes);
        assert.equal(closed.headersSent, false);
      });
    }

    await t.test('a terminal snapshot larger than the slow-client watermark replays with its completion', async () => {
      const id = randomUUID();
      const { rows: [row] } = await db.query(
        `INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id,status,error_code,progress)
          VALUES($1,$2,$3,'suggestions',$4,'failed','fixture_error',jsonb_build_object('pad',repeat('x',1048576)))
          RETURNING event_cursor`,
        [id, owner, workspace, project],
      );
      const response = await again.request('/jobs/' + id + '/events?cursor=' + row.event_cursor, { signal: deadline() });
      const body = await response.text();
      assert.ok(body.length > 1048576);
      assert.ok(body.includes('"error_code":"fixture_error"'));
      assert.ok(body.endsWith('event: complete\ndata: ' + JSON.stringify({ id, status: 'failed' }) + '\n\n'));
    });

    await t.test('new progress does not reset a stalled SSE write deadline', async (ctx) => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id,progress)
          VALUES($1,$2,$3,'suggestions',$4,jsonb_build_object('pad',repeat('x',131072)))`,
        [id, owner, workspace, project],
      );
      const connected = new Promise((resolve) => {
        app.server.once('request', (_, response) => {
          // Keep the initial snapshot in the HTTP write buffer across two polls.
          response.cork();
          resolve(response);
        });
      });
      const stop = new AbortController();
      const pending = alice.request('/jobs/' + id + '/events', { signal: stop.signal }).catch(() => {});
      const response = await connected;
      const until = async (ready, message) => {
        for (let i = 0; i < 100 && !ready(); i++) await delay(50);
        assert.ok(ready(), message);
      };
      try {
        await until(() => response.writableNeedDrain, 'expected backpressure on the initial snapshot');
        const initial = response.writableLength;
        let now = Date.now() + 8000;
        ctx.mock.method(Date, 'now', () => now);
        await db.query(`UPDATE research_jobs SET progress='{"tick":1}' WHERE id=$1`, [id]);
        await until(() => response.writableLength > initial, 'expected a second snapshot before the deadline');
        assert.equal(response.destroyed, false);
        now += 8000;
        await until(() => response.destroyed, 'the original write has been stalled for 16 seconds');
      } finally {
        stop.abort();
        response.destroy();
        await pending;
        await db.query("UPDATE research_jobs SET status='cancelled' WHERE id=$1", [id]);
      }
    });

    await t.test('uploaded parse cancellation rechecks access and leaves the new revision intact', async (ctx) => {
      const upload = async (path, text) => {
        const raw = new FormData();
        raw.set('file', new Blob([text], { type: 'text/markdown' }), 'synthetic.md');
        if (path === '/documents') raw.set('project_id', project);
        const response = await bob.request(path, { method: 'POST', raw });
        assert.equal(response.status, 201);
        const saved = await response.json();
        assert.ok(saved.id && saved.revision_id && saved.job_id);
        return saved;
      };
      const first = await upload('/documents', 'first version');
      try {
        const path = '/jobs/' + first.job_id;
        const second = await upload('/documents/' + first.id + '/revisions', 'new version');
        assert.notEqual(first.revision_id, second.revision_id);
        await assert.rejects(alice.get(path), failure('job_not_found', 404));
        try {
          await db.query("UPDATE users SET role='viewer' WHERE id=$1", [editor]);
          await assert.rejects(bob.post(path + '/cancel'), failure('DOCUMENT_READ_ONLY', 403));
          await db.query('UPDATE users SET active=false WHERE id=$1', [editor]);
          await assert.rejects(bob.get(path), { status: 401 });
        } finally {
          await db.query("UPDATE users SET role='member',active=true WHERE id=$1", [editor]);
        }
        const pending = await bob.get(path);
        assert.equal(pending.status, 'queued');
        assert.equal(pending.revision_id, first.revision_id);
        assert.equal(pending.project_id, null);
        assert.ok(!Object.hasOwn(pending, 'parser_access'));
        // Observe the same three business statements whether issued by the
        // pool or the checked-out cancellation transaction.
        const calls = ctx.mock.method(pg.Client.prototype, 'query');
        let stopped;
        try {
          stopped = await bob.post(path + '/cancel');
          const keys = [first.job_id, first.id, first.revision_id];
          // Ignore the session lookup and any unrelated background poll.
          const scoped = calls.mock.calls.filter(({ arguments: [, args] }) =>
            Array.isArray(args) && args.some((value) => keys.includes(value)),
          );
          assert.equal(scoped.length, 3, 'two private reads and one fenced cancellation');
        } finally {
          calls.mock.restore();
        }
        assert.equal(stopped.status, 'cancelled');
        const flag = await db.query('SELECT cancel_requested FROM research_jobs WHERE id=$1', [first.job_id]);
        assert.equal(flag.rows[0].cancel_requested, true);
        assert.ok(!Object.hasOwn(stopped, 'parser_access'));
        assert.equal((await bob.post(path + '/cancel')).event_cursor, stopped.event_cursor);
        assert.equal((await bob.get('/jobs/' + second.job_id)).status, 'queued');
        const current = await db.query('SELECT current_revision_id FROM documents WHERE id=$1', [first.id]);
        assert.equal(current.rows[0].current_revision_id, second.revision_id);
      } finally {
        await db.query('DELETE FROM documents WHERE id=$1', [first.id]);
      }
    });

    let csv, chart, note, latest;
    await t.test(
      'private parser subscriptions recheck edit access and the exact source revision on every tick',
      async () => {
        const source = async () => {
          const document = randomUUID(),
            revision = randomUUID();
          await db.query(
            "INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'seed','markdown')",
            [document, workspace, owner],
          );
          await db.query(
            `INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
           VALUES($1,$2,'test','sample.md','text/markdown','synthetic',0,'queued')`,
            [revision, document],
          );
          await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, document]);
          return { document, revision };
        };
        const observe = async (api, actor, kind, { document, revision }) => {
          const id = randomUUID();
          await db.query(
            'INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id) VALUES($1,$2,$3,$4,$5,$6)',
            [id, actor, workspace, kind, document, revision],
          );
          const path = '/jobs/' + id + '/events?cursor=1';
          const response = await api.request(path, { signal: deadline() });
          return { id, path, response };
        };
        const first = await source(),
          second = await source();
        const revoked = await observe(bob, editor, 'parse', first);
        const mismatch = await observe(alice, owner, 'index_enrichment', first);
        const allowed = await observe(alice, owner, 'parse', second);
        const session = randomUUID(), token = randomUUID();
        await db.query(
          "INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
          [session, owner, hashToken(token)],
        );
        const peer = client(new URL(allowed.response.url).origin, token, config.publicOrigin);
        const expired = await peer.request(allowed.path, { signal: deadline() });
        try {
          // Commit permission changes and completion together so a subscriber
          // can never legitimately see a stopped job before access changes.
          await db.query(
            `WITH downgrade AS (UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2),
             logout AS (UPDATE sessions SET revoked_at=now() WHERE id=$7)
           UPDATE research_jobs SET status='succeeded',
             revision_id=CASE WHEN id=$3 THEN $4 ELSE revision_id END,
             result=jsonb_build_object('label',CASE WHEN id=$5 THEN 'visible-result' ELSE 'private-result' END)
           WHERE id=ANY($6::uuid[])`,
            [project, editor, mismatch.id, second.revision, allowed.id, [revoked.id, mismatch.id, allowed.id], session],
          );
          const [blocked, stale, delivered, loggedOut] = await Promise.all(
            [revoked.response, mismatch.response, allowed.response, expired].map(response => response.text()),
          );
          assert.match(loggedOut, /session_expired/);
          await assert.rejects(peer.request(allowed.path), { status: 401 });
          for (const text of [blocked, stale, loggedOut]) {
            assert.match(text, /event: error/);
            assert.doesNotMatch(text, /event: complete|private-result|visible-result/);
          }
          assert.match(delivered, /visible-result/);
          assert.match(delivered, /event: complete/);
          assert.doesNotMatch(delivered, /private-result|scope_valid|actor_name|actor_role|session_ids/);
          assert.ok(!delivered.includes(session));
          await assert.rejects(bob.request(revoked.path), failure('DOCUMENT_READ_ONLY', 403));
          await assert.rejects(alice.request(mismatch.path), failure('revision_not_found', 404));
        } finally {
          await db.query("UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2", [
            project,
            editor,
          ]);
          await db.query('DELETE FROM documents WHERE id=ANY($1::uuid[])', [[first.document, second.document]]);
        }
      },
    );
    await t.test('resumable chunks, authorization, duplicate requests and explicit revision conflicts', async () => {
      const bytes = Buffer.from('x,y\n1,2\n2,3\n');
      const body = { ...target('csv'), byte_size: bytes.length, sha256: sha(bytes) };
      const key = randomUUID();
      const pending = await alice.post('/artifact-uploads', body, key);
      assert.equal((await alice.post('/artifact-uploads', body, key)).id, pending.id);
      await assert.rejects(
        alice.post('/artifact-uploads', { ...body, kind: 'cad' }, key),
        failure('idempotency_conflict'),
      );
      await assert.rejects(bob.get('/artifact-uploads/' + pending.id), failure('version_not_found', 404));
      await assert.rejects(alice.content(pending.id), failure('version_not_found', 404));
      assert.deepEqual((await bob.get('/projects/' + project + '/artifacts')).items, []);
      const origin = new URL((await alice.request('/artifact-uploads/' + pending.id)).url).origin;
      for (const path of [
        'jobs/' + randomUUID() + '/events',
        'runs/' + randomUUID() + '/events',
        'artifact-versions/' + pending.id + '/content',
      ]) {
        const response = await fetch(origin + '/api/v1/' + path, {
          headers: { cookie: 'ferae_session=' + a },
          signal: deadline(),
        });
        assert.equal(response.status, 404);
        assert.match(response.headers.get('content-type'), /^application\/json\b/);
        assert.ok((await response.json()).error.code);
      }
      const mismatch = await alice.post('/artifact-uploads', { ...body, sha256: '0'.repeat(64) }, randomUUID());
      const upload = '/artifact-uploads/' + mismatch.id;
      await assert.rejects(alice.request(upload + '/chunks/0', {
        method: 'PUT', raw: bytes,
        extra: { 'content-type': 'application/octet-stream', 'x-chunk-sha256': '0'.repeat(64) },
      }), failure('CHUNK_HASH_MISMATCH', 422));
      await alice.chunk(mismatch.id, 0, bytes);
      await assert.rejects(alice.post(upload + '/complete'), failure('upload_hash_mismatch', 422));
      await alice.request(upload, { method: 'DELETE' });
      await assert.rejects(alice.chunk(pending.id, 0, bytes.subarray(1)), failure('CHUNK_SIZE_MISMATCH', 400));
      await assert.rejects(alice.post('/artifact-uploads/' + pending.id + '/complete'), failure('upload_incomplete'));
      await alice.chunk(pending.id, 0, bytes);
      await alice.chunk(pending.id, 0, bytes);
      assert.deepEqual((await again.get('/artifact-uploads/' + pending.id)).received_chunks, [0]);
      csv = await again.save(target('csv'), bytes, key);
      assert.equal(csv.id, pending.id);
      assert.deepEqual(await read(bob, csv.id), bytes);
      assert.equal((await alice.post('/artifact-uploads/' + pending.id + '/complete')).id, csv.id);
      const other = await alice.post('/projects', { title: 'other', visibility: 'private' });
      await assert.rejects(alice.submit({ ...task(csv), project_id: other.id }), failure('version_not_found', 404));
    });
    await t.test('queue limits are independent per project and actor, including concurrent last-slot requests', async () => {
      const other = await alice.post('/projects', { title: 'separate load', visibility: 'private' });
      const backlog = [];
      const queue = async (user, scope, count) => {
        const ids = Array.from({ length: count }, () => randomUUID());
        backlog.push(...ids);
        await db.query(
          `INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,available_at)
          SELECT id,$2,$3,$4,'external_run','external',now()+interval '1 hour' FROM unnest($1::uuid[]) id`,
          [ids, user, workspace, scope],
        );
      };
      try {
        // Each quota has one place left. Their union already exceeds 32.
        await queue(owner, other.id, 31);
        await queue(editor, project, 31);
        submit = async () => ({ status: 'running' });
        const keys = [randomUUID(), randomUUID()];
        const results = await Promise.allSettled(keys.map((key) => alice.submit(task(csv), key)));
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        const winner = results.findIndex((r) => r.status === 'fulfilled');
        const run = results[winner].value;
        assert.equal(results[1 - winner].reason.code, 'queue_full');
        assert.equal(results[1 - winner].reason.status, 429);
        assert.equal((await alice.submit(task(csv), keys[winner])).id, run.id);
        await assert.rejects(bob.submit(task(csv)), failure('queue_full', 429));
        const input = await alice.save({ ...target('csv'), project_id: other.id }, Buffer.from('x,y'));
        await assert.rejects(alice.submit({ ...task(input), project_id: other.id }), failure('queue_full', 429));
        const cancelled = await alice.post('/jobs/' + run.id + '/cancel');
        for (const row of [cancelled, await alice.get('/jobs/' + run.id)]) {
          assert.equal(row.id, run.id);
          assert.equal(row.status, 'cancelled');
          assert.equal(row.project_id, project);
          for (const key of ['document_id', 'revision_id', 'provider_id', 'embedding_provider_id', 'result']) {
            assert.equal(row[key], null, key);
          }
        }
      } finally {
        await db.query('DELETE FROM research_jobs WHERE id=ANY($1::uuid[])', [backlog]);
      }
    });
    await t.test('an edit waiting for the host artifact lock leaves the draft budget available', async () => {
      const base = await alice.save(target('markdown'), Buffer.from('original'));
      const key = randomUUID();
      const bytes = Buffer.from('edited');
      let pending, available, waiting = false;
      await admin.query('BEGIN');
      try {
        // A proposal review checks its baseline under this lock before reserving
        // draft space. Probe the budget without introducing a real deadlock.
        await admin.query('SELECT id FROM ' + schema + '.work_artifacts WHERE id=$1 FOR UPDATE', [base.artifact_id]);
        pending = Promise.allSettled([bob.save(edit(base), bytes, key)]);
        for (let i = 0; i < 150 && !waiting; i++) {
          waiting = Boolean((await admin.query(`SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount);
          if (!waiting) await delay(20);
        }
        available = (await admin.query('SELECT pg_try_advisory_xact_lock(7631022) AS acquired')).rows[0].acquired;
      } finally {
        await admin.query('ROLLBACK');
      }
      const [result] = await pending;
      if (result.status === 'rejected') throw result.reason;
      assert.ok(waiting, 'editor was waiting on the host artifact lock');
      assert.ok(available, 'the reviewer can still reserve the draft budget');
      assert.equal(result.value.parent_id, base.id);
      assert.equal((await bob.save(edit(base), bytes, key)).id, result.value.id);
      await assert.rejects(bob.save(edit(base), Buffer.from('other'), key), failure('idempotency_conflict'));
      await assert.rejects(bob.save(edit(base), bytes), failure('version_conflict'));
    });
    await t.test('binary ranges across chunk boundaries, discard, expiry and concurrent editors', async () => {
      const boundary = 8 * 1024 * 1024;
      const bytes = Buffer.alloc(boundary + 11, 0x31);
      bytes.write('hello', boundary - 2);
      const row = await alice.save(target('mesh'), bytes);
      const path = '/artifact-versions/' + row.id + '/content';
      const part = await bob.request(path, { extra: { range: 'bytes=' + (boundary - 2) + '-' + (boundary + 2) } });
      assert.equal(part.status, 206);
      assert.equal(await part.text(), 'hello');
      assert.equal((await bob.request(path, { method: 'HEAD' })).headers.get('content-length'), String(bytes.length));
      const suffix = await bob.request(path, { extra: { range: 'bytes=-2' } });
      assert.equal(await suffix.text(), '11');
      const bad = await fetch((await alice.request(path, { method: 'HEAD' })).url, {
        headers: { cookie: 'ferae_session=' + a, range: 'bytes=99999999-' },
      });
      assert.equal(bad.status, 416);
      assert.equal((await bad.arrayBuffer()).byteLength, 0);
      await assert.rejects(
        alice.request('/artifact-uploads/' + row.id, { method: 'DELETE' }),
        failure('version_sealed'),
      );
      const drafts = await Promise.all(
        [alice, bob].map(async (api) => {
          const pending = await api.post(
            '/artifact-uploads',
            { ...edit(row), byte_size: 1, sha256: sha('x') },
            randomUUID(),
          );
          await api.chunk(pending.id, 0, Buffer.from('x'));
          return { api, id: pending.id };
        }),
      );
      const submitted = await Promise.allSettled(
        drafts.map(({ api, id }) => api.post('/artifact-uploads/' + id + '/complete')),
      );
      assert.equal(submitted.filter((r) => r.status === 'fulfilled').length, 1);
      const loser = submitted.findIndex((r) => r.status === 'rejected');
      assert.equal(submitted[loser].reason.code, 'version_conflict');
      await drafts[loser].api.request('/artifact-uploads/' + drafts[loser].id, { method: 'DELETE' });
      const expired = await alice.post(
        '/artifact-uploads',
        { ...target('cad'), byte_size: 1, sha256: sha('x') },
        randomUUID(),
      );
      await alice.chunk(expired.id, 0, Buffer.from('x'));
      await db.query("UPDATE work_versions SET created_at=now()-interval '25 hours' WHERE id=$1", [expired.id]);
      const { discardDrafts } = await import('../../server/runs/versions.ts');
      const { transaction } = await import('../../server/db.ts');
      await transaction((client) => discardDrafts(client, 'expired'));
      assert.equal((await db.query('SELECT 1 FROM work_chunks WHERE version_id=$1', [expired.id])).rowCount, 0);
      assert.equal(sha(await read(bob, row.id)), row.sha256);
    });
    await t.test('CSV to chart, cross-client markdown references and offline reads after tool disable', async () => {
      submit = async (request) => {
        const points = (await collect(request)).toString().trim().split('\n').slice(1);
        assert.ok(points.every((p) => /^\d+,\d+$/.test(p)));
        return output(
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><polyline points="' + points.join(' ') + '"/></svg>'),
        );
      };
      const key = randomUUID();
      const run = await alice.submit(task(csv), key);
      assert.equal((await alice.submit(task(csv), key)).id, run.id);
      const old = await terminal(bob, run.id);
      assert.equal(old.status, 'succeeded', old.error_code);
      chart = await meta(alice, old.result.version_id);
      assert.deepEqual(chart.input_version_ids, [csv.id]);
      assert.equal(chart.run_id, run.id);
      assert.equal(old.output_bytes, chart.byte_size);
      assert.equal(old.model_tokens, null);
      const refs = [csv.id, chart.id];
      note = await bob.save(
        { ...target('markdown'), input_version_ids: refs },
        Buffer.from(refs.map((id) => '[ref](/api/v1/artifact-versions/' + id + '/content)').join('\n')),
      );
      const changed = await alice.save(edit(csv), Buffer.from('x,y\n1,5\n2,9\n'));
      await assert.rejects(bob.save(edit(csv), Buffer.from('old')), failure('version_conflict'));
      const rerun = await alice.submit({ ...task(changed), ...edit(chart) });
      const result = await terminal(again, rerun.id);
      latest = await meta(again, result.result.version_id);
      assert.equal(latest.parent_id, chart.id);
      const history = (await again.get('/projects/' + project + '/runs?before=' + rerun.id)).items;
      assert.equal(history[0].id, run.id);
      assert.equal(history[0].submit_reservations, 1);
      assert.deepEqual(latest.input_version_ids, [changed.id]);
      assert.equal((await again.get('/artifacts/' + chart.artifact_id)).id, latest.id);
      enabled = false;
      try {
        assert.deepEqual((await meta(again, note.id)).input_version_ids, refs);
        assert.match((await read(again, chart.id)).toString(), /1,2 2,3/);
        assert.match((await read(again, latest.id)).toString(), /1,5 2,9/);
        await assert.rejects(alice.submit(task(changed)), failure('tool_unavailable'));
        assert.equal((await alice.submit(task(csv), key)).id, run.id);
      } finally {
        enabled = true;
      }
      console.log(
        'Chart run metrics',
        JSON.stringify({ queue_ms: old.queue_ms, publication_ms: old.publication_ms, bytes: old.output_bytes }),
      );
    });
    await t.test('project editor runs cannot overwrite a protected field or a later manual version', async () => {
      const bytes = (voltage, connector) => Buffer.from(JSON.stringify({ voltage, connector }));
      const v1 = await alice.save(target('json'), bytes(5, 'A'));
      const root = '/artifacts/' + v1.artifact_id;
      const protect = (version_id, object_id) =>
        alice.post(root + '/edit-boundaries', { version_id, kind: 'field', object_id });
      const remove = (client, id) => client.request(root + '/edit-boundaries/' + id, { method: 'DELETE' });
      const run = async (base) => {
        const input = { ...tool, ...edit(base), input_version_ids: [base.id] };
        return terminal(alice, (await bob.submit(input)).id);
      };
      const field = await protect(v1.id, '/voltage');
      await assert.rejects(remove(bob, field.id), failure('PROJECT_MANAGER_REQUIRED', 403));
      const context = await bob.get(root + '/edit-context');
      assert.equal(context.version_id, v1.id);
      assert.equal(context.boundaries[0].status, 'protected');
      assert.ok(context.objects.some((o) => o.object_id === '/voltage'));
      submit = async (request) => {
        assert.equal(request.boundaries[0].id, field.id);
        assert.deepEqual(await collect(request), bytes(5, 'A'));
        return output(bytes(12, 'B'));
      };
      assert.equal((await run(v1)).error_code, 'edit_blocked');
      assert.equal((await alice.get(root)).id, v1.id);
      let v2;
      submit = async () => {
        v2 = await alice.save(edit(v1), bytes(9, 'C'));
        return output(bytes(5, 'B'));
      };
      assert.equal((await run(v1)).error_code, 'version_conflict');
      assert.deepEqual(await read(bob, (await bob.get(root)).id), bytes(9, 'C'));
      await assert.rejects(protect(v1.id, '/connector'), failure('version_conflict'));
      let later;
      submit = async () => {
        const report = output(bytes(9, 'D'));
        return { ...report, bytes: (async function* () {
          later = await protect(v2.id, '/connector');
          yield* report.bytes;
        })() };
      };
      assert.equal((await run(v2)).error_code, 'edit_blocked');
      assert.equal((await alice.get(root)).id, v2.id);
      await remove(alice, later.id);
      submit = async () => output(bytes(9, 'D'));
      const ok = await run(v2);
      assert.equal(ok.status, 'succeeded', ok.error_code);
      assert.deepEqual(await read(bob, ok.result.version_id), bytes(9, 'D'));
      assert.deepEqual(await read(bob, v1.id), bytes(5, 'A'));
      await revoke();
      await assert.rejects(bob.get(root + '/edit-context'), failure('PROJECT_NOT_FOUND', 404));
      await grant();
      await remove(alice, field.id);
    });
    await t.test('query by remote handle after restart, unknown status and two independent observers', async () => {
      const prior = submits;
      let queries = 0;
      submit = async () => ({ status: 'running', external_id: 'external-1' });
      lookup = async (handle) => {
        assert.equal(handle.external_id, 'external-1');
        if (++queries === 1) {
          const { HttpError } = await import('../../server/errors.ts');
          throw new HttpError(502, 'EXECUTION_UNAVAILABLE', 'temporary transport outage');
        }
        return output(Buffer.from('verified'));
      };
      const run = await alice.submit(task(csv));
      const first = alice.watch(run.id, '', deadline());
      const cursor = (await first.next()).value.event_cursor;
      await first.return();
      await poll(run.id, 'waiting_external');
      await app.close();
      [alice, bob, again] = await start();
      const second = terminal(again, run.id);
      const revoked = bob.watch(run.id, '', deadline());
      await revoked.next();
      await revoke();
      await assert.rejects(revoked.next(), { code: 'access_changed' });
      await assert.rejects(bob.get('/runs/' + run.id), failure('run_not_found', 404));
      await assert.rejects(bob.content(chart.id), { status: 404 });
      const list = '/projects/' + project + '/artifacts';
      await assert.rejects(bob.get(list), failure('PROJECT_NOT_FOUND', 404));
      assert.ok((await alice.get(list)).items.some((item) => item.id === chart.artifact_id));
      await assert.rejects(bob.watch(run.id, cursor).next(), { status: 404 });
      assert.equal((await poll(run.id, 'unknown')).status, 'unknown');
      const end = await second;
      assert.equal(end.status, 'succeeded');
      assert.equal((await terminal(alice, run.id, cursor)).result.version_id, end.result.version_id);
      assert.equal((await terminal(alice, run.id, end.event_cursor)).status, 'succeeded');
      assert.equal(submits - prior, 1);
      assert.equal(queries, 2);
      await grant();
    });
    await t.test('late output loses to user edits, revocation, cancellation and stale leases', async () => {
      const parent = await alice.save(target('markdown'), Buffer.from('v1'));
      let release;
      submit = () =>
        new Promise((resolve) => {
          release = () => resolve(output(Buffer.from('late')));
        });
      const launch = async (api, input) => {
        release = undefined;
        const run = await api.submit(input);
        for (let i = 0; i < 100 && !release; i++) await delay(50);
        assert.ok(release);
        return run.id;
      };
      const stale = await launch(alice, { ...task(parent), ...edit(parent) });
      const edited = await alice.save(edit(parent), Buffer.from('v2'));
      release();
      assert.equal((await terminal(alice, stale)).error_code, 'version_conflict');
      assert.equal((await alice.get('/artifacts/' + parent.artifact_id)).id, edited.id);
      const revoked = await launch(bob, task(csv));
      await revoke();
      release();
      assert.equal((await terminal(alice, revoked)).error_code, 'access_changed');
      await grant();
      const cancelled = await launch(alice, task(csv));
      const late = release;
      const startTime = performance.now();
      await alice.post('/jobs/' + cancelled + '/cancel');
      const next = await launch(alice, task(csv));
      const ms = performance.now() - startTime;
      console.log('Cancellation slot ms', ms);
      assert.ok(ms < 4000);
      late();
      assert.equal((await terminal(alice, cancelled)).status, 'cancelled');
      assert.ok(cancellations.has(cancelled));
      assert.equal((await alice.get('/jobs/' + cancelled + '/outcomes')).items[0].status, 'cancelled');
      await db.query("UPDATE research_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [next]);
      lookup = async () => output(Buffer.from('recovered'));
      release();
      const end = await terminal(alice, next);
      assert.equal(end.status, 'succeeded');
      assert.equal((await read(alice, end.result.version_id)).toString(), 'recovered');
      assert.equal(
        (
          await db.query('SELECT count(*)::int n FROM work_versions WHERE run_id=ANY($1::uuid[])', [
            [revoked, stale, cancelled],
          ])
        ).rows[0].n,
        0,
      );
    });
    await t.test('one slow cancellation cannot hold the dispatch slot of another project', async (ctx) => {
      const { id: other } = await alice.post('/projects', { title: 'short' });
      const input = await alice.save({ kind: 'csv', project_id: other }, Buffer.from('a,b'));
      submit = async () => ({ status: 'running' });
      lookup = async () => ({ status: 'running' });
      const { id } = await alice.submit(task(csv));
      await poll(id, 'waiting_external');
      const started = Promise.withResolvers();
      const ack = Promise.withResolvers();
      const cancel = adapter.cancel;
      ctx.mock.method(adapter, 'cancel', async (handle) => {
        if (handle.run_id === id) {
          started.resolve(handle.signal);
          await ack.promise;
        }
        return cancel(handle);
      });
      try {
        await alice.post('/jobs/' + id + '/cancel');
        const request = await Promise.race([started.promise, delay(6000, null, { ref: false })]);
        assert.ok(request);
        const sent = performance.now();
        let submittedBeforeTimeout = false;
        submit = async () => {
          console.log('Dispatch during pending cancel ms', performance.now() - sent);
          submittedBeforeTimeout = !request.aborted;
          return output(Buffer.from('ready'));
        };
        const next = await alice.submit({ ...task(input), project_id: other });
        assert.equal((await terminal(alice, next.id)).status, 'succeeded');
        assert.ok(submittedBeforeTimeout, 'a slow external cancellation blocked the next dispatch until timeout');
      } finally {
        ack.resolve();
      }
      for (let i = 0; !cancellations.has(id) && i < 80; ++i) await delay(50);
      assert.ok(cancellations.has(id));
      assert.equal((await terminal(alice, id)).status, 'cancelled');
    });
    await t.test('a lease check stops a blocked submission after a writer is downgraded', async () => {
      const started = Promise.withResolvers();
      let finish;
      submit = ({ signal }) => new Promise((resolve) => {
        finish = () => resolve(output(Buffer.from('late output')));
        started.resolve(signal);
      });
      const { id } = await bob.submit(task(csv));
      const signal = await Promise.race([started.promise, delay(5000, null, { ref: false })]);
      assert.ok(signal);
      try {
        await db.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, editor]);
        for (let i = 0; !cancellations.has(id) && i < 100; ++i) await delay(50);
        assert.equal(signal.aborted, true);
        assert.deepEqual(cancellations.get(id), { user_id: editor, project_id: project, external_id: null });
        const failed = await terminal(alice, id);
        assert.equal(failed.status, 'failed');
        assert.equal(failed.error_code, 'access_changed');
        assert.equal(failed.result, null);
      } finally {
        finish();
        await db.query("UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2", [project, editor]);
      }
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [id])).rowCount, 0);
    });
    await t.test('revoking a writer requests durable cleanup of dispatched work, even across a restart', async () => {
      const before = submits;
      const external_id = 'remote-' + randomUUID();
      submit = async () => ({ status: 'running', external_id });
      lookup = async () => ({ status: 'running', external_id });
      const { id } = await bob.submit(task(csv));
      await poll(id, 'waiting_external');
      unavailableCancel = id;
      const state = async () =>
        (await db.query(
          `SELECT j.status,j.error_code,j.cancel_requested,x.cancel_sent_at IS NOT NULL AS sent
           FROM research_jobs j JOIN executor_runs x ON x.job_id=j.id WHERE j.id=$1`, [id],
        )).rows[0];
      try {
        await revoke();
        assert.equal((await terminal(alice, id)).error_code, 'access_changed');
        const failed = { status: 'failed', error_code: 'access_changed', cancel_requested: true };
        assert.deepEqual(await state(), { ...failed, sent: false });
        for (let i = 0; !cancellations.has(id) && i < 120; ++i) await delay(75);
        assert.deepEqual(cancellations.get(id), { user_id: editor, project_id: project, external_id });
        await app.close();
        cancellations.delete(id);
        unavailableCancel = undefined;
        [alice, bob, again] = await start();
        for (let i = 0; !(await state()).sent && i < 120; ++i) await delay(75);
        assert.deepEqual(cancellations.get(id), { user_id: editor, project_id: project, external_id });
        assert.deepEqual(await state(), { ...failed, sent: true });
        assert.equal(submits - before, 1);
        assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [id])).rowCount, 0);
        await assert.rejects(bob.get('/runs/' + id), failure('run_not_found', 404));
      } finally {
        unavailableCancel = undefined;
        await grant();
      }
    });
    await t.test(
      'lost acknowledgement never repeats an unsafe step, missing idempotent input may be retried',
      async () => {
        const count = submits;
        submit = async () => {
          throw Error('transport unavailable');
        };
        let checks = 0;
        lookup = async () => {
          checks++;
          return { status: 'missing' };
        };
        const unsafe = await alice.submit(task(csv));
        await poll(unsafe.id, 'unknown');
        for (let i = 0; !checks && i < 80; i++) await delay(100);
        assert.ok(checks > 0);
        assert.equal(submits, count + 1);
        await alice.post('/jobs/' + unsafe.id + '/cancel');
        assert.equal((await terminal(alice, unsafe.id)).status, 'cancelled');
        await assert.rejects(alice.post('/jobs/' + unsafe.id + '/retry'), failure('new_run_required'));
        adapter.idempotent = true;
        try {
          const identities = [];
          lookup = async (handle) => {
            // A remote poll can edit its own handle, never the next submission's identity.
            handle.run_id = randomUUID();
            handle.project_id = randomUUID();
            handle.external_id = 'other';
            return { status: 'missing' };
          };
          submit = async ({ run_id, project_id, external_id }) => {
            identities.push([run_id, project_id, external_id]);
            return submits === count + 2 ? { status: 'unknown' } : output(Buffer.from('retried'));
          };
          const safe = await alice.submit(task(csv));
          const end = await terminal(alice, safe.id);
          assert.equal(end.status, 'succeeded');
          assert.equal(submits, count + 3);
          assert.equal(end.submit_reservations, 2);
          assert.deepEqual(identities, [[safe.id, project, null], [safe.id, project, null]]);
          assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [safe.id])).rowCount, 1);
        } finally {
          adapter.idempotent = false;
        }
      },
    );
    await t.test('executor results share draft capacity and resume by lookup after space is released', async () => {
      const { uploadConfig } = await import('../../server/uploads/config.ts');
      const limit = uploadConfig.temporaryBudget;
      const slots = uploadConfig.maxActivePerUser;
      let pending, uploader = bob;
      try {
        // The integrated host publishes bounded bytes in a single transaction.
        // It shares the draft budget, including with ordinary HTTP uploads.
        const { beginVersion, insertChunk, lockWriter, parseTarget, seal, versionMetadata } =
          await import('../../server/runs/versions.ts');
        const store = (value) => transaction(async (conn) => {
          await lockWriter(conn, owner, project);
          const bytes = Buffer.from(value);
          const hash = sha(bytes);
          const draft = await beginVersion(conn, owner, parseTarget(target('markdown')),
            { byte_size: bytes.length, sha256: hash }, { key: randomUUID(), hash });
          await insertChunk(conn, draft.id, 0, hash, bytes);
          const stored = await seal(conn, draft);
          return versionMetadata(conn, stored.id);
        });
        uploadConfig.temporaryBudget = 10;
        assert.equal((await store('hello')).sha256, sha('hello'));
        await assert.rejects(store('over budget'), { statusCode: 413, code: 'artifact_too_large' });
        await assert.rejects(alice.post('/artifact-uploads',
          { ...target('mesh'), byte_size: 11, sha256: sha('over budget') }, randomUUID()),
          failure('artifact_too_large', 413));
        pending = await bob.post('/artifact-uploads',
          { ...target('mesh'), byte_size: 9, sha256: sha('123456789') }, randomUUID());
        await assert.rejects(store('abc'), { statusCode: 429, code: 'upload_busy' });
        const before = submits;
        let opened = 0, lookups = 0;
        const result = () => ({
          ...output(Buffer.from('abc')),
          external_id: 'saved-output',
          bytes: (async function* () {
            opened++;
            yield Buffer.from('abc');
          })(),
        });
        submit = async () => result();
        lookup = async ({ external_id }) => {
          lookups++;
          assert.equal(external_id, 'saved-output');
          return result();
        };
        const run = await alice.submit(task(csv));
        const waitForTurn = async (previous) => {
          for (let i = 0; i < 120; i++) {
            const row = await alice.get('/runs/' + run.id);
            if (row.dispatch_checks > previous && row.status !== 'running') return row;
            await delay(75);
          }
          throw Error('output capacity check timed out');
        };
        const waiting = await waitForTurn(0);
        assert.equal(waiting.stage, 'waiting_capacity');
        assert.equal(waiting.status, 'queued');
        assert.equal(waiting.result, null);
        const wake = () => db.query('UPDATE research_jobs SET available_at=now() WHERE id=$1', [run.id]);
        await wake();
        assert.equal((await waitForTurn(waiting.dispatch_checks)).stage, 'waiting_capacity');
        assert.equal(opened, 0);
        assert.equal(lookups, 0, 'do not ask the executor to fetch output while the local budget is full');
        assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [run.id])).rowCount, 0);
        await bob.request('/artifact-uploads/' + pending.id, { method: 'DELETE' });
        pending = null;
        await wake();
        const done = await terminal(again, run.id, waiting.event_cursor);
        assert.equal(done.status, 'succeeded');
        assert.equal((await read(bob, done.result.version_id)).toString(), 'abc');
        assert.equal(done.submit_reservations, 1);
        assert.equal(submits, before + 1);
        assert.equal(lookups, 1);
        assert.equal(opened, 1);
        assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [run.id])).rowCount, 1);

        uploadConfig.temporaryBudget = 2;
        const impossible = await alice.submit(task(csv));
        assert.equal((await terminal(alice, impossible.id)).error_code, 'artifact_too_large');
        assert.equal(opened, 1, 'an oversized output must fail before opening its stream');
        assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [impossible.id])).rowCount, 0);

        uploadConfig.temporaryBudget = limit;
        uploadConfig.maxActivePerUser = 1;
        uploader = alice;
        pending = await uploader.post('/artifact-uploads',
          { ...target('mesh'), byte_size: 1, sha256: sha('a') }, randomUUID());
        const sent = submits;
        const cancelled = await alice.submit(task(csv));
        const paused = await poll(cancelled.id, 'waiting_capacity');
        assert.equal(paused.submit_reservations, 0);
        assert.equal(submits, sent, 'a full slot count is known before starting the executor');
        await alice.post('/jobs/' + cancelled.id + '/cancel');
        assert.equal((await terminal(again, cancelled.id)).status, 'cancelled');
        assert.equal(opened, 1);
        assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [cancelled.id])).rowCount, 0);
        await alice.request('/artifact-uploads/' + pending.id, { method: 'DELETE' });
        pending = null;

        // Lose the remote connection while bytes are being received. A local
        // cancellation must not hold a slot until the adapter acknowledges it.
        let release, received;
        const stalled = new Promise((resolve) => { release = resolve; });
        const chunkInserted = new Promise((resolve) => { received = resolve; });
        try {
          submit = async () => ({
            ...output(Buffer.from('abc')),
            bytes: (async function* () {
              yield Buffer.from('abc');
              received();
              await stalled;
            })(),
          });
          const active = await alice.submit(task(csv));
          unavailableCancel = active.id;
          await poll(active.id, 'uploading');
          await Promise.race([chunkInserted, delay(5000, null, { ref: false })]);
          const staged = await db.query(
            'SELECT id,artifact_id FROM work_versions WHERE run_id=$1 AND sealed_at IS NULL', [active.id]);
          assert.equal(staged.rowCount, 1);
          assert.equal((await db.query('SELECT 1 FROM work_chunks WHERE version_id=$1', [staged.rows[0].id])).rowCount, 1);
          await alice.post('/jobs/' + active.id + '/cancel');
          assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [active.id])).rowCount, 0);
          assert.equal((await db.query('SELECT 1 FROM work_chunks WHERE version_id=$1', [staged.rows[0].id])).rowCount, 0);
          assert.equal((await db.query('SELECT 1 FROM work_artifacts WHERE id=$1', [staged.rows[0].artifact_id])).rowCount, 0);
          pending = await alice.post('/artifact-uploads',
            { ...target('mesh'), byte_size: 1, sha256: sha('b') }, randomUUID());
          release();
          for (let i = 0; i < 120 && !cancellations.has(active.id); i++) await delay(75);
          assert.ok(cancellations.has(active.id), 'a dispatched run needs a remote cancellation');
          assert.ok(!cancellations.has(cancelled.id), 'an undispatched job has no external work to cancel');
          assert.equal((await terminal(alice, active.id)).status, 'cancelled');
        } finally {
          release();
          unavailableCancel = undefined;
        }
      } finally {
        uploadConfig.temporaryBudget = limit;
        uploadConfig.maxActivePerUser = slots;
        if (pending) await uploader.request('/artifact-uploads/' + pending.id, { method: 'DELETE' });
      }
    });

    await t.test('an unrelated remote reply cannot publish or authorize a second submission', async () => {
      const prior = submits;
      const handles = [];
      let opened = false;
      submit = async () => ({ status: 'running', external_id: 'pinned' });
      lookup = async ({ external_id }) => {
        handles.push(external_id);
        if (handles.length === 1) return { status: 'missing', external_id: 'different' };
        if (handles.length === 2) return {
          ...output(Buffer.from('incorrect')),
          external_id: 'different',
          bytes: (async function* () {
            opened = true;
            yield Buffer.from('incorrect');
          })(),
        };
        return { ...output(Buffer.from('correct')), external_id: 'pinned' };
      };
      adapter.idempotent = true;
      try {
        const run = await alice.submit(task(csv));
        const seen = await poll(run.id, 'unknown');
        assert.equal(seen.result, null);
        const end = await terminal(again, run.id);
        assert.equal(end.status, 'succeeded');
        assert.deepEqual(handles, ['pinned', 'pinned', 'pinned']);
        assert.equal(submits - prior, 1);
        assert.equal(opened, false);
        assert.deepEqual(await read(again, end.result.version_id), Buffer.from('correct'));
      } finally {
        adapter.idempotent = false;
      }
    });

    await t.test('adapter input changes cannot widen reads or redirect a publication', async () => {
      const bound = await alice.save(target('csv'), Buffer.from('pinned'));
      const manual = await alice.save(target('svg'), Buffer.from('manual'));
      const attempts = [];
      submit = async (request) => {
        // The adapter owns its local request. Only the server owns the manifest.
        request.input.input_version_ids.push(manual.id);
        Object.assign(request.input, edit(manual));
        attempts.push(await request.describe(manual.id).then(() => 'allowed', (err) => err.code));
        attempts.push(await (async () => {
          for await (const part of request.read(manual.id)) return part.length;
        })().catch((err) => err.code));
        return output(await collect(request));
      };
      const created = await alice.submit(task(bound));
      const done = await terminal(again, created.id);
      assert.equal(done.status, 'succeeded');
      assert.deepEqual(attempts, ['input_forbidden', 'input_forbidden']);
      assert.equal((await alice.get('/artifacts/' + manual.artifact_id)).id, manual.id);
      assert.notEqual(done.result.artifact_id, manual.artifact_id);
      const published = await meta(again, done.result.version_id);
      assert.deepEqual(published.input_version_ids, [bound.id]);
      assert.equal(published.parent_id, null);
      assert.equal(published.run_id, created.id);
      assert.deepEqual(await read(alice, published.id), Buffer.from('pinned'));
    });

    await t.test('disabling an executor during transfer discards the draft before publication', async () => {
      const current = await alice.save(target('svg'), Buffer.from('keep'));
      const bytes = Buffer.from('discard');
      let streamed = false;
      submit = async () => ({
        ...output(bytes),
        bytes: (async function* () {
          yield bytes;
          streamed = true;
          enabled = false;
        })(),
      });
      try {
        const job = await alice.submit({ ...task(csv), ...edit(current) });
        const done = await terminal(again, job.id);
        assert.ok(streamed);
        assert.equal(done.status, 'failed');
        assert.equal(done.error_code, 'tool_unavailable');
        assert.equal(done.result, null);
        assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [job.id])).rowCount, 0);
        assert.equal((await alice.get('/artifacts/' + current.artifact_id)).id, current.id);
        assert.deepEqual(await read(alice, current.id), Buffer.from('keep'));
      } finally {
        enabled = true;
      }
    });

    await t.test('failed artifact stream rolls back unpublished chunks', async () => {
      submit = async () => ({ ...output(Buffer.from('bad')), content: { byte_size: 3, sha256: sha('foo') } });
      const run = await alice.submit(task(csv));
      assert.equal((await terminal(alice, run.id)).error_code, 'invalid_output');
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [run.id])).rowCount, 0);
    });
    await t.test(
      'ngspice RC low-pass: manual capacitor edit and pinned curve recovery',
      { skip: process.env.FERAE_NGSPICE_TESTS !== '1' },
      async () => {
        const rows = await measureRC({ writer: alice, reader: again, project, binding: rc });
        for (const {run_id, netlist_version_id, curve_version_id, ...measurements} of rows) {
          const version = await meta(bob, curve_version_id);
          assert.equal(version.run_id, run_id);
          assert.deepEqual(version.input_version_ids,[netlist_version_id]);
          assert.deepEqual(await read(bob, netlist_version_id), circuit(measurements.c));
          console.log('RC', JSON.stringify(measurements));
        }
      },
    );
    await t.test(
      'Linux worker reconciles a lost submit acknowledgement by backend run ID',
      { skip: !process.env.FERAE_EXECUTION_WORKER },
      async () => {
        await app.close();
        const local = await linuxFixture(root, owner, project);
        executors.push(local);
        [alice, bob, again] = await start();
        const catalog = '/run-tools?project_id=' + project;
        const selected = (await alice.get(catalog)).items.find((e) => e.tool === 'local-copy');
        assert.ok(selected);
        assert.ok(!(await bob.get(catalog)).items.some((e) => e.tool === 'local-copy'));
        const input = { ...task(csv), kind: 'csv', ...selected };
        await assert.rejects(bob.submit(input), failure('tool_unavailable'));
        const run = await alice.submit(input);
        assert.equal((await poll(run.id, 'unknown')).status, 'unknown');
        const result = await terminal(again, run.id);
        assert.equal(result.tool_calls, 1);
        assert.deepEqual(await read(alice, result.result.version_id), await read(alice, csv.id));
      },
    );
    await t.test(
      'PostgreSQL dump and restore preserves sealed bytes, provenance and revoked access',
      { skip: process.env.FERAE_PG_RESTORE_TESTS !== '1' },
      async () => {
        await revoke();
        await app.close();
        app = undefined;
        const env = {
          ...process.env,
          PGHOST: url.hostname,
          PGPORT: url.port || '5432',
          PGUSER: decodeURIComponent(url.username),
          PGPASSWORD: decodeURIComponent(url.password),
          PGDATABASE: url.pathname.slice(1),
        };
        const file = join(root, 'snapshot.dump');
        await runFile('pg_dump', ['--format=custom', '--no-owner', '--schema', schema, '-f', file], { env, signal: t.signal });
        await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
        await runFile('pg_restore', ['--no-owner', '--single-transaction', '--dbname', env.PGDATABASE, file], { env, signal: t.signal });
        [alice, bob, again] = await start();
        for (const row of [csv, chart, note, latest]) {
          assert.deepEqual(await meta(again, row.id), row);
          assert.equal(sha(await read(alice, row.id)), row.sha256);
          await assert.rejects(bob.content(row.id), { status: 404 });
        }
        assert.equal((await again.get('/runs/' + latest.run_id)).result.version_id, latest.id);
      },
    );
    await t.test('project deletion waits for admission and preserves external cancellation receipts', async () => {
      const { id } = await alice.post('/projects', { title: 'lifecycle' });
      const path = '/projects/' + id;
      const remove = (api = alice) => api.request(path, { method: 'DELETE', signal: deadline() });
      const blocked = () => assert.rejects(remove(), failure('PROJECT_HAS_ACTIVE_RUNS'));
      await alice.post(path + '/members', { user_id: editor, role: 'editor' });
      await assert.rejects(remove(bob), failure('PROJECT_MANAGER_REQUIRED', 403));
      const child = await alice.post('/projects', { title: 'child', parent_id: id });
      await assert.rejects(remove(), failure('PROJECT_HAS_CHILDREN'));
      await (await alice.request('/projects/' + child.id, { method: 'DELETE' })).json();
      await db.query('INSERT INTO research_threads(id,user_id,project_id,title) VALUES($1,$2,$3,$4)',
        [randomUUID(), owner, id, 'thread']);
      await assert.rejects(remove(), failure('PROJECT_HAS_CONVERSATIONS'));
      await db.query('DELETE FROM research_threads WHERE project_id=$1', [id]);
      const source = await alice.save({ project_id: id, kind: 'csv' }, Buffer.from('a,b'));
      const input = { ...tool, tool: 'offline', project_id: id, kind: 'svg', input_version_ids: [source.id] };
      const job = randomUUID();
      // Queue an unserved tool inside an independent admission transaction.
      // A DELETE that checked for jobs before waiting would erase this run.
      let deleting, waiting = false;
      await admin.query('BEGIN');
      try {
        await admin.query('SET LOCAL search_path TO ' + schema + ', public');
        await admin.query('SELECT id FROM projects WHERE id=$1 FOR SHARE', [id]);
        await admin.query(
          `INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id,queue,payload)
           VALUES($1,$2,$3,'external_run',$4,'external',$5)`, [job, editor, workspace, id, input]);
        await admin.query('INSERT INTO executor_runs(job_id) VALUES($1)', [job]);
        deleting = remove().then(r => ({ status: r.status }), e => ({ status: e.status, code: e.code }));
        for (let i = 0; i < 150 && !waiting; i++) {
          waiting = Boolean((await admin.query(`SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount);
          if (!waiting) await delay(20);
        }
      } finally {
        await admin.query('COMMIT');
      }
      assert.deepEqual(await deleting, failure('PROJECT_HAS_ACTIVE_RUNS'));
      assert.ok(waiting, 'deletion waited for the admission lock');
      await db.query("UPDATE research_jobs SET status='running' WHERE id=$1", [job]);
      await db.query('UPDATE executor_runs SET dispatched_at=now() WHERE job_id=$1', [job]);
      await admin.query('BEGIN');
      try {
        // A publisher can already hold this lock when deletion starts.
        await admin.query('SELECT id FROM ' + schema + '.research_jobs WHERE id=$1 FOR UPDATE', [job]);
        await blocked();
      } finally {
        await admin.query('ROLLBACK');
      }
      await bob.post('/jobs/' + job + '/cancel');
      await blocked();
      assert.equal((await alice.get('/runs/' + job)).status, 'cancelled');
      await db.query('UPDATE executor_runs SET cancel_sent_at=now() WHERE job_id=$1', [job]);

      const failed = randomUUID();
      await db.query(
        `INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id,queue,status,error_code,cancel_requested)
         VALUES($1,$2,$3,'external_run',$4,'external','failed','access_changed',true)`, [failed, editor, workspace, id]);
      await db.query('INSERT INTO executor_runs(job_id,dispatched_at) VALUES($1,now())', [failed]);
      await blocked();
      await db.query('UPDATE executor_runs SET cancel_sent_at=now() WHERE job_id=$1', [failed]);
      // A pre-dispatch cancellation and a legacy failure without a cancellation
      // request will never receive an acknowledgement. Neither blocks deletion.
      await db.query(
        `WITH finished AS (
          INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id,queue,status,error_code,cancel_requested)
          VALUES($1,$3,$4,'external_run',$5,'external','cancelled',NULL,true),
                ($2,$3,$4,'external_run',$5,'external','failed','access_changed',false)
          RETURNING id,status)
         INSERT INTO executor_runs(job_id,dispatched_at) SELECT id,CASE WHEN status='failed' THEN now() END FROM finished`,
        [randomUUID(), randomUUID(), editor, workspace, id],
      );
      assert.deepEqual(await (await remove()).json(), { deleted: true });
      await assert.rejects(alice.get('/runs/' + job), failure('run_not_found', 404));
      await assert.rejects(alice.content(source.id), failure('version_not_found', 404));
    });
  },
);
