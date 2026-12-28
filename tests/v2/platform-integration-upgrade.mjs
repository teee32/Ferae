// Opt in from a Git checkout containing both pinned commits:
// NODE_ENV=test VIBE_INTEGRATION_TESTS=1 nice -n 16 node --env-file=work/v2-tests/.env --import tsx --test tests/v2/platform-integration-upgrade.mjs
// FERAE_LEGACY_MODULES is the absolute node_modules path of the V1 checkout.
// FERAE_UPGRADE_CANDIDATE_SHA can point at a trusted local commit instead of HEAD.
// Use a disposable loopback database ending in _test or _e2e. The optional
// FERAE_UPGRADE_CHECK_MIXED=1 diagnostic also simulates an old V1 HTTP writer
// left in service. Drain those writers before enabling the new task queue.
// Run the historical migration ledgers in both orders, not a Git merge or
// a replacement for the two compiled release servers in platform-release-upgrade.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';
import { client, until } from './platform-client.js';
import { legacyPackage } from './platform-legacy-package.js';
import { shape } from './migration-history.mjs';

const integration = 'a9e1be1baf9238c8eb42233776da84826097791b';
const published = '0320d7a0626b473634ea7333e98ddbde603e4e15';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const markdown = Buffer.from('# Study\n\nConfirmed.\n\nDraft.\n');
const csv = Buffer.from('city,value\nA,14\nB,60\n');
const headers = () => ({ 'idempotency-key': randomUUID() });
const shared = ['project_members', 'work_artifacts', 'work_versions', 'work_chunks', 'project_handoffs'];
const integrated = ['edit_boundaries', 'edit_proposals', 'artifact_edit_boundaries', 'native_artifacts', 'native_versions',
  'native_inputs', 'native_handoffs', 'research_environments', 'environment_tasks', 'published_artifacts'];
const platform = ['agent_groups', 'agent_tasks', 'agent_events', 'agent_protection', 'plugin_packages',
  'plugin_installations', 'plugin_package_sources'];

// Only trusted repository revisions. Use the locked dependencies already in
// this checkout. Every module graph gets a separate config and pg.Pool.
async function openHost(directory, sha, cleanup, files) {
  await mkdir(directory);
  // A historical host can import obsolete HTTP plugins. Keep those out of
  // Ferae's dependency graph and load them only for the historical hosts.
  const paths = ['server', 'domain-sdk', 'package.json'];
  if (sha === integration || sha === published) {
    const legacy = process.env.FERAE_LEGACY_MODULES || process.env.VIBE_LEGACY_MODULES;
    if (legacy) await symlink(resolve(legacy), join(directory, 'node_modules'), 'dir');
  } else paths.push('sdk/client');
  const archive = execFileSync('git', ['archive', sha, ...paths], { maxBuffer: 64 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', directory], { input: archive });
  const migrations = join(directory, 'server/migrations');
  const names = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
  for (const name of names) {
    const hash = digest(await readFile(join(migrations, name)));
    if (files.has(name)) assert.equal(hash, files.get(name).hash, 'Modified historical migration ' + name);
    files.set(name, { hash, path: join(migrations, name) });
  }
  const load = path => import(pathToFileURL(join(directory, 'server', path + '.ts')).href);
  const { db, closeDb, migrate } = await load('db');
  cleanup.defer(closeDb);
  const { createApp } = await load('app');
  const app = await createApp({ logger: false, agentWorker: false });
  cleanup.defer(() => app.close());
  return { app, db, names, load, migrate, createApp };
}

async function account(db, workspace, role) {
  const user = { id: randomUUID(), name: role, role, workspace_id: workspace };
  const token = randomBytes(32).toString('base64url');
  await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [user.id, workspace, role, role]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), user.id, digest(token)]);
  const auth = { cookie: 'vibe_session=' + token, origin: process.env.PUBLIC_ORIGIN };
  return { user, auth, as: app => client(app, auth).request };
}

async function content(app, login, path, expected) {
  const res = await app.inject({ method: 'GET', url: '/api/v1/' + path, headers: login.auth });
  assert.equal(res.statusCode, 200, path);
  assert.deepEqual(res.rawPayload, expected, path);
}

async function seal(request, project_id, kind, bytes) {
  const sha256 = digest(bytes);
  const version = await request('POST', 'artifact-uploads', { project_id, kind, byte_size: bytes.length, sha256 }, 201, headers());
  const path = 'artifact-uploads/' + version.id;
  await request('PUT', path + '/chunks/0', bytes, 200, { 'x-chunk-sha256': sha256, 'content-type': 'application/octet-stream' });
  const sealed = await request('POST', path + '/complete');
  assert.equal(sealed.sha256, sha256);
  assert.ok(sealed.sealed_at);
  return sealed;
}

async function seedProject({ db, app }) {
  const workspace = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Migration')", [workspace]);
  const owner = await account(db, workspace, 'owner');
  const editor = await account(db, workspace, 'member');
  const outsider = await account(db, workspace, 'admin');
  const act = owner.as(app);
  const { id } = await act('POST', 'projects', { title: 'Private study', visibility: 'private' }, 201);
  const path = 'projects/' + id;
  await act('POST', path + '/members', { user_id: editor.user.id, role: 'editor' });
  const paper = await seal(act, id, 'markdown', markdown);
  const data = await seal(act, id, 'csv', csv);
  const selected = [paper, data].map(v => ({ artifact_id: v.artifact_id, version_id: v.id }));
  const handoff = await editor.as(app)('PUT', path + '/handoff', {
    version: 0, decisions: 'Keep the signed observations', selected, todos: 'Review', suggestions: [],
  });
  assert.equal(handoff.version, 1);
  return { owner, editor, outsider, path, id, paper, data, selected };
}

async function checkProject(app, { owner, editor, outsider, path, paper, data, selected }) {
  for (const login of [owner, editor]) {
    assert.deepEqual((await login.as(app)('GET', path + '/handoff')).selected, selected);
    await content(app, login, 'artifact-versions/' + paper.id + '/content', markdown);
    await content(app, login, 'artifact-versions/' + data.id + '/content', csv);
  }
  for (const resource of [path, path + '/handoff', 'artifact-versions/' + paper.id + '/content']) {
    await outsider.as(app)('GET', resource, undefined, 404);
  }
}

async function seedIntegration(host, project) {
  const { app, db } = host;
  const { id, owner, editor, paper } = project;
  const act = owner.as(app);
  const form = new FormData();
  form.set('project_id', id);
  form.set('file', new Blob([markdown], { type: 'text/markdown' }), 'draft.md');
  const body = new Response(form);
  const doc = await act('POST', 'documents', Buffer.from(await body.arrayBuffer()), 201,
    { 'content-type': body.headers.get('content-type') });
  // A historical answer knows only cited documents. Keep the original
  // document visible through a different project after this project is gone.
  const history = await act('POST', 'projects', { title: 'Archived study', visibility: 'private' }, 201);
  await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [history.id, doc.id]);
  const answer = randomUUID();
  const citation = JSON.stringify([{ document_id: doc.id, revision_id: doc.revision_id }]);
  await db.query("INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,provider_revision_id) " +
    "VALUES($1,$2,$3,'Historical fixture','Before migration',$4,$5)", [answer, owner.user.id, history.id, citation, randomUUID()]);
  const source = 'documents/' + doc.id;
  const { revision_id } = await act('GET', source + '/edit-context?path=draft.md');
  const target = { kind: 'paragraph', object_id: digest('Confirmed.') };
  const rule = await act('POST', source + '/edit-boundaries', { revision_id, target: { path: 'draft.md', ...target } });
  const proposal = await act('POST', source + '/edit-proposals', { revision_id, groups: [
    { id: 'protected', changes: [{ ...target, path: 'draft.md', replacement: 'Changed.' }] },
    { id: 'free', changes: [{ ...target, path: 'draft.md', object_id: digest('Draft.'), replacement: 'Reviewed.' }] },
  ] });
  const path = 'artifacts/' + paper.artifact_id;
  const boundary = await act('POST', path + '/edit-boundaries', { ...target, version_id: paper.id });
  const native = await host.load('native-editor/store');
  const user = editor.user;
  const first = await native.createSource(user, id, 'draft.md', markdown);
  const artifact = first.artifact_id;
  await native.createSource(user, id, 'derived.md', Buffer.from('Derived'), [first]);
  const manual = await native.checkout(user, artifact, 1, 'manual');
  const competing = await native.checkout(user, artifact, 1, 'agent');
  const accepted = Buffer.concat([markdown, Buffer.from('Author.\n')]);
  const conflict = Buffer.concat([markdown, Buffer.from('Other.\n')]);
  assert.equal((await native.publish(user, artifact, manual.id, accepted)).outcome, 'published');
  assert.equal((await native.publish(user, artifact, competing.id, conflict)).outcome, 'conflict');
  const nativePath = 'native-sources/' + artifact;
  const head = await editor.as(app)('GET', nativePath + '/edit-context');
  await editor.as(app)('POST', nativePath + '/edit-boundaries', { ...target, version_id: head.version_id });
  const pending = await native.checkout(user, artifact, 2, 'agent');

  // 034 stores an immutable publication. Produce actual bytes from a local
  // process, then seed the historical rows. No SSH/runner service is implied.
  const env = randomUUID(), task = randomUUID();
  const bytes = execFileSync('cat', { input: csv });
  const spec = { kind: 'submit', manifest: { schema: 1, mode: 'workspace', modules: [] },
    command: 'cat input.csv > output.csv', files: { 'input.csv': csv.toString() } };
  await db.query("INSERT INTO research_environments(id,project_id,owner_id,target,mode) VALUES($1,$2,$3,'private','workspace')",
    [env, id, user.id]);
  await db.query('INSERT INTO environment_tasks(id,environment_id,spec) VALUES($1,$2,$3)', [task, env, spec]);
  await db.query("INSERT INTO published_artifacts(task_id,name,content,sha256) VALUES($1,'output.csv',$2,$3)", [task, bytes, digest(bytes)]);
  return { source, answer, history, rule, proposal, path, boundary, nativePath, artifact, accepted, conflict, pending, env, task };
}

async function checkIntegration(host, project, state) {
  const { app } = host;
  const { owner, editor, outsider } = project;
  const { source, rule, proposal, path, boundary, nativePath, artifact, accepted, conflict, pending, env, task } = state;
  const author = owner.as(app), collaborator = editor.as(app);
  const review = await author('GET', source + '/edit-proposals/' + proposal.id);
  assert.equal(review.groups[0].conflicts[0].boundary_id, rule.id);
  assert.equal(review.groups[1].selectable, true);
  await collaborator('GET', source + '/edit-context', undefined, 403);
  const common = await collaborator('GET', path + '/edit-context');
  assert.equal(common.boundaries[0].id, boundary.id);
  assert.equal(common.boundaries[0].status, 'protected');
  await collaborator('DELETE', path + '/edit-boundaries/' + boundary.id, undefined, 403);
  assert.equal((await collaborator('GET', nativePath + '/edit-context')).boundaries[0].status, 'protected');
  for (const [index, bytes] of [markdown, accepted, conflict].entries()) {
    await content(app, editor, nativePath + '/versions/' + (index + 1), bytes);
  }
  // Even the project owner cannot inspect the editor's private source.
  await author('GET', nativePath + '/versions/2', undefined, 404);
  const native = await host.load('native-editor/store');
  await assert.rejects(native.publish(editor.user, artifact, pending.id, Buffer.from('# Overwrite\n')), { code: 'edit_blocked' });
  const root = project.path + '/execution';
  assert.equal((await collaborator('GET', root)).environments[0].id, env);
  assert.deepEqual((await author('GET', root)).environments, []);
  await author('GET', root + '/environments/' + env + '/tasks', undefined, 404);
  const publication = root + '/published/' + task + '/output.csv';
  await content(app, owner, publication, csv);
  await content(app, editor, publication, csv);
  await outsider.as(app)('GET', publication, undefined, 404);
}

async function checkHistory({ db, app }, { owner }, { history, answer, source }) {
  const act = owner.as(app);
  const visible = async () => (await act('GET', 'conversations')).items.some(item => item.id === answer);
  assert.equal(await visible(), true);
  const context = async () => (await db.query('SELECT project_id,context_project_id,context_document_ids FROM research_conversations WHERE id=$1', [answer])).rows[0];
  assert.deepEqual(await context(), { project_id: history.id, context_project_id: null, context_document_ids: null });
  await db.query('DELETE FROM projects WHERE id=$1', [history.id]);
  assert.deepEqual(await context(), { project_id: null, context_project_id: history.id, context_document_ids: null });
  await act('GET', source);
  assert.equal(await visible(), false);
}

async function seedPlatform({ app, db }, project, zip) {
  const { owner, editor, path, paper, data } = project;
  const act = owner.as(app);
  const { pkg, staged } = await client(app, owner.auth).stage(zip);
  assert.equal(staged.package_id, pkg.id);
  const source = await db.query('SELECT source_kind,archive_sha256 FROM plugin_package_sources WHERE package_id=$1', [pkg.id]);
  assert.deepEqual(source.rows, [{ source_kind: 'upload', archive_sha256: digest(zip) }]);
  const protect = 'artifacts/' + paper.artifact_id + '/agent-protection';
  const policy = await act('PUT', protect, { revision: 0, head_id: paper.id, ranges: [{ start: 1, end: 1 }] });
  const body = { goal: 'Calculate the signed readings', tasks: [
    { key: 'stats', goal: 'Compute', kind: 'tool', tool: 'csv.stats', approval: true, input_version_ids: [data.id] },
  ] };
  const key = headers();
  const group = await editor.as(app)('POST', path + '/agent-groups', body, 202, key);
  return { group, key, body, protect, policy, pkg };
}

async function checkPlatform(app, project, state) {
  const { owner, editor, path, paper } = project;
  const { group, key, body, protect, policy, pkg } = state;
  const act = editor.as(app);
  assert.equal((await owner.as(app)('GET', 'plugin-packages/' + pkg.id)).digest, pkg.digest);
  assert.deepEqual(await act('GET', protect), policy);
  await act('PUT', protect, { revision: 1, head_id: paper.id, ranges: [] }, 403);
  const replay = await act('POST', path + '/agent-groups', body, 202, key);
  assert.equal(replay.id, group.id);
  assert.equal(replay.tasks[0].run_id, group.tasks[0].run_id);
  assert.equal(replay.tasks[0].status, 'waiting_approval');
  await owner.as(app)('GET', 'agent-groups/' + group.id, undefined, 404);
  await act('GET', 'jobs/' + group.tasks[0].run_id, undefined, 404);
}

async function checkMergedReview(app, { editor, paper }) {
  const act = editor.as(app);
  const created = await act('POST', 'projects/' + paper.project_id + '/agent-groups', {
    goal: 'Recheck both forms of protection', tasks: [{
      key: 'review', kind: 'tool', tool: 'writing.revise', goal: 'Edit',
      context: '# Changed\n\nReplaced.\n\nReady.\n', edit_version_id: paper.id, input_version_ids: [paper.id],
    }],
  }, 202, headers());
  const group = await until(() => act('GET', 'agent-groups/' + created.id), g => g.status !== 'running');
  assert.equal(group.status, 'succeeded');
  const path = 'agent-proposals/' + group.tasks[0].result.proposal_id;
  const { groups } = await act('GET', path);
  assert.deepEqual(groups.map(g => g.reason), ['protected', 'protected', null]);
  const apply = (index, status) => act('POST', path + '/accept', { head_id: paper.id, groups: [groups[index].id] }, status);
  await apply(0, 409); // 051 Markdown line range
  await apply(1, 409); // 029 paragraph identity
  const { version } = await apply(2, 200);
  await content(app, editor, 'artifact-versions/' + version.id + '/content', Buffer.from(markdown.toString().replace('Draft.', 'Ready.')));
}

async function resumePlatform(host, project, state) {
  const { editor, owner, outsider, data } = project;
  const { group } = state;
  const app = await host.createApp({ logger: false, agentWorker: true });
  try {
    const act = editor.as(app);
    const path = 'agent-groups/' + group.id;
    const before = await act('GET', path);
    await act('POST', path + '/actions', { action: 'approve', revision: before.revision, task_key: 'stats' });
    const after = await until(() => act('GET', path), g => g.status !== 'running');
    assert.equal(after.status, 'succeeded');
    assert.equal(after.tasks[0].attempts, 1);
    assert.equal(after.tasks[0].run_id, group.tasks[0].run_id);
    const version = after.tasks[0].result.version_id;
    const output = 'artifact-versions/' + version;
    const meta = await owner.as(app)('GET', output);
    assert.deepEqual(meta.input_version_ids, [data.id]);
    const res = await app.inject({ method: 'GET', url: '/api/v1/' + output + '/content', headers: owner.auth });
    assert.equal(res.statusCode, 200);
    assert.equal(digest(res.rawPayload), meta.sha256);
    assert.equal(res.json().columns.find(c => c.name === 'value').mean, 37);
    await outsider.as(app)('GET', output + '/content', undefined, 404);
    const count = await host.db.query('SELECT count(*)::int AS n FROM work_versions WHERE run_id=$1', [group.tasks[0].run_id]);
    assert.equal(count.rows[0].n, 1);
    await checkMergedReview(app, project);
  } finally { await app.close(); }
}

// This group is disposable. The new generic jobs route must always refuse
// agent cancellation, even for the requester. Observe the historical writer
// separately without making a known split state a success criterion.
async function mixedWriters(t, next, v1, { owner, editor, path }, body) {
  const pending = await editor.as(next.app)('POST', path + '/agent-groups', body, 202, headers());
  const id = pending.tasks[0].run_id;
  const read = async () => (await next.db.query(`SELECT j.status AS job,j.cancel_requested,t.phase,g.status AS group_status
    FROM agent_tasks t JOIN research_jobs j ON j.id=t.job_id JOIN agent_groups g ON g.id=t.group_id WHERE j.id=$1`, [id])).rows[0];
  const route = 'jobs/' + id + '/cancel';
  const before = await read();
  assert.equal(before.phase, 'waiting_approval');
  await editor.as(next.app)('POST', route, undefined, 404);
  assert.deepEqual(await read(), before);
  await owner.as(v1.app)('POST', route, undefined, 404);
  assert.deepEqual(await read(), before);
  const res = await v1.app.inject({ method: 'POST', url: '/api/v1/' + route, headers: editor.auth });
  const after = await read();
  t.diagnostic(JSON.stringify({ mixedWriters: { before, legacyHttp: res.statusCode, after } }));
  // V1 reports unrecognized constraint violations as INTERNAL_ERROR.
  assert.ok(next.names.includes('055-agent-job-transitions.sql'));
  assert.ok([409, 500].includes(res.statusCode), 'The old writer must be stopped at commit');
  assert.deepEqual(after, before, 'Rejected legacy cancellation must roll back in full');
  const cancelled = await editor.as(next.app)('POST', 'agent-groups/' + pending.id + '/actions', {
    action: 'cancel', revision: pending.revision,
  });
  assert.equal(cancelled.status, 'cancelled');
  const final = await read();
  assert.deepEqual([final.job, final.phase, final.group_status], ['cancelled', 'cancelled', 'cancelled']);
}

async function fingerprint(db, tables, upgraded = false) {
  const result = {};
  for (const table of tables) {
    // Names come exclusively from the constant table lists above.
    // A V1/052 row has no external client (042) or parent workflow (046).
    // Assert those additions separately, then compare all historical bytes.
    let record = 'to_jsonb(t)';
    const addition = { work_versions: 'external_client_id', research_jobs: 'parent_workflow_id' }[table];
    if (upgraded && addition) {
      assert.equal((await db.query('SELECT 1 FROM ' + table + ' WHERE ' + addition + ' IS NOT NULL')).rowCount, 0);
      record = `(to_jsonb(t)-'${addition}')`;
    }
    const row = (await db.query("SELECT count(*)::int AS n, encode(sha256(convert_to(string_agg(j, E'\\n' ORDER BY j), 'UTF8')), 'hex') AS hash FROM (SELECT " + record + "::text j FROM " + table + ' t) s')).rows[0];
    assert.ok(row.n > 0, 'No historical data in ' + table);
    result[table] = row;
  }
  return result;
}

async function ledger(db) {
  return (await db.query('SELECT name,applied_at::text FROM schema_migrations ORDER BY name')).rows;
}

// Compare against a fresh, filename-ordered installation of exactly the same
// SQL. No historical row can mask a missing object on this path.
async function freshShape(admin, files) {
  const schema = 'fresh_' + randomUUID().replaceAll('-', '');
  await admin.query('BEGIN');
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await admin.query('SET LOCAL search_path=' + schema + ',public');
    await admin.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of [...files.keys()].sort()) await admin.query(await readFile(files.get(name).path, 'utf8'));
    return await shape(admin);
  } finally { await admin.query('ROLLBACK'); }
}

async function exercise(t, url, latest, first, zip) {
  await using cleanup = new AsyncDisposableStack();
  const schema = 'agent_upgrade_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  cleanup.defer(() => admin.end());
  for (const extension of ['vector', 'pg_trgm']) await admin.query('CREATE EXTENSION IF NOT EXISTS ' + extension + ' WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  cleanup.defer(() => admin.query('DROP SCHEMA ' + schema + ' CASCADE'));
  await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const database = new URL(url);
  database.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const root = await mkdtemp(resolve('work/agent-upgrade-'));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const env = {
    DATABASE_URL: database.href, DATA_DIR: join(root, 'data'), MASTER_KEY: randomBytes(32).toString('base64'),
    DATABASE_POOL_SIZE: '3', PUBLIC_ORIGIN: 'http://localhost:5173', WEBAUTHN_RP_ID: 'localhost',
    PLUGINS_ENABLED: 'true', RUN_WORKER: 'false', VIBE_EXECUTION_SOCKET: '', VIBE_DISABLED_DOMAIN_PACKAGES: '',
  };
  const prior = new Map();
  for (const [key, value] of Object.entries(env)) {
    for (const field of [key, key + '_FILE']) prior.set(field, process.env[field]);
    delete process.env[key + '_FILE'];
    process.env[key] = value;
  }
  cleanup.defer(() => {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const files = new Map();
  const v1 = await openHost(join(root, 'v1'), integration, cleanup, files);
  const v2 = await openHost(join(root, 'v2'), published, cleanup, files);
  const next = await openHost(join(root, 'next'), latest, cleanup, files);
  assert.ok(next.names.includes('034-research-environments.sql'));
  const expected = [...files.keys()].sort();
  const sharedNumbers = expected.filter((name, i) => i && expected[i - 1].slice(0, 3) === name.slice(0, 3));
  assert.deepEqual(sharedNumbers.map(name => name.slice(0, 3)), ['042','043','044']);
  assert.equal(v2.names.at(-1), '052-plugin-sources.sql');
  assert.ok(next.names.includes('053-conversation-context.sql'));
  assert.deepEqual(next.names, expected);
  const empty = await freshShape(admin, files);
  for (const host of [v1, v2, next]) {
    const current = (await host.db.query('SELECT current_schema() AS s')).rows[0].s;
    assert.equal(current, schema);
  }
  const [start, other] = first === 'v1' ? [v1, v2] : [v2, v1];
  await start.migrate();
  const initial = await ledger(start.db);
  assert.deepEqual(initial.map(row => row.name), start.names);
  const project = await seedProject(start);
  await checkProject(start.app, project);
  let legacy, group;
  const seed = async host => {
    if (host === v1) {
      legacy = await seedIntegration(v1, project);
      await checkIntegration(v1, project, legacy);
    } else {
      group = await seedPlatform(v2, project, zip);
      await checkPlatform(v2.app, project, group);
    }
  };
  await seed(start);
  const historical = [...shared, ...(start === v1 ? integrated : platform)];
  const original = await fingerprint(start.db, historical);
  await other.migrate();
  assert.deepEqual(await fingerprint(other.db, historical), original);
  const both = await ledger(other.db);
  assert.deepEqual(both.filter(row => start.names.includes(row.name)), initial);
  assert.deepEqual(both.map(row => row.name), [...new Set([...v1.names, ...v2.names])].sort());
  await checkProject(other.app, project);
  await seed(other);
  const all = [...shared, ...integrated, ...platform, 'research_jobs', 'document_revisions'];
  const before = await fingerprint(other.db, all);
  await next.migrate();
  const final = await ledger(next.db);
  assert.deepEqual(final.map(row => row.name), expected);
  assert.deepEqual(final.filter(row => both.some(entry => entry.name === row.name)), both);
  await next.migrate();
  assert.deepEqual(await ledger(next.db), final);
  assert.deepEqual(await fingerprint(next.db, all, true), before);
  await checkProject(next.app, project);
  await checkIntegration(next, project, legacy);
  await checkPlatform(next.app, project, group);
  await checkHistory(next, project, legacy);
  await resumePlatform(next, project, group);
  if (first === 'v2' && (process.env.FERAE_UPGRADE_CHECK_MIXED ?? process.env.VIBE_UPGRADE_CHECK_MIXED) === '1') {
    await mixedWriters(t, next, v1, project, group.body);
  }
  const { owner, editor, path } = project;
  await owner.as(next.app)('DELETE', path + '/members/' + editor.user.id);
  await editor.as(next.app)('GET', path + '/handoff', undefined, 404);
  await editor.as(next.app)('GET', 'artifact-versions/' + project.paper.id + '/content', undefined, 404);
  await editor.as(next.app)('GET', 'agent-groups/' + group.group.id, undefined, 404);
  await editor.as(next.app)('GET', legacy.nativePath + '/versions/1', undefined, 404);
  await content(next.app, owner, 'artifact-versions/' + project.paper.id + '/content', markdown);
  t.diagnostic(JSON.stringify({ first, initial: initial.length, combined: both.length,
    final: final.length, last: final.at(-1).name, tables: all.length, rows: Object.values(before).reduce((n, row) => n + row.n, 0) }));
  const upgraded = await shape(next.db);
  assert.deepEqual(upgraded, empty, 'Fresh schema differs from upgraded database');
  return upgraded;
}

test('upgrade populated V1 and released V2 databases in either order without losing data or permissions', async t => {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.VIBE_INTEGRATION_TESTS, '1');
  requireDisposableDatabase();
  const url = new URL(process.env.DATABASE_URL);
  assert(['postgres:', 'postgresql:'].includes(url.protocol) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    && !url.search && !url.hash);
  const latest = process.env.FERAE_UPGRADE_CANDIDATE_SHA || process.env.VIBE_UPGRADE_CANDIDATE_SHA || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.match(latest, /^[a-f0-9]{40}$/);
  t.diagnostic(JSON.stringify({ integration, published, latest }));
  await mkdir('work', { recursive: true });
  const { zip } = await legacyPackage();
  const first = await exercise(t, url, latest, 'v1', zip);
  const second = await exercise(t, url, latest, 'v2', zip);
  assert.deepEqual(second, first, 'Constraint definitions changed with installation order');
});
