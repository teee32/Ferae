// Opt-in. Run from the clean, built new checkout with FERAE_V1_CHECKOUT
// pointing at the trusted, clean, built old checkout. Both start index.js
// with their own compiled module graphs and dependencies, on ephemeral ports.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { assertCompatible } from '../../scripts/api-compatibility.mjs';
import { names } from './migration-history.mjs';
import { disposableUrl, inspect, isolate, start } from './platform-release-fixture.mjs';
import { until } from './platform-client.js';

const baseline = 'f2b715de54ef38e04163fe37f5ead8b7c1896f77';

async function publishedContracts(old, current, file) {
  const loadSpec = async root => JSON.parse(await readFile(join(root, file), 'utf8'));
  const [before, after] = await Promise.all([loadSpec(old), loadSpec(current)]);
  assertCompatible(before, after);
  if (file === 'workbench/openapi.json') {
    const validate = after.paths['/api/v1/agent-graphs/validate'].post;
    assert.equal(validate.requestBody.content['application/json'].schema.$ref, '#/components/schemas/Graph');
    assert.equal(validate.responses[200].content['application/json'].schema.$ref, '#/components/schemas/GraphAnalysis');
    for (const name of ['Graph', 'GraphAnalysis']) assert(after.components.schemas[name].properties);
  }
  const retained = Object.values(before.paths).reduce((n, path) => n + Object.keys(path).length, 0);
  const total = Object.values(after.paths).reduce((n, path) => n + Object.keys(path).length, 0);
  return { file, retained, total };
}

function upload(bytes, filename, mime, project) {
  const form = new FormData();
  if (project) form.set('project_id', project);
  form.set('file', new Blob([bytes], { type: mime }), filename);
  return form;
}

// The old service encrypts the persistent test marker. The new service
// must decrypt it with the original context after both upgrade and restart.
// This loopback fixture only lists a model. It never simulates inference.
async function legacyProvider(cleanup) {
  const temporary = randomUUID(), full = randomUUID();
  const received = [];
  const catalog = createServer((request, response) => {
    const mode = request.headers.authorization === 'Bearer ' + temporary ? 'temporary'
      : request.headers.authorization === 'Bearer ' + full ? 'full' : null;
    if (!mode || request.method !== 'GET' || request.url !== '/v1/models') {
      response.writeHead(403).end();
      return;
    }
    received.push(mode);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ object: 'list', data: [{ object: 'model', id: 'local-fixture' }] }));
  });
  catalog.listen(0, '127.0.0.1');
  await once(catalog, 'listening');
  cleanup.defer(() => new Promise(resolve => catalog.close(resolve)));
  const origin = 'http://127.0.0.1:' + catalog.address().port;
  const ciphertext = () => ({ version: 1, iv: randomBytes(12).toString('base64'), ciphertext: randomBytes(48).toString('base64') });
  const expected = { items: ['local-fixture'] };
  const enroll = async api => {
    const vault = await api('vaults', 'POST', { name: 'Private', scope: 'personal',
      envelopes: [{ id: randomUUID(), kind: 'recovery', ...ciphertext() }] }, 201);
    const profile = await api('providers', 'POST', { vault_id: vault.id, name: 'Catalog', scope: 'personal',
      model: 'local-fixture', protocol: 'openai', purpose: 'chat', base_url: origin + '/v1', secret: ciphertext() }, 201);
    const path = 'providers/' + profile.id;
    await api(path + '/models', 'GET', undefined, 409);
    assert.deepEqual(received, []);
    const temp = await api(path + '/grants', 'POST', { mode: 'temporary', api_key: temporary }, 201);
    assert.deepEqual(await api(path + '/models'), expected);
    assert.deepEqual(received, ['temporary']);
    const grant = await api(path + '/grants', 'POST', { mode: 'full', api_key: full }, 201);
    assert.equal(grant.expires_at, null);
    return async (read, outsider, revoke = false) => {
      assert.deepEqual(await read(path), profile);
      await outsider(path, 'GET', undefined, 404);
      const { items } = await read('grants');
      assert.equal(items.find(g => g.id === temp.id).active, false);
      assert.equal(items.find(g => g.id === grant.id).active, true);
      assert.ok(items.every(g => !('encrypted_key' in g) && !('api_key' in g)));
      assert.deepEqual(await read(path + '/models'), expected);
      assert.equal(received.at(-1), 'full');
      if (revoke) {
        await read('grants/' + grant.id, 'DELETE');
        await read(path + '/models', 'GET', undefined, 409);
        assert.deepEqual(received, ['temporary', 'full', 'full']);
      }
    };
  };
  return { origin, enroll };
}

test('upgrade a running Reading project, session, immutable versions and V1 plugin with the actual releases', async t => {
  disposableUrl();
  const archive = process.env.FERAE_V1_CHECKOUT || process.env.VIBE_V1_CHECKOUT;
  assert.ok(archive);
  const old = resolve(archive), current = process.cwd();
  const v1 = await inspect(old, process.env.FERAE_EXPECT_V1_SHA || process.env.VIBE_EXPECT_V1_SHA || baseline);
  const v2 = await inspect(current);
  assert.notEqual(v1.git_sha, v2.git_sha);
  t.diagnostic(JSON.stringify({ v1, v2 }));
  for (const file of ['docs/openapi.json', 'workbench/openapi.json']) {
    t.diagnostic(JSON.stringify(await publishedContracts(old, current, file)));
  }
  const { legacyPackage } = await import('./platform-legacy-package.js');
  const { worker, zip } = await legacyPackage();
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { database, data, db } = await isolate(cleanup);
  const provider = await legacyProvider(cleanup);
  const env = {
    MODEL_ALLOWED_ORIGINS: provider.origin, PATH: process.env.PATH, NODE_ENV: 'production', PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: database.href, DATA_DIR: data, TMPDIR: data, MASTER_KEY: randomBytes(32).toString('base64'),
    PLUGINS_ENABLED: 'true', HOST: '127.0.0.1', PORT: '0', RUN_WORKER: 'true',
  };
  const migrations = async () => (await db.query('SELECT * FROM schema_migrations ORDER BY name')).rows;
  const workspace = randomUUID();
  async function account(role) {
    const token = randomUUID(), id = randomUUID();
    await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [id, workspace, role, role]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), id, createHash('sha256').update(token).digest('hex')]);
    return { origin: env.PUBLIC_ORIGIN, cookie: 'vibe_session=' + token };
  }

  const previous = await start(old, env, cleanup);
  const initial = await migrations();
  assert.equal(initial.at(-1).name, v1.schema_version);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Upgrade')", [workspace]);
  const owner = await account('owner'), outsider = await account('member');
  const create = previous.as(owner);
  const checkProvider = await provider.enroll(create);
  const { id } = await create('projects', 'POST', { title: 'Upgrade', visibility: 'private' }, 201);
  const project = 'projects/' + id;
  await previous.as(outsider)(project, 'GET', undefined, 404);
  const note = await create(project + '/notes', 'POST', { title: 'Review', body: 'Review the recorded chart.' }, 201);
  const doc = await create('documents', 'POST', upload('# Observations\n\nBarometric pressure rose.\n', 'log.md', 'text/markdown', id), 201);
  const job = await until(() => create('jobs/' + doc.job_id), j => ['succeeded', 'failed'].includes(j.status), 60_000);
  assert.equal(job.status, 'succeeded');
  const prefix = 'documents/' + doc.id;
  const blocks = (await create(prefix + '/blocks')).items;
  // Seed an old-format history row against a real parsed V1 source. No
  // inference is made here and uncited inputs cannot be reconstructed.
  const conversation = randomUUID();
  const cited = [{ id: '1', source_block_id: blocks[0].id, document_id: doc.id, revision_id: doc.revision_id,
    title: 'Observations', text: blocks[0].text, quote: blocks[0].text, locator: blocks[0].locator }];
  await db.query(`INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,provider_revision_id)
    VALUES($1,$2,$3,$4,$5,$6,$7)`, [conversation, (await create('auth/me')).user.id, id,
    'V1 history fixture', 'V1 citation [1]', JSON.stringify(cited), randomUUID()]);
  const historyPath = 'conversations?project_id=' + id;
  const history = await create(historyPath);
  assert.equal(history.items[0].id, conversation);
  assert.deepEqual(history.items[0].citations, cited);
  // Keep access to this source through the original project while removing
  // a second one after migration. The answer may only live in its own scope.
  const retiring = await create('projects', 'POST', { title: 'Retiring', visibility: 'private' }, 201);
  await create('projects/' + retiring.id + '/documents/' + doc.id, 'PUT');
  const retired = randomUUID();
  await db.query(`INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,provider_revision_id)
    SELECT $1,user_id,$2,question,answer,citations,provider_revision_id FROM research_conversations WHERE id=$3`,
  [retired, retiring.id, conversation]);
  assert.ok((await create('conversations')).items.some(item => item.id === retired));
  const locator = { type: 'markdown', block_id: blocks[0].id };
  const location = { locator, revision_id: doc.revision_id };
  const progress = await create(prefix + '/position', 'PUT', { ...location, progress: 0.3, version: 0 });
  const annotation = await create(prefix + '/annotations', 'POST', { ...location, note: 'Private', quote: 'Observations' }, 201);
  const highlighted = (await create(prefix + '/annotations')).items;
  assert.deepEqual(highlighted, [{ ...annotation, stale: false }]);
  const position = await create(prefix + '/position');
  assert.equal(position.version, progress.version);
  assert.equal(position.progress, 0.3);
  const sdk = previous.sdk(id, owner);
  const csv = await sdk.save({ kind: 'csv' }, 'item,value\nA,15\nB,25');
  const binding = (await sdk.catalog()).items.find(tool => tool.tool === 'plot_csv');
  assert.ok(binding);
  const run = await sdk.run(binding, { kind: 'svg', input_version_ids: [csv.id] });
  const states = await Array.fromAsync(sdk.subscribe(run.id, '', AbortSignal.timeout(30_000)));
  assert.equal(states.at(-1).status, 'succeeded');
  const chart = await sdk.version(states.at(-1).result.version_id);
  const previousRun = await sdk.task(run.id);
  const original = '\uFEFF# Log\r\n', edited = original + 'Record ' + chart.id + '\r\n';
  const base = await sdk.save({ kind: 'markdown', input_version_ids: [chart.id] }, original);
  const head = await sdk.commit(base, edited);
  const versions = [csv, chart, base, head];
  const bytes = await Promise.all(versions.map(async v => Buffer.from(await sdk.download(v.id))));
  assert.deepEqual(bytes[3], Buffer.from(edited));
  const handoff = await sdk.saveHandoff({ ...await sdk.handoff(), decisions: 'Preserve',
    selected: [{ artifact_id: chart.artifact_id, version_id: chart.id }] });
  const thread = await sdk.newThread('Review');
  if (v1.git_sha === baseline) {
    const rejected = await create('plugin-packages', 'POST', upload(worker, 'worker.zip', 'application/zip'), 422);
    assert.equal(rejected.error.code, 'plugin_package_invalid');
    assert.equal((await db.query('SELECT id FROM plugin_packages')).rowCount, 0);
  }
  const bundle = () => upload(zip, 'plugin.zip', 'application/zip');
  const pkg = await create('plugin-packages', 'POST', bundle(), 201);
  assert.equal(pkg.model.execution, undefined);
  const plugin = await create('plugins', 'POST', { package_id: pkg.id }, 201);
  const route = 'plugins/' + plugin.id;
  const grant = await create(route + '/grant', 'PUT', { version: plugin.version, skills: [], domain: true });
  const active = await create(route + '/enable', 'POST', { version: grant.version, catalog_digest: grant.catalog_digest });
  assert.equal(active.state, 'enabled');
  const installation = async () => (await db.query('SELECT * FROM plugin_installations WHERE id=$1', [plugin.id])).rows[0];
  const before = await installation();
  await previous.stop();

  const next = await start(current, env, cleanup);
  const upgraded = await migrations();
  const previousNames = new Set(initial.map(row => row.name));
  assert.deepEqual(upgraded.filter(row => previousNames.has(row.name)), initial);
  assert.deepEqual(upgraded.map(row => row.name), names);
  assert.equal(upgraded.at(-1).name, v2.schema_version);
  const check = next.as(owner);
  await checkProvider(check, next.as(outsider));
  assert.equal((await check('auth/me')).user.role, 'owner');
  assert.equal((await check(project)).id, id);
  await next.as(outsider)(project, 'GET', undefined, 404);
  await next.as(outsider)(prefix + '/blocks', 'GET', undefined, 404);
  assert.deepEqual((await check(prefix + '/blocks')).items, blocks);
  assert.deepEqual((await check(prefix + '/annotations')).items, highlighted);
  assert.deepEqual(await check(historyPath), history);
  assert.deepEqual((await db.query('SELECT context_document_ids,context_project_id FROM research_conversations WHERE id=$1',
    [conversation])).rows, [{ context_document_ids: null, context_project_id: null }]);
  assert.equal((await next.as(outsider)('conversations')).items.length, 0);
  assert.ok((await check('conversations')).items.some(item => item.id === retired));
  await check('projects/' + retiring.id, 'DELETE');
  assert.deepEqual((await check('conversations')).items, history.items);
  assert.deepEqual((await db.query(`SELECT project_id,context_document_ids,context_project_id,citations
    FROM research_conversations WHERE id=$1`, [retired])).rows, [
    { project_id: null, context_document_ids: null, context_project_id: retiring.id, citations: cited },
  ]);
  const saved = await check(prefix + '/position');
  assert.deepEqual(saved, position);
  for (const key of ['progress', 'version', 'revision_id', 'locator']) assert.deepEqual(saved[key], progress[key]);
  assert.ok((await check(project + '/notes')).items.some(n => n.id === note.id && n.body === note.body));
  assert.ok((await check('search?q=pressure&mode=fulltext&project_id=' + id)).items.some(hit => hit.document_id === doc.id));
  const reader = next.sdk(id, owner);
  assert.deepEqual(await reader.resume(thread.id), handoff);
  assert.deepEqual(await reader.task(run.id), previousRun);
  for (const [i, version] of versions.entries()) {
    assert.deepEqual(await reader.version(version.id), version);
    assert.deepEqual(Buffer.from(await reader.download(version.id)), bytes[i]);
  }
  await assert.rejects(next.sdk(id, outsider).download(chart.id), { status: 404 });
  assert.deepEqual(await installation(), before);
  assert.deepEqual((await check('plugin-packages/' + pkg.id)).model, pkg.model);
  const options = await reader.agents.options();
  const imported = await check('plugin-packages', 'POST', bundle(), 201);
  assert.equal(imported.id, pkg.id);
  assert.equal(imported.digest, pkg.digest);
  assert.deepEqual(imported.files, pkg.files);
  assert.equal(imported.model.execution.tools[0].name, 'csv_summary');
  assert.deepEqual(await installation(), before);
  assert.equal(before.permissions.execution, undefined);
  assert.equal(before.permissions.frontend, undefined);
  assert.deepEqual(await reader.agents.options(), options);
  await assert.rejects(reader.agents.start({ goal: 'Old approval cannot run code', tasks: [{
    key: 'stats', goal: 'Check', kind: 'tool', tool: 'csv_summary', installation_id: plugin.id,
    environment: 'bubblewrap', version: imported.digest, input_version_ids: [csv.id],
  }] }), { status: 409 });
  assert.equal((await reader.agents.list()).items.length, 0);
  const request = { goal: 'Reuse a V1 input', tasks: [
    { key: 'plot', kind: 'tool', tool: 'plot_csv', goal: 'Graph', input_version_ids: [csv.id] },
  ] };
  const key = randomUUID(), started = await reader.agents.start(request, key);
  const done = await until(() => reader.agents.show(started.id), g => ['succeeded', 'failed'].includes(g.status));
  assert.equal(done.status, 'succeeded');
  const output = await reader.version(done.tasks[0].result.version_id);
  assert.deepEqual(output.input_version_ids, [csv.id]);
  assert.notEqual(output.id, chart.id);
  assert.match(Buffer.from(await reader.download(output.id)).toString(), /<svg/u);
  await next.stop();

  const restart = await start(current, env, cleanup);
  assert.deepEqual(await migrations(), upgraded);
  await checkProvider(restart.as(owner), restart.as(outsider), true);
  assert.deepEqual(await restart.as(owner)(historyPath), history);
  assert.deepEqual((await restart.as(owner)('conversations')).items, history.items);
  assert.deepEqual(await installation(), before);
  const continued = restart.sdk(id, owner);
  const replay = await continued.agents.start(request, key);
  assert.equal(replay.id, done.id);
  assert.deepEqual(replay.tasks[0].result, done.tasks[0].result);
  assert.deepEqual(Buffer.from(await continued.download(head.id)), bytes[3]);
  assert.equal((await continued.agents.list()).items.length, 1);
  await restart.stop();
  t.diagnostic(JSON.stringify({ previous: initial.length, migrated: upgraded.length, blocks: blocks.length,
    previous_versions: versions.length, replayed_groups: 1 }));
});
