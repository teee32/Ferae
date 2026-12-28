import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { client } from '../../scripts/work-client.mjs';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('Reading sessions, Workbench tokens and the four version stores have separate scopes', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL;
  const url = new URL(original);
  const admin = new pg.Client({ connectionString: original });
  const schema = 'scopes_' + randomUUID().replaceAll('-', '');
  const data = await mkdtemp(join(tmpdir(), 'scope-test-'));
  const previousData = process.env.DATA_DIR;
  await admin.connect();
  let bench, reading, closeDb;
  t.after(async () => {
    await bench?.close();
    await reading?.close();
    await closeDb?.();
    process.env.DATABASE_URL = original;
    if (previousData === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousData;
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    await rm(data, { recursive: true, force: true });
  });
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  process.env.DATA_DIR = data;
  const store = await import('../../server/db.ts');
  const { db, migrate } = store;
  closeDb = store.closeDb;
  const { hashToken } = await import('../../server/auth.ts');
  const { config } = await import('../../server/config.ts');
  const { createApp } = await import('../../server/app.ts');
  const { createWorkbench } = await import('../../server/workbench/http.ts');
  const { LocalEnvironment } = await import('../../server/workbench/environment.ts');
  const session = randomUUID(), bearer = randomUUID(), owner = randomUUID(), workspace = randomUUID();
  reading = await createApp({ logger: false });
  // Matching actor names must not confer cross-host access.
  bench = createWorkbench({ database: ':memory:', tokens: { [owner]: bearer },
    environments: ['local'], host: new LocalEnvironment(), extensions: [] });
  await migrate();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Scopes')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Editor','owner')", [owner,workspace]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), owner, hashToken(session)]);
  const origin = await reading.listen({ host: '127.0.0.1', port: 0 });
  const api = client(origin, session, config.publicOrigin);
  const { id: project_id } = await api.post('/projects', { title: 'Scope tests', visibility: 'private' });
  const project = '/projects/' + project_id;
  const thread = await api.post('/threads', { project_id, title: 'Continue' });
  const content = '# Pinned';
  const shared = await api.save({ project_id, kind: 'markdown' }, Buffer.from(content));
  const source = { project_id, filename: 'note.md', content_base64: Buffer.from(content).toString('base64'), channel: 'manual' };
  const native = await api.post('/native-sources', source);
  const form = new FormData();
  form.append('project_id', project_id);
  form.append('file', new Blob(['x,y\nA,1\n'], { type: 'text/csv' }), 'data.csv');
  const document = await (await api.request('/documents', { method: 'POST', raw: form })).json();
  const workAuth = { authorization: 'Bearer ' + bearer };
  const post = async (path, payload) => {
    const res = await bench.inject({ url: '/api/v1' + path, method: 'POST', headers: workAuth, payload });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const space = '/workspaces/' + (await post('/workspaces', { title: 'Scope tests' })).id;
  const local = await post(space + '/versions', { name: 'note.md', media: 'text/markdown', base: null, content });
  const workVersion = (id, headers = workAuth) => bench.inject({ url: '/api/v1' + space + '/versions/' + id + '/content', headers });
  assert.equal((await workVersion(local.id)).body, content);
  assert.equal(await (await api.content(shared.id)).text(), content);
  assert.equal(await (await api.request('/native-sources/' + native.artifact_id + '/versions/1')).text(), content);

  for (const path of [
    '/artifacts/' + shared.artifact_id + '/edit-context', '/native-sources/' + native.artifact_id + '/edit-context',
    '/documents/' + document.id + '/edit-context', project + '/execution', project + '/workflows',
    project + '/handoff', '/threads/' + thread.id + '/handoff', '/runs/' + document.job_id,
    '/artifact-versions/' + shared.id, '/artifact-versions/' + shared.id + '/content',
    '/native-sources/' + native.artifact_id + '/versions/1',
  ]) {
    const res = await reading.inject({ url: '/api/v1' + path, headers: workAuth });
    assert.equal(res.statusCode, 401, path);
    assert.equal(res.json().error.code, 'AUTH_REQUIRED', path);
  }
  await assert.rejects(client(origin, bearer).content(shared.id), { status: 401, code: 'AUTH_REQUIRED' });
  for (const headers of [{ cookie: 'ferae_session=' + session }, { authorization: 'Bearer ' + session }]) {
    const res = await workVersion(local.id, headers);
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error, 'unauthorized');
  }

  const pins = {
    shared: { artifact_id: shared.artifact_id, version_id: shared.id },
    native: { artifact_id: native.artifact_id, version_id: native.version_id },
    local: { artifact_id: local.artifactId, version_id: local.id },
    library: { artifact_id: document.id, version_id: document.revision_id },
  };
  const select = selected => api.request(project + '/handoff', {
    method: 'PUT', data: { version: 0, selected: [selected], decisions: '', suggestions: [], todos: '' },
  });
  const workflow = revision_id => api.post(project + '/workflows/runs', {
    file: { document_id: document.id, revision_id }, x: 'x', y: 'y', style: 'line', limit: 10,
  }, randomUUID());
  for (const [scope, pin] of Object.entries(pins)) {
    if (scope !== 'shared') {
      await assert.rejects(api.content(pin.version_id), { status: 404, code: 'version_not_found' });
      await assert.rejects(select(pin), { status: 400, code: 'invalid_version' });
    }
    if (scope !== 'native')
      await assert.rejects(api.post('/native-sources', { ...source, inputs: [pin] }), { status: 404, code: 'SOURCE_NOT_FOUND' });
    if (scope !== 'local') assert.equal((await workVersion(pin.version_id)).statusCode, 404);
    if (scope !== 'library') await assert.rejects(workflow(pin.version_id), { status: 404, code: 'revision_not_found' });
  }
  assert.equal((await api.get(project + '/handoff')).version, 0);
  assert.equal((await api.get('/native-sources?project_id=' + project_id)).items.length, 1);
  assert.deepEqual((await (await select(pins.shared)).json()).selected, [pins.shared]);
  const derived = await api.post('/native-sources', { ...source, filename: 'derived.md', inputs: [pins.native] });
  assert.notEqual(derived.artifact_id, native.artifact_id);
  assert.equal((await workflow(document.revision_id)).kind, 'workflow');
  await db.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1', [owner]);
  await assert.rejects(api.content(shared.id), { status: 401, code: 'AUTH_REQUIRED' });
  assert.equal((await workVersion(local.id)).body, content);
});
