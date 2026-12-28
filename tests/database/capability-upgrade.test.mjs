import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

const directory = new URL('../../server/migrations/', import.meta.url);
const names = (await readdir(directory)).filter(n => n.endsWith('.sql')).sort();
// A deployed layout with workflow templates and handoff installed before
// the editor and Linux migrations. Missing entries must still be applied.
const baseline = names.filter(n => n < '025-' || n === '036-workflow-templates.sql' || n === '041-project-handoff.sql');
// The second deployed layout includes the editor and Linux migrations.
const integrated = names.filter(n => n < '042-');
const hash = data => createHash('sha256').update(data).digest('hex');

async function seed(client, layout = baseline) {
  await client.query('SELECT pg_advisory_xact_lock(7631001)');
  await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  assert.equal(baseline.length, 26);
  assert.equal(integrated.length, 31);
  for (const name of layout) {
    await client.query(await readFile(new URL(name, directory), 'utf8'));
    await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
  }
  const workspace = randomUUID(), owner = randomUUID(), editor = randomUUID(), outsider = randomUUID();
  const project = randomUUID(), csv = randomUUID(), old = randomUUID(), head = randomUUID();
  const chart = randomUUID(), result = randomUUID(), job = randomUUID();
  const uploadKey = randomUUID(), runKey = randomUUID();
  const bytes = Buffer.from('sample,N\nfirst,12\nsecond,24\n');
  const content = { byte_size: bytes.length, sha256: hash(bytes) };
  // Spell out the exact pre-upgrade canonical bytes; do not use today's
  // fingerprint helper to manufacture both the fixture and the expectation.
  const target = { artifact_id: null, expected_version_id: null, input_version_ids: [], kind: 'csv', project_id: project };
  const input = {
    artifact_id: null, environment: 'local', expected_version_id: null, input_version_ids: [old],
    kind: 'svg', project_id: project, tool: 'plot_csv', version: '1',
  };
  const request = hash(JSON.stringify({ content, target }));
  const fingerprint = hash(JSON.stringify({ input, route: 'runs' }));
  await client.query("INSERT INTO workspaces(id,name) VALUES($1,'Legacy research')", [workspace]);
  for (const id of [owner, editor, outsider]) {
    await client.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Reader',$3)",
      [id, workspace, id === outsider ? 'admin' : 'member']);
  }
  await client.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Legacy files')",
    [project, workspace, owner]);
  await client.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor]);
  await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,status,payload,result,
    idempotency_key,request_fingerprint) VALUES($1,$2,$3,$4,'external_run','external','succeeded',$5,$6,$7,$8)`,
  [job, owner, workspace, project, input, { artifact_id: chart, version_id: result }, runKey, fingerprint]);
  await client.query('INSERT INTO executor_runs(job_id,submit_reservations,tool_calls) VALUES($1,1,1)', [job]);
  await client.query(`INSERT INTO work_artifacts(id,project_id,kind,head_id)
    VALUES($1,$2,'csv',$3),($4,$2,'svg',$5)`, [csv, project, head, chart, result]);
  for (const [id, body] of [[old, bytes], [head, Buffer.from('sample,N\nfirst,45\n')], [result, Buffer.from('<svg/>')]]) {
    await client.query(`INSERT INTO work_versions(id,artifact_id,author_id,parent_id,input_ids,run_id,byte_size,sha256,
      request_key,request_hash,sealed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())`,
    [id, id === result ? chart : csv, owner, id === head ? old : null, id === result ? [old] : [],
      id === result ? job : null, body.length, hash(body), id === old ? uploadKey : null, id === old ? request : null]);
    await client.query('INSERT INTO work_chunks(version_id,ordinal,sha256,content) VALUES($1,0,$2,$3)', [id, hash(body), body]);
  }
  const selected = [{ artifact_id: csv, version_id: old }];
  await client.query(`INSERT INTO project_handoffs(project_id,version,author_id,decisions,todos,selected,suggestions)
    VALUES($1,1,$2,'Use original readings','',$3,'[]')`, [project, owner, JSON.stringify(selected)]);
  return { project, owner, editor, outsider, csv, old, head, job, result, bytes, content, selected, uploadKey, runKey, input };
}

async function restore(admin, url, schema) {
  const root = await mkdtemp(join(tmpdir(), 'ferae-cap-upgrade-'));
  const file = join(root, 'test.dump');
  const env = {
    ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
  };
  try {
    const run = promisify(execFile);
    await run('pg_dump', ['--format=custom', '--no-owner', '--schema', schema, '-f', file], { env });
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await run('pg_restore', ['--no-owner', '--single-transaction', '--dbname', env.PGDATABASE, file], { env });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('capabilities upgrade the released project host and keep pre-upgrade calls idempotent', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  requireDisposableDatabase();
  assert.ok(!process.env.DATABASE_URL_FILE);
  const original = process.env.DATABASE_URL;
  const url = new URL(original);
  const schema = 'cap_upgrade_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  let app, closeDb;
  t.after(async () => {
    await app?.close();
    await closeDb?.();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    process.env.DATABASE_URL = original;
  });
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const host = await import('../../server/db.ts');
  const { db, migrate, transaction } = host;
  closeDb = host.closeDb;
  assert.equal((await db.query('SELECT current_schema() AS name')).rows[0].name, schema);
  const ledger = async () => (await db.query('SELECT name,applied_at FROM ' + schema + '.schema_migrations ORDER BY name')).rows;
  const verifyLedger = async () => {
    await migrate();
    const rows = await ledger();
    assert.deepEqual(rows.map(row => row.name), names);
    await migrate();
    assert.deepEqual(await ledger(), rows);
    return rows;
  };
  await t.test('empty installation and a repeated migration have the exact checkout ledger', verifyLedger);
  await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  await admin.query('CREATE SCHEMA ' + schema);
  await t.test('seven-line host preserves private connections, public snapshots and protected file sections', async () => {
    const version = await transaction(async client => {
      const { project, owner, csv, old, job, bytes } = await seed(client, integrated);
      const environment = randomUUID(), task = randomUUID(), boundary = randomUUID();
      await client.query(`INSERT INTO research_environments(id,project_id,owner_id,target,mode)
        VALUES($1,$2,$3,'fixture','workspace')`, [environment, project, owner]);
      await client.query(`INSERT INTO environment_tasks(id,environment_id,spec) VALUES($1,$2,$3)`,
        [task, environment, { kind: 'submit' }]);
      await client.query(`INSERT INTO published_artifacts(task_id,name,sha256,content)
        VALUES($1,'sample.csv',$2,$3)`, [task, hash(bytes), bytes]);
      await client.query(`INSERT INTO artifact_edit_boundaries(id,artifact_id,version_id,kind,object_id)
        VALUES($1,$2,$3,'row','1')`, [boundary, csv, old]);
      return { project, owner, job, old, bytes, environment, task, boundary };
    });
    const previous = await ledger();
    assert.deepEqual(previous.map(({ name }) => name), integrated);
    const rows = await verifyLedger();
    assert.deepEqual(rows.filter(row => integrated.includes(row.name)), previous);
    const kept = (await db.query(`SELECT e.project_id,e.owner_id,a.content,a.sha256,t.spec
      FROM research_environments e JOIN environment_tasks t ON e.id=t.environment_id
      JOIN published_artifacts a ON t.id=a.task_id WHERE e.id=$1 AND t.id=$2`,
    [version.environment, version.task])).rows;
    assert.deepEqual(kept, [{ project_id: version.project, owner_id: version.owner, content: version.bytes,
      sha256: hash(version.bytes), spec: { kind: 'submit' } }]);
    assert.deepEqual((await db.query('SELECT version_id FROM artifact_edit_boundaries WHERE id=$1',
      [version.boundary])).rows, [{ version_id: version.old }]);
    assert.deepEqual((await db.query('SELECT binding_recorded,environment_id FROM executor_runs WHERE job_id=$1',
      [version.job])).rows, [{ binding_recorded: false, environment_id: null }]);
    assert.equal((await db.query('SELECT * FROM executor_bindings')).rowCount, 0);
  });
  await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  await admin.query('CREATE SCHEMA ' + schema);
  await t.test('the pinned platform and capability schemas accept populated upgrades in both orders', async sub => {
    const { verifyPlatformMigrations } = await import('../contracts/capability-platform.mjs');
    const reset = async () => {
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.query('CREATE SCHEMA ' + schema);
    };
    await verifyPlatformMigrations(sub, { db, migrate, transaction, names, ledger, reset, seed });
    await reset();
  });
  await t.test('an in-progress remote cancellation retains its retry deadline on upgrade', async () => {
    const { job } = await transaction(client => seed(client, names.filter(n => n < '068-')));
    await db.query(`UPDATE research_jobs SET status='failed',error_code='approval_changed',
      updated_at=now()-interval '3 seconds',result=NULL WHERE id=$1`, [job]);
    await db.query(`UPDATE executor_runs x SET dispatched_at=j.updated_at-interval '1 minute',
      last_checked_at=j.updated_at+interval '2 seconds' FROM research_jobs j WHERE x.job_id=j.id AND j.id=$1`, [job]);
    await verifyLedger();
    const row = (await db.query(`SELECT cancel_due_at=last_checked_at+interval '7 seconds' AS deferred, cancel_sent_at
      FROM executor_runs WHERE job_id=$1`, [job])).rows[0];
    assert.deepEqual(row, { deferred: true, cancel_sent_at: null });
  });
  await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  await admin.query('CREATE SCHEMA ' + schema);
  const file = await transaction(seed);
  const tables = ['work_versions', 'work_artifacts', 'work_chunks', 'research_jobs', 'executor_runs', 'project_handoffs'];
  const snapshot = async () => {
    const rows = {};
    for (const table of tables) {
      rows[table] = (await db.query('SELECT * FROM ' + table + ' ORDER BY 1')).rows;
    }
    return rows;
  };
  const before = await snapshot();
  const previousLedger = await ledger();
  const afterLedger = await verifyLedger();
  assert.deepEqual(afterLedger.filter(row => baseline.includes(row.name)), previousLedger);
  const after = await snapshot();
  for (const table of tables) {
    assert.equal(after[table].length, before[table].length);
    for (const [i, row] of before[table].entries()) {
      for (const field of Object.keys(row)) {
        assert.deepEqual(after[table][i][field], row[field], table + '.' + field);
      }
    }
  }
  assert.equal(after.executor_runs[0].external_client_id, null);
  assert.equal(after.executor_runs[0].approval_id, null);
  assert.ok(after.work_versions.every(row => row.external_client_id === null));

  const { createApp } = await import('../../server/app.ts');
  const { hashToken } = await import('../../server/auth.ts');
  const { config } = await import('../../server/config.ts');
  const login = async id => {
    const token = randomUUID();
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), id, hashToken(token)]);
    return async (route, body, expected = 200, key) => {
      const response = await app.inject({
        method: body === undefined ? 'GET' : 'POST', url: '/api/v1' + route, payload: body,
        headers: { origin: config.publicOrigin, cookie: 'ferae_session=' + token, ...(key && { 'idempotency-key': key }) },
      });
      assert.equal(response.statusCode, expected, route);
      return route.endsWith('/content') && expected === 200 ? response.rawPayload : response.json();
    };
  };
  const { project, owner, editor, outsider, old, csv, head, selected, uploadKey, bytes, content, input, job, result, runKey } = file;
  const base = '/projects/' + project;
  const alice = await login(owner), bob = await login(editor), adminUser = await login(outsider);
  const start = async () => {
    // Deliberately no executor, model, MCP transport or orchestration configuration.
    app = await createApp({ logger: false });
    await app.ready();
  };
  const replay = async () => {
    const upload = { project_id: project, kind: 'csv', ...content };
    assert.equal((await alice('/artifact-uploads', upload, 201, uploadKey)).id, old);
    assert.equal((await alice('/artifact-uploads', { ...upload, kind: 'text' }, 409, uploadKey)).error.code, 'idempotency_conflict');
    assert.equal((await alice('/runs', input, 202, runKey)).id, job);
    assert.equal((await alice('/runs', { ...input, input_version_ids: [head] }, 409, runKey)).error.code, 'idempotency_conflict');
    assert.deepEqual((await alice('/runs/' + job)).result.version_id, result);
    assert.deepEqual((await alice('/artifact-versions/' + result)).input_version_ids, [old]);
    assert.deepEqual((await alice(base + '/handoff')).selected, selected);
    assert.equal((await alice('/artifacts/' + csv)).id, head);
    assert.deepEqual(await alice('/artifact-versions/' + old + '/content'), bytes);
    await adminUser('/artifact-versions/' + old + '/content', undefined, 404);
    assert.deepEqual(await snapshot(), after);
  };
  await start();
  await t.test('historical uploads, run keys, original bytes and handoff pins survive with optional tools offline', replay);
  const knowledge = base + '/knowledge';
  const historical = await bob(knowledge, { title: 'Load', scope: 'test', content: 'Original load 12 N',
    sources: [{ kind: 'version', version_id: old }] });
  const decision = { expected_version: 1, action: 'approve', note: 'Checked current data' };
  const stale = await alice(knowledge + '/' + historical.entry_id + '/review', decision, 409);
  assert.equal(stale.error.code, 'knowledge_stale');
  const fact = await bob(knowledge, { title: 'Load', scope: 'test', content: 'Current load 45 N',
    sources: [{ kind: 'version', version_id: head }] });
  await alice(knowledge + '/' + fact.entry_id + '/review', decision);
  const issued = await bob(base + '/external-clients', { label: 'Reader', scopes: ['project.read'],
    expires_at: new Date(Date.now() + 3600000).toISOString() }, 201);
  const delegated = () => app.inject({
    method: 'POST', url: '/api/v1/external/call', payload: { name: 'project_info', arguments: {} },
    headers: { authorization: 'Bearer ' + issued.token },
  });
  assert.equal((await delegated()).statusCode, 200);
  await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, editor]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor]);
  const check = async () => {
    assert.equal((await delegated()).statusCode, 401);
    const audit = await alice(base + '/external-clients/' + issued.client.id + '/audit');
    assert.equal(audit.items.filter(e => e.operation === 'access_changed' && e.status === 'revoked').length, 1);
    const found = (await bob(knowledge + '/search', { q: 'load' })).items;
    assert.deepEqual(found.map(item => item.entry_id), [fact.entry_id]);
    assert.equal(found[0].sources[0].version_id, head);
    const record = (await bob(knowledge + '/' + historical.entry_id)).items[0];
    assert.equal(record.stale, true);
    assert.equal(record.sources[0].version_id, old);
    await adminUser(knowledge + '/search', { q: 'load' }, 404);
  };
  await check();
  await t.test('real pg_restore retains evidence, policy revocations and old request receipts', {
    skip: process.env.FERAE_PG_RESTORE_TESTS !== '1',
  }, async () => {
    await app.close();
    app = undefined;
    await restore(admin, url, schema);
    assert.deepEqual(await verifyLedger(), afterLedger);
    await start();
    await replay();
    await check();
  });
});
