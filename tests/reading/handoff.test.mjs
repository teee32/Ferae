import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createNote } from '../../scripts/handoff-client.mjs';
import { client } from '../../scripts/work-client.mjs';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

const pin = v => ({ artifact_id: v.artifact_id, version_id: v.id });
const fail = (code, status = 409) => ({ code, status });

test('real domain tools, immutable references and handoff across sessions and revocation', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90000,
}, async t => {
  requireDisposableDatabase();
  const root = await mkdtemp(resolve(tmpdir(), 'ferae-handoff-'));
  const dbUrl = new URL(process.env.DATABASE_URL);
  const admin = new pg.Client({ connectionString: dbUrl.href });
  await admin.connect();
  const schema = 'handoff_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  dbUrl.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = dbUrl.href;
  process.env.DATA_DIR = root;
  const { db, migrate } = await import('../../server/db.ts');
  const { createApp } = await import('../../server/app.ts');
  const { projectExecutors } = await import('../../server/handoff/domains.ts');
  const { config } = await import('../../server/config.ts');
  const { hashToken } = await import('../../server/auth.ts');
  const original = process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
  delete process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
  let app;
  t.after(async () => {
    if (original !== undefined) process.env.FERAE_DISABLED_DOMAIN_PACKAGES = original;
    else delete process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
    await app?.close();
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });
  await migrate();
  const workspace = randomUUID(), owner = randomUUID(), editor = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'demo')", [workspace]);
  for (const id of [owner, editor])
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'tester','member')", [id, workspace]);
  app = await createApp({ logger: false, executors: projectExecutors() });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const login = async user => {
    const token = randomUUID();
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), user, hashToken(token)]);
    return client(origin, token, config.publicOrigin);
  };
  const alice = await login(owner), bob = await login(editor);
  const { id: project_id } = await alice.post('/projects', { title: 'demo', visibility: 'private' });
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project_id, editor]);
  const path = '/projects/' + project_id + '/handoff';
  const contract = (await alice.get('/openapi.json')).paths['/api/v1/projects/{projectId}/handoff'];
  const selector = contract.get.parameters.find(p => p.in === 'query' && p.name === 'version').schema;
  assert.equal(selector.minimum, 1);
  assert.equal(selector.maximum, 2147483647);
  const edit = contract.put.requestBody.content['application/json'].schema.properties.version;
  assert.equal(edit.minimum, 0);
  assert.equal(edit.maximum, selector.maximum);
  const save = async (api, data) => (await api.request(path, { method: 'PUT', data })).json();
  const text = async (api, v) => (await api.content(v.id)).text();
  const meta = (api, id) => api.get('/artifact-versions/' + id);
  const target = (kind, base) => ({ project_id, kind,
    ...(base && { artifact_id: base.artifact_id, expected_version_id: base.id }) });
  const input = (tool, kind, ids, base) => ({ ...target(kind, base), tool, input_version_ids: ids, version: '1', environment: 'local' });
  async function run(api, payload) {
    const key = randomUUID();
    const job = await api.submit(payload, key);
    assert.equal((await api.submit(payload, key)).id, job.id);
    const end = (await Array.fromAsync(api.watch(job.id, '', AbortSignal.timeout(15000)))).at(-1);
    assert.equal(end.status, 'succeeded', end.error_code);
    const row = await meta(api, end.result.version_id);
    assert.equal(row.run_id, job.id);
    assert.deepEqual(row.input_version_ids, payload.input_version_ids);
    return row;
  }
  const csv = await alice.save(target('csv'), Buffer.from('item,count\nA,12\nB,14'));
  const chart = await run(alice, input('plot_csv', 'svg', [csv.id]));
  assert.match(await text(bob, chart), /B · 14/);
  // The Markdown CLI is a separate client. It receives a version, not a path
  // or the bytes of Alice's CSV, and discovers her pinned input from the API.
  const noteKey = randomUUID();
  const note = await createNote(bob, project_id, chart.id, '# 最初结果', noteKey);
  assert.deepEqual(note.input_version_ids.slice(1), [csv.id, chart.id]);
  assert.equal((await createNote(bob, project_id, chart.id, '# 最初结果', noteKey)).id, note.id);
  assert.ok(note.run_id);
  await assert.rejects(createNote(bob, randomUUID(), chart.id, 'unrelated'), fail('PROJECT_NOT_FOUND', 404));
  const previous = await text(bob, note);
  for (const v of [csv, chart]) {
    assert.ok(previous.includes(v.id));
    assert.ok(previous.includes(v.artifact_id));
  }
  const first = { version: 0, decisions: '暂用初版', selected: [pin(chart)], todos: '', suggestions: [] };
  assert.equal((await bob.get(path)).version, 0);
  const writes = await Promise.allSettled([save(bob, first), save(alice, first)]);
  assert.equal(writes.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(writes.find(r => r.status === 'rejected').reason.code, 'version_conflict');
  const second = await alice.save(target('csv', csv), Buffer.from('item,count\nA,12\nB,54'));
  const plot = input('plot_csv', 'svg', [second.id], chart);
  const newer = await run(alice, plot);
  assert.equal(newer.parent_id, chart.id);
  assert.equal(newer.artifact_id, chart.artifact_id);
  assert.equal(second.parent_id, csv.id);
  assert.match(await text(bob, newer), /B · 54/);
  assert.equal(await text(bob, note), previous);
  assert.equal(previous.includes(newer.id), false);
  assert.deepEqual((await bob.get(path)).selected, [pin(chart)]);
  const change = { version: 1, decisions: '采用手工修正的第二次读数', selected: [pin(newer)],
    todos: '校验量纲', suggestions: ['置信区间待确认'] };
  const otherProject = await alice.post('/projects', { title: 'private', visibility: 'private' });
  await assert.rejects(createNote(alice, otherProject.id, chart.id, 'unrelated'), /wrong_project/);
  const foreign = await alice.save({ project_id: otherProject.id, kind: 'csv' }, Buffer.from('private'));
  for (const selected of [[pin(foreign)], [pin(chart), pin(newer)], [{ ...pin(chart), artifact_id: csv.artifact_id }]]) {
    await assert.rejects(save(alice, { ...change, selected }), fail('invalid_version', 400));
  }
  const handoff = await save(bob, change);
  assert.equal(handoff.version, 2);
  await assert.rejects(save(alice, change), fail('version_conflict'));
  assert.deepEqual((await bob.get(path + '?version=1')).selected, [pin(chart)]);
  assert.deepEqual(await bob.get(path + '?version=2'), handoff);
  await assert.rejects(bob.get(path + '?version=0'), fail('invalid_handoff', 400));
  await assert.rejects(bob.get(path + '?version=3'), fail('handoff_not_found', 404));
  await assert.rejects(bob.get(path + '?version=2147483647'), fail('handoff_not_found', 404));
  await assert.rejects(bob.get(path + '?version=2147483648'), fail('invalid_handoff', 400));
  await assert.rejects(save(alice, { ...change, version: 2147483648 }), fail('invalid_handoff', 400));
  await db.query('DELETE FROM sessions WHERE user_id=$1', [editor]);
  await assert.rejects(bob.get(path), { status: 401 });
  const fresh = await login(editor);
  const thread = await fresh.post('/threads', { project_id, title: '继续项目' });
  const resume = '/threads/' + thread.id + '/handoff';
  await assert.rejects(alice.get(resume), fail('thread_not_found', 404));
  assert.deepEqual(await fresh.get(resume), handoff);
  assert.equal((await db.query('SELECT * FROM research_messages WHERE thread_id=$1', [thread.id])).rowCount, 0);
  const chosen = await meta(fresh, handoff.selected[0].version_id);
  assert.deepEqual(chosen.input_version_ids, [second.id]);
  assert.match(await text(fresh, second), /B,54/);
  process.env.FERAE_DISABLED_DOMAIN_PACKAGES = 'csv-charts';
  const tools = (await fresh.get('/run-tools')).items;
  const catalog = await fresh.get('/projects/' + project_id + '/workflows');
  assert.equal(catalog.tools.find(t => t.tool === 'chart.plot').available, false);
  assert.equal(catalog.tools.find(t => t.tool === 'csv.read').available, true);
  assert.deepEqual(tools.map(t => t.tool), ['markdown_note']);
  await assert.rejects(fresh.submit(input('plot_csv', 'svg', [second.id])), fail('tool_unavailable'));
  assert.equal(await text(fresh, note), previous);
  assert.match(await text(fresh, chart), /B · 14/);
  assert.match(await text(fresh, csv), /B,14/);
  assert.match(await text(fresh, newer), /B · 54/);
  await db.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project_id, editor]);
  await assert.rejects(save(fresh, { ...change, version: 2 }), fail('PROJECT_READ_ONLY', 403));
  assert.deepEqual(await fresh.get(resume), handoff);
  await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project_id, editor]);
  for (const url of [path, path + '?version=1', resume]) await assert.rejects(fresh.get(url), fail('PROJECT_NOT_FOUND', 404));
  await assert.rejects(fresh.get('/runs/' + newer.run_id), fail('run_not_found', 404));
  for (const v of [csv, chart, second, newer, note]) {
    await assert.rejects(meta(fresh, v.id), fail('PROJECT_NOT_FOUND', 404));
    await assert.rejects(fresh.content(v.id), fail('PROJECT_NOT_FOUND', 404));
  }
  assert.equal(await text(alice, note), previous);
});
