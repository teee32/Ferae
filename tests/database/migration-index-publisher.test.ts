import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { ResearchJob, WorkerContext } from '../../server/research/types.js';
import { requireDisposableDatabase } from './disposable-database.mjs';

const runFile = promisify(execFile);
const restore = process.env.FERAE_PG_RESTORE_TESTS === '1';
const directory = new URL('../../server/migrations/', import.meta.url);

// Never pass a URL or password on the command line. Only dump this test's
// schema. No database creation, global roles or cluster administration.
function archiveEnvironment(url: URL, database: string) {
  assert.equal(decodeURIComponent(url.pathname.slice(1)), database);
  assert.match(database, /^[\w-]+_(?:test|e2e)$/u);
  const env = { ...process.env };
  for (const key of ['PGSERVICE', 'PGSERVICEFILE', 'PGHOSTADDR', 'PGOPTIONS', 'DATABASE_URL']) delete env[key];
  if (url.hostname) env.PGHOST = url.hostname.replace(/^\[|\]$/gu, '');
  env.PGPORT = url.port || '5432';
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  env.PGDATABASE = database;
  return env;
}

test('041 upgrade and recovery preserve source identity, publishing authority and cancellation' +
  (restore ? ' through pg_dump and pg_restore' : ''), {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90_000,
}, async t => {
  requireDisposableDatabase();
  const original = new URL(process.env.DATABASE_URL!);
  const schema = 'publisher_' + randomUUID().replaceAll('-', '');
  const extensions = schema + '_extensions';
  const root = await mkdtemp(join(tmpdir(), 'ferae-index-upgrade-'));
  const isolated = new URL(original);
  isolated.searchParams.set('options', `-csearch_path=${schema},${extensions},public`);
  const settings = {
    DATABASE_URL: isolated.href, DATABASE_URL_FILE: undefined, DATA_DIR: root, DATA_DIR_FILE: undefined,
    DATABASE_POOL_SIZE: '4', FERAE_BATCH_SLOTS: '2', FERAE_LOCAL_MEMORY_MB: '256', INDEX_ENRICHMENT_ENABLED: 'true',
  };
  function configure(values: Record<string, string | undefined>) {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const saved = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  t.after(async () => {
    configure(saved);
    await rm(root, { recursive: true, force: true });
  });
  configure(settings);

  const { db, migrate, closeDb, transaction } = await import('../../server/db.js');
  let created = false;
  try {
    const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
    const oldNames = names.filter(name => name < '042-');
    assert.equal(oldNames.at(-1), '041-project-handoff.sql');
    const database = (await db.query('SELECT current_database() AS name')).rows[0].name;
    assert.equal(database, decodeURIComponent(original.pathname.slice(1)));
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631001)');
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`CREATE SCHEMA ${extensions}`);
      // Existing public extensions work with a non-superuser. On an empty
      // disposable cluster, keep new extensions outside the archived schema.
      for (const extension of ['vector', 'pg_trgm']) {
        await client.query(`CREATE EXTENSION IF NOT EXISTS ${extension} WITH SCHEMA ${extensions}`);
      }
      assert.equal((await client.query('SELECT current_schema() AS name')).rows[0].name, schema);
      await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      for (const name of oldNames) {
        await client.query(await readFile(new URL(name, directory), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
      }
    });
    created = true;

    const { parseSource } = await import('../../server/research/sources.js');
    const { digest, blockId, normalizeSearch, tokenize } = await import('../../server/research/text.js');
    const { LEXICAL_VERSION } = await import('../../server/research/enrichment-config.js');
    const { legacyProcessingPlan, withProcessingContext } = await import('../../server/processing/context.js');
    const { reconcileEnrichments } = await import('../../server/research/enrichment.js');
    const { assertSourceJobActive, checkpoint, claimJob } = await import('../../server/research/jobs.js');
    const { finishPublishedSource } = await import('../../server/research/publication-lease.js');
    const { runParse } = await import('../../server/research/indexer.js');
    const { startResearchWorker } = await import('../../server/research/worker.js');

    const workspace = randomUUID(), owner = randomUUID(), editor = randomUUID(), project = randomUUID();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Archive')", [workspace]);
    await db.query(`INSERT INTO users(id,workspace_id,name,role) VALUES ($1,$3,'Owner','owner'),($2,$3,'Editor','member')`,
      [owner, editor, workspace]);
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Lab')", [project, workspace, owner]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor]);

    // Two real pre-042 indexes. Only one receives a fresh parse request. A
    // historical succeeded parse with matching bytes proves no new authority.
    async function seed(name: string, running: boolean) {
      const doc = randomUUID(), revision = randomUUID(), lease = randomUUID();
      const file = join(root, name);
      const body = Buffer.from(`# ${name}\n\n原文 😀 research evidence\n`);
      await writeFile(file, body);
      const blocks = parseSource(body.toString(), name, 'markdown').map(b => ({
        ...b, locator: { ...b.locator, revision_id: revision },
      }));
      assert.ok(blocks.length > 0);
      const fingerprint = digest(JSON.stringify(blocks));
      await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,$4,'markdown')", [doc, workspace, owner, name]);
      await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
        VALUES($1,$2,$3,$4,'text/markdown',$5,$6,'ready')`, [revision, doc, digest(body), name, file, body.length]);
      await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, doc]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, doc]);
      for (const [ordinal, block] of blocks.entries()) {
        await db.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,
          heading,locator,content_hash,parser_version) VALUES($1,$2,$3,$4,$5,$6,to_tsvector('simple',$7),$8,$9,$10,'vibe-native-1')`,
        [blockId(revision, ordinal, block.text), doc, revision, ordinal, block.text, normalizeSearch(block.text),
          tokenize(block.text).join(' '), block.heading, block.locator, digest(block.text)]);
      }
      await db.query(`INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count)
        VALUES($1,'vibe-native-1',$2,$3)`, [revision, fingerprint, blocks.length]);
      await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,status,result)
        VALUES($1,$2,$3,'parse',$4,$5,'succeeded',$6)`, [randomUUID(), owner, workspace, doc, revision, { fingerprint }]);
      const old = (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,document_id,
        revision_id,kind,status,payload,attempts,lease_owner,lease_until)
        VALUES($1,$2,$3,$4,$5,$6,'index_enrichment',$7,$8,1,$9,
          CASE WHEN $9::uuid IS NOT NULL THEN clock_timestamp()+interval '60 seconds' END) RETURNING *`,
      [randomUUID(), editor, workspace, project, doc, revision, running ? 'running' : 'failed',
        { target: 'lexical', source_fingerprint: fingerprint, index_version: LEXICAL_VERSION }, running ? lease : null])).rows[0]!;
      await db.query(`INSERT INTO research_job_attempts(job_id,attempt,lease_owner,status,finished_at)
        VALUES($1,1,$2,$3,CASE WHEN $3='failed' THEN now() END)`, [old.id, lease, old.status]);
      return { doc, revision, old, fingerprint, file, body, count: blocks.length };
    }
    const legacy = await seed('retained.md', false);
    const source = await seed('reparsed.md', true);
    await db.query('UPDATE users SET active=false WHERE id=$1', [editor]);

    const ledger = async () => (await db.query('SELECT name,applied_at::text FROM schema_migrations ORDER BY name')).rows;
    const prior = await ledger();
    assert.deepEqual(prior.map(row => row.name), oldNames);
    const tables = ['documents', 'document_revisions', 'document_indexes', 'source_blocks', 'users', 'project_members',
      'project_documents', 'research_jobs', 'research_job_attempts', 'document_enrichments', 'source_lexical_indexes'];
    const snapshot = async (preUpgrade = false) => {
      const rows: Record<string, string[]> = {};
      for (const table of tables) {
        // 046 adds only a nullable parent reference to these jobs. Preserve
        // every legacy field and assert that no new parent is inferred.
        const record = preUpgrade && table === 'research_jobs'
          ? "(to_jsonb(t) || jsonb_build_object('parent_workflow_id', NULL))"
          : 'to_jsonb(t)';
        rows[table] = (await db.query(`SELECT ${record}::text AS v FROM ${table} t ORDER BY 1`)).rows.map(r => r.v);
      }
      return rows;
    };
    const before = await snapshot(true);
    await migrate();
    const upgraded = await ledger();
    assert.deepEqual(upgraded.map(row => row.name), names);
    assert.deepEqual(upgraded.slice(0, prior.length), prior);
    await migrate();
    assert.deepEqual(await ledger(), upgraded);
    assert.deepEqual(await snapshot(), before);
    tables.push('document_index_publishers');
    assert.equal((await db.query('SELECT 1 FROM document_index_publishers')).rowCount, 0);
    await reconcileEnrichments(legacy.old, true);
    assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE status='queued'")).rowCount, 0);

    // The stale lexical attempt blocks automatic enqueue even for byte-identical
    // new publications. The new owner's immutable plan differs from the old one.
    const plan = legacyProcessingPlan();
    plan.processors.pdf_text = 'rust';
    const publisher = randomUUID();
    await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,document_id,revision_id,kind,processing_plan)
      VALUES($1,$2,$3,$4,$5,$6,'parse',$7)`, [publisher, owner, workspace, project, source.doc, source.revision, plan]);
    const job = await claimJob('batch');
    assert.ok(job && job.id === publisher);
    const context: WorkerContext = {
      signal: new AbortController().signal,
      checkpoint: progress => checkpoint(job, progress),
      async assertActive(client) { await assertSourceJobActive(job, client); },
      async completeSource(client, result) {
        await assertSourceJobActive(job, client);
        await finishPublishedSource(client, job, result);
      },
    };
    const result = await withProcessingContext(job.attempts, digest(source.body), () => runParse(job, context), job.processing_plan!);
    assert.deepEqual(result, { block_count: source.count, fingerprint: source.fingerprint });
    const pins = async () => (await db.query(`SELECT p.revision_id,p.publish_job_id,p.source_fingerprint,
      p.indexed_at=i.indexed_at AS current FROM document_index_publishers p JOIN document_indexes i USING(revision_id)`)).rows;
    assert.deepEqual(await pins(), [{ revision_id: source.revision, publish_job_id: publisher,
      source_fingerprint: source.fingerprint, current: true }]);
    const cancelled = await db.query(`UPDATE research_jobs SET status='cancelled',cancel_requested=true
      WHERE revision_id=$1 AND status='queued' AND payload->>'target'='structure' RETURNING id`, [source.revision]);
    assert.equal(cancelled.rowCount, 1);
    // Simulate a stopped worker. The production claim/expiry intervals stay intact.
    await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [source.old.id]);

    const archived = await snapshot();
    assert.deepEqual(archived.source_blocks, before.source_blocks);
    if (restore) {
      const env = archiveEnvironment(original, database);
      const archive = join(root, 'publisher.dump');
      for (const row of [legacy, source]) await copyFile(row.file, row.file + '.backup');
      await runFile('pg_dump', ['--no-password', '--format=custom', '--no-owner', '--no-privileges', '--schema', schema, '-f', archive], { env });
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
      for (const row of [legacy, source]) await unlink(row.file);
      await runFile('pg_restore', ['--no-password', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction',
        '--dbname', database, archive], { env });
      for (const row of [legacy, source]) await copyFile(row.file + '.backup', row.file);
      assert.equal((await db.query('SELECT current_schema() AS name')).rows[0].name, schema);
      assert.deepEqual(await snapshot(), archived);
      await migrate();
      assert.deepEqual(await ledger(), upgraded);
    }
    for (const row of [legacy, source]) {
      const revision = (await db.query('SELECT storage_path,hash FROM document_revisions WHERE id=$1', [row.revision])).rows[0];
      assert.equal(revision.storage_path, row.file);
      assert.equal(digest(await readFile(row.file)), revision.hash);
    }

    process.env.FERAE_BATCH_SLOTS = '1';
    const stop = await startResearchWorker();
    try {
      const deadline = Date.now() + 15_000;
      while (!(await db.query("SELECT 1 FROM document_enrichments WHERE revision_id=$1 AND target='lexical'", [source.revision])).rowCount) {
        assert.ok(Date.now() < deadline, 'the worker must recover the missing lexical target');
        await delay(25);
      }
    } finally { await stop(); }

    const attempts = await db.query('SELECT status,error_code FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt', [source.old.id]);
    assert.deepEqual(attempts.rows, [{ status: 'lease_expired', error_code: null }, { status: 'failed', error_code: 'requester_inactive' }]);
    const recovered = (await db.query<ResearchJob>("SELECT * FROM research_jobs WHERE kind='index_enrichment' AND status='succeeded'")).rows;
    assert.equal(recovered.length, 1);
    const fresh = recovered[0]!;
    assert.notEqual(fresh.id, source.old.id);
    assert.equal(fresh.user_id, owner);
    assert.equal(fresh.project_id, project);
    assert.equal(fresh.revision_id, source.revision);
    assert.equal(fresh.payload.source_fingerprint, source.fingerprint);
    assert.deepEqual(fresh.processing_plan, plan);
    assert.equal((await db.query(`SELECT 1 FROM source_blocks b JOIN source_lexical_indexes l ON l.block_id=b.id
      AND l.content_hash=b.content_hash WHERE b.revision_id=$1 AND l.index_version=$2`, [source.revision, LEXICAL_VERSION])).rowCount, source.count);
    await reconcileEnrichments(legacy.old, true);
    await reconcileEnrichments(fresh);
    assert.deepEqual((await db.query(`SELECT id,status,cancel_requested FROM research_jobs WHERE payload->>'target'='structure'`)).rows,
      [{ id: cancelled.rows[0].id, status: 'cancelled', cancel_requested: true }]);
    assert.equal(await claimJob('batch'), null);

    // A deleted publisher must stay distinguishable from an untracked legacy
    // index, even if an eligible sibling could otherwise request repair.
    await db.query('DELETE FROM research_jobs WHERE id=$1', [publisher]);
    assert.deepEqual(await pins(), [{ revision_id: source.revision, publish_job_id: null,
      source_fingerprint: source.fingerprint, current: true }]);
    await db.query("DELETE FROM document_enrichments WHERE revision_id=$1 AND target='lexical'", [source.revision]);
    await reconcileEnrichments(fresh);
    assert.equal(await claimJob('batch'), null);
    await db.query('DELETE FROM document_indexes WHERE revision_id=$1', [source.revision]);
    assert.deepEqual(await pins(), []);
    assert.equal((await db.query('SELECT 1 FROM document_index_publishers')).rowCount, 0);
    assert.deepEqual((await snapshot()).source_blocks, before.source_blocks);
  } finally {
    try {
      if (created) await db.query(`DROP SCHEMA IF EXISTS ${schema}, ${extensions} CASCADE`);
    } finally { await closeDb(); }
  }
});
