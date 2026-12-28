// Controlled competing publishers, run outside performance windows.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const url = new URL(process.env.DATABASE_URL);
assert.ok(!url.search && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname.endsWith('_test'));
const load = name => import(pathToFileURL(resolve(process.env.FERAE_MATRIX_CHECKOUT ?? '.', 'server', name + '.ts')).href);

test('Recovery after a concurrent change in the publishing account', { timeout: 60_000 }, async t => {
  const admin = new pg.Client({ connectionString: url.href });
  const schema = 'matrix_recovery_' + randomUUID().replaceAll('-', '');
  const root = await mkdtemp(join(tmpdir(), 'matrix-recovery-'));
  let created = false, close;
  try {
    await admin.connect();
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    url.searchParams.set('options', '-csearch_path=' + schema + ',public');
    Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url.href, DATA_DIR: root, FERAE_BATCH_SLOTS: '2',
      INDEX_ENRICHMENT_ENABLED: 'false', RUN_WORKER: 'false', FERAE_PROCESSING_ROOT: root });
    for (const key of ['TEXT', 'FILE', 'STRUCTURE', 'EPUB', 'PDF_TEXT']) process.env['FERAE_' + key + '_PROCESSOR'] = 'legacy';
    const { db, migrate, closeDb } = await load('db');
    close = closeDb;
    await migrate();
    const jobs = await load('research/jobs');
    const { enqueueJob } = await load('research/enqueue');
    const { saveBlocks, runParse } = await load('research/indexer');
    const { startResearchWorker } = await load('research/worker');
    const { parseSource } = await load('research/sources');
    const { digest, splitText } = await load('research/text');
    const { withProcessingContext } = await load('processing/context');
    const text = 'id,pressure,temperature\r\n' + '1,24.6,293.15\r\n'.repeat(60);
    const path = join(root, 'probe.csv');
    await writeFile(path, text, { flag: 'wx' });
    for (const scenario of ['changed', 'unchanged', 'edit grant lost', 'no successor', 'both inactive']) await t.test(scenario, async inner => {
      const workspace = randomUUID(), owner = randomUUID(), editor = randomUUID(), project = randomUUID();
      const doc = randomUUID(), revision = randomUUID();
      const request = { kind: 'parse', document_id: doc, revision_id: revision, project_id: project };
      await db.query("INSERT INTO workspaces(id,name) VALUES($1,'matrix')", [workspace]);
      for (const id of [owner, editor]) await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [id, workspace]);
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'test','private')", [project, workspace, owner]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor]);
      await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'test','csv')", [doc, workspace, owner]);
      await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) " +
        "VALUES($1,$2,$3,'probe.csv','text/csv',$4,$5)", [revision, doc, digest(text), path, Buffer.byteLength(text)]);
      await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, doc]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, doc]);

      const claim = async (id, options) => {
        const queued = await enqueueJob({ id, workspace_id: workspace, name: 'test', role: 'member' }, options);
        const job = await jobs.claimJob('batch');
        assert.equal(job?.id, queued.id);
        return job;
      };
      const context = job => ({ signal: new AbortController().signal, assertActive: () => jobs.heartbeat(job),
        checkpoint: progress => jobs.checkpoint(job, progress) });
      const parse = job => withProcessingContext(job.attempts, digest(text), () => runParse(job, context(job)), job.processing_plan);
      // CSV requires only lexical enrichment. No sibling structure task can
      // accidentally repair a missed enqueue after the original editor leaves.
      process.env.INDEX_ENRICHMENT_ENABLED = 'false';
      const prior = await claim(editor, request);
      const imported = parseSource(text, 'probe.csv', 'markdown', splitText(text, 160))
        .map(b => ({ ...b, locator: { ...b.locator, revision_id: revision } }));
      const before = scenario === 'unchanged' ? await parse(prior) : await saveBlocks(prior, imported, [], context(prior));
      await jobs.finishJob(prior, 'succeeded', before);
      process.env.INDEX_ENRICHMENT_ENABLED = 'true';
      const old = await claim(editor, { ...request, kind: 'index_enrichment', payload: { target: 'lexical' } });
      let current = before, successor;
      if (scenario !== 'no successor') {
        // Pin a distinct plan without invoking an unrelated adapter for CSV.
        process.env.FERAE_PDF_TEXT_PROCESSOR = 'rust';
        const fresh = await claim(owner, request);
        process.env.FERAE_PDF_TEXT_PROCESSOR = 'legacy';
        successor = fresh.processing_plan;
        assert.notDeepEqual(successor, old.processing_plan);
        current = await parse(fresh);
        assert.equal(before.fingerprint === current.fingerprint, scenario === 'unchanged');
        await jobs.finishJob(fresh, 'succeeded', current);
      }
      // Both the activity change and restart occur after publication and
      // before any enrichment can run. No manual enqueue after this point.
      if (scenario === 'edit grant lost') {
        await db.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, editor]);
      } else await db.query('UPDATE users SET active=false WHERE id=$1', [editor]);
      if (scenario === 'both inactive') await db.query('UPDATE users SET active=false WHERE id=$1', [owner]);
      await jobs.releaseInterruptedJob(old);
      for (let restart = 0; restart < 2; restart++) {
        const stop = await startResearchWorker();
        try {
          const until = performance.now() + 4000;
          for (;;) {
            const live = await db.query("SELECT 1 FROM research_jobs WHERE revision_id=$1 AND status IN ('queued','running','waiting_authorization')", [revision]);
            if (!live.rowCount) { await delay(150); break; }
            assert.ok(performance.now() < until, 'repeated scheduling after a failed access check');
            await delay(25);
          }
        } finally { await stop(); }
      }
      const attempts = (await db.query("SELECT CASE WHEN user_id=$2 THEN 'owner' WHEN user_id=$3 THEN 'editor' ELSE 'other' END actor," +
        "id=$6 AS original,status,error_code,payload->>'source_fingerprint'=$4 AS current,processing_plan=$5::jsonb AS pinned " +
        "FROM research_jobs WHERE revision_id=$1 AND kind='index_enrichment' " +
        'ORDER BY created_at,id', [revision, owner, editor, current.fingerprint, JSON.stringify(successor ?? null), old.id])).rows;
      const publication = (await db.query("SELECT source_fingerprint=$2 AS current,block_count FROM document_enrichments " +
        "WHERE revision_id=$1 AND target='lexical'", [revision, current.fingerprint])).rows;
      inner.diagnostic(JSON.stringify({ attempts, publication }));
      assert.ok(attempts.some(a => a.original && a.actor === 'editor'));
      assert.ok(attempts.every(a => a.actor !== 'owner' || (!a.original && a.current && a.pinned && successor)));
      assert.ok(attempts.every(a => a.status === 'failed' || a.status === 'cancelled' ||
        (a.actor === 'owner' && a.current && a.status === 'succeeded')));
      assert.equal(digest(await readFile(path)), digest(text));
      const expected = ['changed', 'unchanged', 'edit grant lost'].includes(scenario);
      assert.deepEqual(publication, expected ? [{ current: true, block_count: current.block_count }] : []);
      assert.equal(attempts.filter(a => a.status === 'succeeded').length, Number(expected));
      const rows = (await db.query('SELECT count(*)::int n FROM source_lexical_indexes l JOIN source_blocks b ON b.id=l.block_id ' +
        'AND b.content_hash=l.content_hash WHERE b.revision_id=$1', [revision])).rows[0].n;
      assert.equal(rows, expected ? current.block_count : 0);
    });
  } finally {
    try { await close?.(); }
    finally {
      try { if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
      finally { await admin.end(); await rm(root, { recursive: true, force: true }); }
    }
  }
});
