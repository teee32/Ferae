// Run from the Ferae checkout with verify-backend-local.sh --handoff.
// Use the documented browser client verbatim against a real, compiled plot_csv
// executor. Only the initial identities are fixtures. No test login route.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import ts from 'typescript';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { client, sha } from '../scripts/work-client.mjs';

requireDisposableDatabase();
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
for (const key of ['DATABASE_URL_FILE', 'DATA_DIR_FILE', 'UPLOAD_MAX_ACTIVE_PER_USER_FILE'])
  assert.ok(!process.env[key], 'A file override is incompatible with this disposable test');

const source = (await readFile('docs/backend-frontend.md', 'utf8')).split('```ts\n')[1].split('```')[0];
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = 'http://127.0.0.1:' + port;
await mkdir('work', { recursive: true });
const dir = await mkdtemp('work/observer-');
Object.assign(process.env, {
  DATA_DIR: dir,
  PUBLIC_ORIGIN: origin,
  WEBAUTHN_RP_ID: '127.0.0.1',
  UPLOAD_MAX_ACTIVE_PER_USER: '1',
  RUN_WORKER: 'false',
});

let db, browser, app;
async function frontend(token) {
  const context = await browser.newContext();
  await context.addCookies([{ url: origin, name: 'ferae_session', value: token, httpOnly: true }]);
  const page = await context.newPage();
  const response = await page.goto(origin + '/api/v1/auth/me');
  assert.ok(response.ok());
  await page.evaluate('(() => { const exports = {};\n' + outputText + '\nwindow.api = exports; })()');
  return {
    close: () => context.close(),
    plot: (project, csv, key) => page.evaluate(([id, version, action]) => window.api.plot(id, version, action), [project, csv, key]),
    run: (input) => page.evaluate((body) => window.api.submitRun(body, crypto.randomUUID()), input),
    observe: (id, cursor = '') => page.evaluate(([run, from]) => {
      window.stopWatching?.();
      window.snapshots = [];
      window.rejected = [];
      window.stopWatching = window.api.observe(run, from,
        (s) => window.snapshots.push(s), (code) => window.rejected.push(code));
    }, [id, cursor]),
    async at(stage) {
      await page.waitForFunction((s) => window.snapshots.some((v) => v.stage === s), stage);
      return page.evaluate((s) => window.snapshots.findLast((v) => v.stage === s), stage);
    },
    async denied() {
      await page.waitForFunction(() => window.rejected.includes('access_changed'));
    },
    cursors: () => page.evaluate(() => window.snapshots.map((row) => row.event_cursor)),
    completed: () => page.evaluate(() => window.snapshots.some((v) => v.result !== null)),
  };
}

const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
const schema = 'observer_' + randomUUID().replaceAll('-', '');
let isolated = false;
try {
  await admin.connect();
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  isolated = true;
  const target = new URL(process.env.DATABASE_URL);
  target.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = target.href;
  const database = await import('../dist-server/db.js');
  db = database.db;
  const { hashToken } = await import('../dist-server/auth.js');
  const { createApp } = await import('../dist-server/app.js');
  const { projectExecutors } = await import('../dist-server/handoff/domains.js');
  await database.migrate();
  assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 0);
  const [workspace, owner, peer, removed] = Array.from({ length: 4 }, () => randomUUID());
  const tokens = Array.from({ length: 4 }, () => randomUUID());
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Test')", [workspace]);
  for (const id of [owner, peer, removed])
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Test','member')", [id, workspace]);
  for (const [index, user] of [owner, peer, removed, owner].entries())
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), user, hashToken(tokens[index])]);
  app = await createApp({ logger: false, executors: projectExecutors() });
  let connection, lastEvent;
  app.addHook('preHandler', async (request, reply) => {
    if (request.user?.id !== peer || request.routeOptions.url !== '/api/v1/runs/:id/events') return;
    connection = reply.raw;
    lastEvent = request.headers['last-event-id'];
  });
  await app.listen({ host: '127.0.0.1', port });
  const writer = client(origin, tokens[0]);
  const reader = client(origin, tokens[1]);
  const denied = client(origin, tokens[2]);
  const resumed = client(origin, tokens[3]);
  const { id: project } = await writer.post('/projects', { title: 'Events', visibility: 'private' });
  for (const user of [peer, removed])
    await writer.post('/projects/' + project + '/members', { user_id: user, role: 'viewer' });
  const input = { project_id: project, kind: 'csv' };
  const csv = await writer.save(input, Buffer.from('item,value\nA,10\nB,20\n'));
  const draft = await writer.post('/artifact-uploads',
    { project_id: project, kind: 'mesh', byte_size: 1, sha256: sha('x') }, randomUUID());

  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const a = await frontend(tokens[0]), b = await frontend(tokens[1]), c = await frontend(tokens[2]);
  const key = randomUUID();
  const run = await a.plot(project, csv.id, key);
  assert.equal((await a.plot(project, csv.id, key)).id, run.id);
  await Promise.all([a.observe(run.id), b.observe(run.id), c.observe(run.id)]);
  const [seen] = await Promise.all([a.at('waiting_capacity'), b.at('waiting_capacity'), c.at('waiting_capacity')]);
  assert.equal(seen.submit_reservations, 0, 'a full draft slot should hold the task before execution');
  await a.close();

  // Force one transport failure. Chromium must reconnect with the native
  // Last-Event-ID, independently of the explicit cursor used by the new login.
  assert.ok(connection);
  connection.destroy();
  for (let i = 0; !lastEvent && i < 150; i++) await delay(100);
  assert.match(lastEvent ?? '', /^[1-9][0-9]*$/);
  assert.ok((await b.cursors()).includes(lastEvent), 'Chromium must resume from a delivered cursor');
  await resumed.request('/projects/' + project + '/members/' + removed, { method: 'DELETE' });
  await c.denied();
  await assert.rejects(denied.get('/runs/' + run.id), { status: 404 });
  await assert.rejects(denied.request('/runs/' + run.id + '/events?cursor=' + seen.event_cursor), { status: 404 });
  await resumed.request('/artifact-uploads/' + draft.id, { method: 'DELETE' });
  const completed = await b.at('succeeded');
  assert.equal(await c.completed(), false);
  await assert.rejects(denied.content(completed.result.version_id), { status: 404 });
  const d = await frontend(tokens[3]);
  await d.observe(run.id, seen.event_cursor);
  const recovered = await d.at('succeeded');
  assert.equal(recovered.id, run.id);
  assert.deepEqual(recovered.result, completed.result);
  assert.equal(recovered.event_cursor, completed.event_cursor);
  assert.equal(recovered.submit_reservations, 1);
  const old = await reader.get('/artifact-versions/' + completed.result.version_id);
  const csv2 = await resumed.save({ ...input, artifact_id: csv.artifact_id, expected_version_id: csv.id },
    Buffer.from('item,value\nA,30\nB,8\n'));
  const next = await d.run({ ...recovered.input, artifact_id: old.artifact_id, expected_version_id: old.id, input_version_ids: [csv2.id] });
  await d.observe(next.id);
  const now = await d.at('succeeded');
  assert.equal(now.submit_reservations, 1);
  const chart = await reader.get('/artifact-versions/' + now.result.version_id);
  assert.equal(chart.parent_id, old.id);
  assert.notEqual(chart.sha256, old.sha256);
  for (const [version, source, job] of [[old, csv, run], [chart, csv2, next]]) {
    assert.deepEqual(version.input_version_ids, [source.id]);
    assert.equal(version.run_id, job.id);
    assert.equal(sha(Buffer.from(await (await reader.content(version.id)).arrayBuffer())), version.sha256);
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1 AND sealed_at IS NOT NULL', [job.id])).rowCount, 1);
  }
  console.log(JSON.stringify({
    native_reconnect: true, restored_run: true, revoked_observers: 1, charts: 2,
    first_reservations: recovered.submit_reservations, second_reservations: now.submit_reservations,
  }));

  if (process.env.FERAE_TEST_HANDOFF_CLI === '1') {
    const { id } = await resumed.post('/projects', { title: 'CLI', visibility: 'private' });
    await resumed.post('/projects/' + id + '/members', { user_id: peer, role: 'editor' });
    const runDemo = async (token, action) => {
      // No earlier data directory, cookies, thread ID or chat history are passed.
      const tmp = await mkdtemp(resolve(dir, 'demo-'));
      const { stdout } = await promisify(execFile)('bash', ['scripts/chart-demo.sh', action], {
        env: { PATH: process.env.PATH, TMPDIR: tmp, FERAE_ORIGIN: origin, PROJECT: id, FERAE_SESSION: token },
        timeout: 90000,
      });
      return JSON.parse(stdout.trim().split('\n').at(-2));
    };
    const stored = await runDemo(tokens[0], '--handoff');
    assert.equal(stored.handoff_version, 2);
    await assert.rejects(runDemo(tokens[0], '--handoff'), /use_empty_demo_project/);
    assert.equal((await resumed.get('/projects/' + id + '/artifacts')).items.length, 4);
    await db.query('DELETE FROM sessions WHERE user_id=$1 AND token_hash=$2', [owner, hashToken(tokens[0])]);
    await assert.rejects(writer.get('/projects/' + id + '/handoff'), { status: 401 });
    const fresh = randomUUID();
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), peer, hashToken(fresh)]);
    const successor = client(origin, fresh);
    process.env.FERAE_DISABLED_DOMAIN_PACKAGES = 'csv-charts';
    try {
      const next = await runDemo(fresh, '--resume');
      assert.equal(next.chart_version, stored.selected_chart);
      assert.equal(next.decisions, '采用手工修正后的第二次读数');
      assert.equal(next.todos, '校验量纲');
      assert.deepEqual(next.suggestions, ['待确认是否增加误差范围']);
      assert.equal(next.verified_files, 5);
      assert.equal((await db.query('SELECT 1 FROM research_messages WHERE thread_id=$1', [next.thread_id])).rowCount, 0);
      assert.equal((await successor.version(next.manual_version)).run_id, null);
      assert.equal((await successor.version(next.chart_version)).run_id, next.run_id);
      await assert.rejects(successor.submit({
        project_id: id, tool: 'plot_csv', version: '1', environment: 'local', kind: 'svg',
        input_version_ids: [next.manual_version],
      }), { code: 'tool_unavailable' });
      await resumed.request('/projects/' + id + '/members/' + peer, { method: 'DELETE' });
      await assert.rejects(successor.get('/threads/' + next.thread_id + '/handoff'), { status: 404 });
      await assert.rejects(successor.get('/projects/' + id + '/handoff'), { status: 404 });
      for (const version of [next.manual_version, next.old_link, next.chart_version, stored.original_note]) {
        await assert.rejects(successor.content(version), { status: 404 });
      }
      console.log(JSON.stringify({
        cli_handoff: true, selected_version: 2, prior_messages: 0,
        verified_after_disable: 5, retry: 'tool_unavailable', revoked_links: 6,
      }));
    } finally {
      delete process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
    }
  }
} finally {
  await browser?.close();
  await app?.close();
  await db?.end();
  try {
    if (isolated) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  } finally {
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
}
