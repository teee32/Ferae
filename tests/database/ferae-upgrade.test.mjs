import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, copyFile, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';
import { installHistory, layouts, names, shape, verifyHistory } from './migration-history.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const uuid = randomUUID;
const evidence = 'Pressure increases. 气压升高。';
const source = Buffer.from(evidence + '\r\n');
const hash = digest(source);

test('the historical migration layouts retain every filename and byte', verifyHistory);

// All fixture records are synthetic and live in a fresh private schema.
// The legacy connection writes only columns that actually existed at the
// time. The current API must read them via the original user sessions.
async function seed(client, dir) {
  const workspace = uuid(), owner = uuid(), admin = uuid(), project = uuid(), document = uuid(), revision = uuid();
  const pass = uuid(), outside = uuid(), vault = uuid(), profile = uuid(), model = uuid(), grant = uuid();
  const block = uuid(), note = uuid(), annotation = uuid(), tombstone = uuid(), answer = uuid();
  const locator = { type: 'markdown', revision_id: revision, start: 0, end: evidence.length, quote: evidence };
  const citation = { document_id: document, revision_id: revision, source_block_id: block, locator, quote: evidence };
  const path = join(dir, revision + '.md');
  await writeFile(path, source);
  await client.query("INSERT INTO workspaces(id,name) VALUES($1,'Ferae fixture')", [workspace]);
  await client.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$3,'Owner','member'),($2,$3,'Outside','admin')",
    [owner, admin, workspace]);
  await client.query(`INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES
    (gen_random_uuid(),$1,$2,now()+interval '1 hour'),(gen_random_uuid(),$3,$4,now()+interval '1 hour')`,
  [owner, digest(pass), admin, digest(outside)]);
  await client.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Measurements')", [project,workspace,owner]);
  await client.query(`INSERT INTO documents(id,workspace_id,owner_id,title,format,current_revision_id)
    VALUES($1,$2,$3,'History','markdown',$4)`, [document,workspace,owner,revision]);
  await client.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
    VALUES($1,$2,$3,'measurements.md','text/markdown',$4,$5,'ready')`, [revision,document,hash,path,source.length]);
  await client.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project,document]);
  await client.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,
    locator,content_hash,parser_version) VALUES($1,$2,$3,0,$4,lower($4),to_tsvector('simple',$4),$5,$6,'vibe-native-1')`,
  [block,document,revision,evidence,locator,digest(evidence)]);
  await client.query(`INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count)
    VALUES($1,'vibe-native-1',$2,1)`, [revision,hash]);
  await client.query(`INSERT INTO reading_positions(user_id,document_id,revision_id,locator,progress,version)
    VALUES($1,$2,$3,$4,0.8,5)`, [owner,document,revision,locator]);
  await client.query(`INSERT INTO annotations(id,user_id,document_id,revision_id,kind,quote,note,locator,deleted_at) VALUES
    ($1,$3,$4,$5,'note',$6,'Private',$7,NULL),($2,$3,$4,$5,'highlight',$6,'',$7,now())`,
  [annotation,tombstone,owner,document,revision,evidence,locator]);
  await client.query(`INSERT INTO project_notes(id,project_id,user_id,title,body,version)
    VALUES($1,$2,$3,'Review','Original',3)`, [note,project,owner]);
  await client.query(`INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,provider_revision_id)
    VALUES($1,$2,$3,'Historical question','Archived answer',$4,$5)`, [answer,owner,project,JSON.stringify([citation]),model]);

  // Synthetic encrypted metadata. No live credentials, provider or inference.
  const envelope = { version: 1, iv: randomBytes(12).toString('base64'), ciphertext: randomBytes(40).toString('base64') };
  await client.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Personal','personal')",
    [vault,workspace,owner]);
  await client.query(`INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope)
    VALUES($1,$2,$3,$4,'Archived','personal')`, [profile,workspace,owner,vault]);
  await client.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
    VALUES($1,$2,'openai','https://model.invalid','fixture','chat',$3)`, [model,profile,envelope]);
  await client.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [profile,model]);
  const { sealExecutionKey } = await import('../../server/credentials/store.ts');
  const marker = uuid();
  await client.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key)
    VALUES($1,$2,$3,$4,'full',$5)`, [grant,profile,model,owner,sealExecutionKey(marker,grant)]);
  return { workspace,owner,project,document,revision,pass,outside,vault,profile,model,grant,
    marker,envelope,path,block,locator,citation,note,annotation,tombstone,answer };
}

async function addRun(client, data, { error, dispatched = true, confirmed = false, cancellation = false } = {}) {
  const job = uuid();
  await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,status,error_code,cancel_requested)
    VALUES($1,$2,$3,$4,'external_run','external',$5,$6,$7)`,
  [job,data.owner,data.workspace,data.project,error ? 'failed' : 'queued',error,cancellation]);
  await client.query(`INSERT INTO executor_runs(job_id,dispatched_at,cancel_sent_at,submit_reservations)
    VALUES($1,CASE WHEN $2 THEN now() END,CASE WHEN $3 THEN now() END,CASE WHEN $2 THEN 1 ELSE 0 END)`,
  [job,dispatched,confirmed]);
  return job;
}

async function addPlugin(client, data) {
  const { workspace, owner } = data;
  data.pkg = uuid();
  data.installation = uuid();
  await client.query(`INSERT INTO plugin_packages(id,workspace_id,digest,format,name,model,files,bytes,uploaded_by)
    VALUES($1,$2,$3,'agent-plugin','archived','{}','[]',0,$4)`, [data.pkg,workspace,hash,owner]);
  await client.query(`INSERT INTO plugin_installations(id,workspace_id,package_id,slug,state,grant_revision)
    VALUES($1,$2,$3,'archived','disabled',8)`, [data.installation,workspace,data.pkg]);
}

async function addRuntime(client, files, data) {
  const { workspace, owner, project, document, revision } = data;
  if (files.includes('024-queue-scopes.sql')) {
    data.scoped = uuid();
    await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,kind,queue)
      VALUES($1,$2,$3,$4,$5,'parse','batch')`, [data.scoped,owner,workspace,document,revision]);
    await client.query("UPDATE research_jobs SET status='failed',error_code='archived' WHERE id=$1", [data.scoped]);
  }
  if (files.includes('036-workflow-templates.sql')) {
    data.steps = [{ id: 's1', tool: 'library.search', version: 1, description: 'Evidence', inputs: {
      file: { fixed: { document_id: document, revision_id: revision } }, query: { fixed: 'pressure' },
    } }];
    data.template = uuid();
    await client.query(`INSERT INTO workflow_template_versions(id,version,project_id,user_id,name,steps)
      VALUES($1,1,$2,$3,'Historical template',$4)`, [data.template,project,owner,JSON.stringify(data.steps)]);
  }
  if (files.includes('045-run-approvals.sql')) {
    data.approval = uuid();
    await client.query(`INSERT INTO run_approvals(id,project_id,user_id,operation,checks,status,expires_at,max_runs,used_runs)
      VALUES($1,$2,$3,'{"tool":"fixture"}','[]','approved',now()+interval '1 day',3,1)`, [data.approval,project,owner]);
  }
  if (files.includes('034-research-environments.sql')) {
    data.environment = uuid();
    await client.query(`INSERT INTO research_environments(id,project_id,owner_id,target,mode)
      VALUES($1,$2,$3,'archived','workspace')`, [data.environment,project,owner]);
    data.executor = await addRun(client, data, { error: 'tool_unavailable' });
    if (files.includes('044-run-environment.sql')) {
      await client.query('UPDATE executor_runs SET bound_environment_id=$2 WHERE job_id=$1', [data.executor,data.environment]);
      await client.query('INSERT INTO local_execution_reservations VALUES($1,1,128,1,1,0)', [data.executor]);
      data.reserved = true;
    } else {
      await client.query('UPDATE executor_runs SET environment_id=$2 WHERE job_id=$1', [data.executor,data.environment]);
    }
  }
  if (files.includes('050-agent-groups.sql')) {
    data.group = uuid();
    data.task = uuid();
    await client.query(`INSERT INTO agent_groups(id,user_id,project_id,goal,mode,max_concurrency,budget,request_key,
        request_hash,status,revision,event_cursor) VALUES($1,$2,$3,'Private','graph',1,'{}',$4,$5,'waiting_approval',4,7)`,
    [data.group,owner,project,uuid(),hash]);
    await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue)
      VALUES($1,$2,$3,$4,'agent_task','agent')`, [data.task,owner,workspace,project]);
    await client.query(`INSERT INTO agent_tasks(job_id,group_id,task_key,ordinal,spec,pin,budget,phase)
      VALUES($1,$2,'review',0,'{}','{}','{}','waiting_approval')`, [data.task,data.group]);
    await client.query(`INSERT INTO agent_events(group_id,cursor,task_key,kind,request_hash)
      VALUES($1,7,'review','waiting_approval',$2)`, [data.group,hash]);
    await addPlugin(client, data);
    data.pluginRun = await addRun(client, data, { error: 'plugin_not_enabled' });
    await client.query(`UPDATE executor_runs x SET last_checked_at=j.updated_at+interval '2 seconds'
      FROM research_jobs j WHERE x.job_id=j.id AND j.id=$1`, [data.pluginRun]);
    await client.query(`INSERT INTO plugin_frontend_runs(job_id,installation_id,package_id,grant_revision,sha256)
      VALUES($1,$2,$3,7,$4)`, [data.pluginRun,data.installation,data.pkg,hash]);
  }
}

async function verifyRuntime(db, data) {
  if (data.scoped) {
    const job = await db.query(`SELECT j.project_id,q.scope_id,j.event_cursor::int,o.status,o.error_code
      FROM research_jobs j JOIN queue_document_scopes q ON q.job_id=j.id
      JOIN job_outcomes o ON o.job_id=j.id AND o.cursor=j.event_cursor WHERE j.id=$1`, [data.scoped]);
    assert.deepEqual(job.rows, [{ project_id: null, scope_id: data.project, event_cursor: 2, status: 'failed', error_code: 'archived' }]);
  }
  if (data.approval) {
    assert.deepEqual((await db.query('SELECT status,max_runs,used_runs FROM run_approvals WHERE id=$1', [data.approval])).rows,
      [{ status: 'approved', max_runs: 3, used_runs: 1 }]);
  }
  if (data.executor) {
    const pinned = await db.query(`SELECT environment_id,bound_environment_id,binding_recorded,submit_reservations,
        cancel_due_at IS NOT NULL AS pending FROM executor_runs WHERE job_id=$1`, [data.executor]);
    assert.deepEqual(pinned.rows, [{ environment_id: data.environment, bound_environment_id: data.environment,
      binding_recorded: true, submit_reservations: 1, pending: Boolean(data.reserved) }]);
    await assert.rejects(db.query('UPDATE executor_runs SET environment_id=$2 WHERE job_id=$1', [data.executor,uuid()]),
      { code: '23514', constraint: 'executor_environment_immutable' });
    assert.deepEqual((await db.query('SELECT * FROM executor_bindings')).rows, []);
  }
  if (data.group) {
    assert.deepEqual((await db.query(`SELECT g.status,g.revision,e.request_hash,t.phase FROM agent_groups g
      JOIN agent_events e ON e.group_id=g.id AND e.cursor=g.event_cursor JOIN agent_tasks t ON t.group_id=g.id
      WHERE g.id=$1 AND t.job_id=$2`, [data.group,data.task])).rows,
    [{ status: 'waiting_approval', revision: 4, request_hash: hash, phase: 'waiting_approval' }]);
    await assert.rejects(db.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1", [data.task]),
      { code: '23514', constraint: 'agent_job_transition' });
    assert.equal((await db.query(`SELECT cancel_due_at=last_checked_at+interval '7 seconds' AS deferred
      FROM executor_runs WHERE job_id=$1`, [data.pluginRun])).rows[0].deferred, true);
  }
}

async function checkApi(db, data, mutate) {
  const { createApp } = await import('../../server/app.ts');
  const { config } = await import('../../server/config.ts');
  const { openExecutionKey } = await import('../../server/credentials/store.ts');
  const app = await createApp({ logger: false, agentWorker: false, executors: [] });
  const call = token => async (url, method = 'GET', payload, expected = 200) => {
    const result = await app.inject({ method, url: '/api/v1/' + url, payload,
      headers: { cookie: 'vibe_session=' + token, origin: config.publicOrigin } });
    assert.equal(result.statusCode, expected, method + ' ' + url);
    return expected === 200 && url.endsWith('/file') ? result.rawPayload : result.json();
  };
  const owner = call(data.pass), outside = call(data.outside);
  const doc = 'documents/' + data.document, project = 'projects/' + data.project;
  try {
    assert.equal((await owner('auth/me')).user.id, data.owner);
    assert.equal((await owner(project)).id, data.project);
    assert.equal((await owner(doc)).current_revision_id, data.revision);
    assert.deepEqual(await owner(doc + '/file'), source);
    const blocks = await owner(doc + '/blocks');
    assert.equal(blocks.index.fingerprint, hash);
    assert.equal(blocks.items[0].id, data.block);
    assert.deepEqual(blocks.items[0].locator, data.locator);
    assert.ok((await owner('search?mode=fulltext&q=pressure')).items.some(hit => hit.source_block_id === data.block));
    const history = (await owner('conversations?project_id=' + data.project)).items;
    assert.equal(history[0].id, data.answer);
    assert.deepEqual(history[0].citations, [data.citation]);
    assert.equal((await owner(doc + '/annotations')).items[0].id, data.annotation);
    const deleted = (await owner(doc + '/annotations?include_deleted=true')).items.find(row => row.id === data.tombstone);
    assert.ok(deleted.deleted_at);
    assert.equal((await owner('providers/' + data.profile)).revision_id, data.model);
    assert.deepEqual((await owner('providers/' + data.profile)).secret, data.envelope);
    const grants = (await owner('grants')).items;
    assert.equal(grants[0].id, data.grant);
    assert.equal(grants[0].mode, 'full');
    assert.equal(grants[0].expires_at, null);
    assert.equal(grants[0].active, true);
    assert.ok(!Object.hasOwn(grants[0], 'encrypted_key'));
    const encrypted = (await db.query('SELECT encrypted_key FROM execution_grants WHERE id=$1', [data.grant])).rows[0];
    assert.equal(openExecutionKey(encrypted.encrypted_key, data.grant), data.marker);
    for (const path of [project, doc + '/file', 'providers/' + data.profile, 'vaults/' + data.vault])
      await outside(path, 'GET', undefined, 404);
    if (data.template) {
      const workflow = await owner(project + '/workflows/templates/' + data.template);
      assert.deepEqual(workflow.steps, data.steps);
      assert.equal(workflow.version, 1);
    }
    if (mutate) {
      const previous = await owner(doc + '/position');
      assert.equal(previous.progress, 0.8);
      assert.equal(previous.version, 5);
      const request = { version: previous.version, progress: 0.2, revision_id: data.revision,
        locator: { type: 'markdown', block_id: data.block }, operation_id: uuid() };
      const saved = await owner(doc + '/position', 'PUT', request);
      assert.equal(saved.version, 6);
      assert.deepEqual(await owner(doc + '/position', 'PUT', request), saved);
      const patch = { version: 3, body: 'Updated after migration' };
      const path = project + '/notes/' + data.note;
      assert.equal((await owner(path, 'PATCH', patch)).version, 4);
      assert.equal((await owner(path, 'PATCH', patch, 409)).error.code, 'VERSION_CONFLICT');
    }
    assert.equal((await owner(doc + '/position')).progress, 0.2);
    assert.equal((await owner(project + '/notes')).items[0].body, 'Updated after migration');
  } finally {
    await app.close();
  }
}

async function restore(admin, url, schema, dir, data) {
  const env = {
    PATH: process.env.PATH, PGHOST: url.hostname, PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
  };
  const run = promisify(execFile);
  const file = join(dir, 'test.dump');
  const archive = join(dir, 'original.md');
  await copyFile(data.path, archive, constants.COPYFILE_EXCL);
  await run('pg_dump', ['--format=custom', '--no-owner', '--schema', schema, '-f', file], { env });
  await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  await rm(data.path);
  await run('pg_restore', ['--no-owner', '--single-transaction', '--dbname', env.PGDATABASE, file], { env });
  await copyFile(archive, data.path, constants.COPYFILE_EXCL);
}

test('Ferae upgrades populated release ledgers and preserves public operations', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 120_000,
}, async t => {
  requireDisposableDatabase();
  assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const schema = 'ferae_upgrade_' + uuid().replaceAll('-', '');
  const original = process.env.DATABASE_URL;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ferae-migrations-')));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  // Persist the configured spelling, including a directory alias. Download
  // and restore must also verify the resolved file against the physical root.
  const dir = join(root, 'data');
  await mkdir(join(root, 'originals'));
  await symlink(join(root, 'originals'), dir, 'dir');
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  cleanup.defer(() => admin.end());
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  const reset = async () => {
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.query('CREATE SCHEMA ' + schema);
  };
  await reset();
  cleanup.defer(() => admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'));
  const url = new URL(original);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const env = { DATABASE_URL: url.href, DATA_DIR: dir, RUN_WORKER: 'false' };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    cleanup.defer(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const { db, transaction, closeDb, migrate } = await import('../../server/db.ts');
  cleanup.defer(closeDb);
  const ledger = async () => (await db.query('SELECT name,applied_at::text FROM schema_migrations ORDER BY name')).rows;
  assert.equal((await db.query('SELECT current_schema() AS name')).rows[0].name, schema);
  await t.test('two fresh servers serialize installation and reuse the same ledger', async () => {
    await Promise.all([migrate(),migrate()]);
    const start = await ledger();
    assert.deepEqual(start.map(row => row.name), names);
    await migrate();
    assert.deepEqual(await ledger(), start);
  });

  const fresh = await shape(db, false);
  await t.test('unknown ledger entries block an upgrade before any pending DDL', async () => {
    await reset();
    await transaction(client => installHistory(client, layouts.science));
    await db.query("INSERT INTO schema_migrations(name) VALUES ('999-unknown-installation.sql')");
    const before = await ledger();
    const originalShape = await shape(db);
    await assert.rejects(migrate(), /Unknown migration in database ledger/);
    assert.deepEqual(await ledger(), before);
    assert.deepEqual(await shape(db), originalShape);
  });

  const combinations = [
    ...Object.keys(layouts).map(key => [key]),
    ['workbench','capabilities'], ['capabilities','workbench'],
    ['platform','workbench'], ['workbench','platform'],
    ['workbench','platform','capabilities'],
  ];
  for (const order of combinations) {
    await t.test(order.join(' → ') + ' → Ferae', async sub => {
      await reset();
      const files = [...new Set(order.flatMap(label => layouts[label]))].sort();
      for (const label of order) await transaction(client => installHistory(client, layouts[label]));
      const data = await transaction(async client => {
        const data = await seed(client, dir);
        await addRuntime(client, files, data);
        return data;
      });
      const before = await ledger();
      assert.deepEqual(before.map(row => row.name), files);
      await migrate();
      const current = await ledger();
      assert.deepEqual(current.map(row => row.name), names);
      assert.deepEqual(current.filter(row => files.includes(row.name)), before);
      await migrate();
      assert.deepEqual(await ledger(), current);
      assert.deepEqual(await shape(db, false), fresh, 'Schema differs from an empty install');
      await verifyRuntime(db, data);
      await checkApi(db, data, true);
      if (order.length === 3) {
        await sub.test('a directory alias preserves access only to files inside the original data root', async () => {
          const other = join(root, 'other.md');
          await writeFile(other, 'unrelated fixture');
          await rename(data.path, data.path + '.original');
          try {
            await symlink(other, data.path);
            const { createApp } = await import('../../server/app.ts');
            const app = await createApp({ logger: false, agentWorker: false, executors: [] });
            try {
              const response = await app.inject({ method: 'GET', url: '/api/v1/documents/' + data.document + '/file',
                headers: { cookie: 'vibe_session=' + data.pass } });
              assert.equal(response.statusCode, 404);
              assert.equal(response.json().error.code, 'FILE_NOT_FOUND');
            } finally { await app.close(); }
          } finally {
            await rm(data.path, { force: true });
            await rename(data.path + '.original', data.path);
          }
        });
        await sub.test('restore the combined database and original file, then re-open the service', {
          skip: process.env.FERAE_PG_RESTORE_TESTS !== '1',
        }, async () => {
          await restore(admin, new URL(original), schema, dir, data);
          await migrate();
          assert.deepEqual(await ledger(), current);
          assert.deepEqual(await shape(db, false), fresh);
          await verifyRuntime(db, data);
          await checkApi(db, data, false);
        });
      }
    });
  }

  await t.test('a recorded public executor predating 044 cannot be imported as a private binding', async () => {
    await reset();
    const { importBindings } = await import('../../scripts/import-run-environments.mjs');
    const { canonicalJson } = await import('../../server/research/text.ts');
    const environment = uuid();
    const { tools, job } = await transaction(async client => {
      await installHistory(client, layouts.capabilities);
      const data = await seed(client, dir);
      await client.query(`INSERT INTO research_environments(id,project_id,owner_id,target,mode)
        VALUES($1,$2,$3,'recorded','workspace')`, [environment,data.project,data.owner]);
      const job = await addRun(client, data, { dispatched: false });
      const label = { tool: 'copy', version: '1', environment: 'lab', kind: 'csv' };
      const input = { ...label, project_id: data.project, input_version_ids: [], artifact_id: null, expected_version_id: null };
      await client.query('UPDATE research_jobs SET payload=$2,idempotency_key=gen_random_uuid()::text,request_fingerprint=$3 WHERE id=$1',
        [job,input,digest(canonicalJson({ route: 'runs', input }))]);
      const tools = Buffer.from(JSON.stringify([{ ...label, enabled: true, requireMode: 'workspace', program: 'python',
        binding: { user_id: data.owner, project_id: data.project }, environmentId: environment }]));
      return { tools, job };
    });
    await migrate();
    const approval = { tools_sha256: digest(tools), runs: [{ run_id: job, environment_id: environment }] };
    const client = await db.connect();
    try {
      for (const apply of [false, true]) await assert.rejects(importBindings(client, tools, approval, apply), /ineligible job/);
    } finally { client.release(); }
    assert.deepEqual((await db.query(`SELECT x.binding_recorded,x.environment_id,x.bound_environment_id,
      j.created_at < m.applied_at AS older FROM executor_runs x JOIN research_jobs j ON j.id=x.job_id
      JOIN schema_migrations m ON m.name='044-run-environment.sql' WHERE x.job_id=$1`, [job])).rows,
    [{ binding_recorded: true, environment_id: null, bound_environment_id: null, older: true }]);
  });

  await t.test('conflicting historical pins roll back without partial upgrades', async () => {
    await reset();
    const [legacy, conflict] = await transaction(async client => {
      await installHistory(client, layouts.workbench);
      const data = await seed(client, dir);
      const legacy = await addRun(client, data);
      const conflict = await addRun(client, data);
      await client.query('UPDATE executor_runs SET bound_environment_id=gen_random_uuid()');
      await installHistory(client, layouts.capabilities);
      await client.query('UPDATE executor_runs SET environment_id=gen_random_uuid(),binding_recorded=true WHERE job_id=$1', [conflict]);
      return [legacy, conflict];
    });
    const before = await ledger();
    await assert.rejects(migrate(), { code: '23514', constraint: 'executor_environment_consistent' });
    assert.deepEqual(await ledger(), before);
    assert.deepEqual((await db.query('SELECT environment_id,binding_recorded FROM executor_runs WHERE job_id=$1',
      [legacy])).rows, [{ environment_id: null, binding_recorded: false }]);
    await db.query('UPDATE executor_runs SET environment_id=bound_environment_id WHERE job_id=$1', [conflict]);
    await migrate();
    assert.deepEqual((await ledger()).map(row => row.name), names);
  });

  await t.test('only the original executor can retain a pin, and only dispatched work can need a stop', async () => {
    await reset();
    await migrate();
    const data = await transaction(async client => {
      const data = await seed(client, dir);
      await addPlugin(client, data);
      const shared = await addRun(client, data);
      return { ...data, shared };
    });
    await assert.rejects(db.query('UPDATE executor_runs SET bound_environment_id=gen_random_uuid() WHERE job_id=$1', [data.shared]),
      { code: '23514', constraint: 'executor_environment_immutable' });
    const left = uuid(), right = uuid(), environment = uuid();
    await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,status)
      SELECT id,$1,$2,$3,'external_run','external','queued' FROM unnest($4::uuid[]) AS id`,
    [data.owner,data.workspace,data.project,[left,right]]);
    await db.query(`INSERT INTO executor_runs(job_id,bound_environment_id,environment_id)
      VALUES($1,$3,NULL),($2,NULL,$3)`, [left,right,environment]);
    const both = await db.query(`SELECT environment_id,bound_environment_id,binding_recorded
      FROM executor_runs WHERE job_id=ANY($1)`, [[left,right]]);
    const pinned = { environment_id: environment, bound_environment_id: environment, binding_recorded: true };
    assert.deepEqual(both.rows, [pinned, pinned]);
    const cases = [
      ['tool_unavailable', { reserve: true }, true],
      ['tool_unavailable', {}, false],
      ['plugin_not_enabled', { plugin: true }, true],
      ['plugin_not_enabled', { plugin: true, dispatched: false }, false],
      ['plugin_not_enabled', {}, false],
      ['approval_changed', {}, true],
      ['knowledge_changed', { confirmed: true }, false],
      ['approval_required', { dispatched: false }, false],
      ['invalid_output', {}, false],
      ['invalid_output', { cancellation: true }, true],
    ];
    for (const [code, options, expected] of cases) {
      const run = await addRun(db, data, options);
      if (options.plugin) await db.query(`INSERT INTO plugin_frontend_runs(job_id,installation_id,package_id,grant_revision,sha256)
        VALUES($1,$2,$3,7,$4)`, [run,data.installation,data.pkg,hash]);
      if (options.reserve) await db.query('INSERT INTO local_execution_reservations VALUES($1,1,128,1,1,0)', [run]);
      await db.query("UPDATE research_jobs SET status='failed',error_code=$2 WHERE id=$1", [run,code]);
      assert.equal((await db.query('SELECT cancel_due_at IS NOT NULL AS pending FROM executor_runs WHERE job_id=$1',
        [run])).rows[0].pending, expected, code);
    }
  });
});
