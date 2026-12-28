// Run separately from all timed trials with node --import tsx. These are controlled races.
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

test('Fresh publication and terminal attempt commit together', { timeout: 60_000 }, async t => {
  const admin = new pg.Client({ connectionString: url.href });
  const schema = 'matrix_atomic_' + randomUUID().replaceAll('-', '');
  const root = await mkdtemp(join(tmpdir(), 'matrix-atomic-'));
  let created = false, close;
  try {
    await admin.connect();
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    url.searchParams.set('options', '-csearch_path=' + schema + ',public');
    Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url.href, DATA_DIR: root, FERAE_BATCH_SLOTS: '2',
      INDEX_ENRICHMENT_ENABLED: 'true', RUN_WORKER: 'false', FERAE_PROCESSING_ROOT: root });
    for (const key of ['TEXT', 'FILE', 'STRUCTURE', 'EPUB', 'PDF_TEXT']) process.env['FERAE_' + key + '_PROCESSOR'] = 'legacy';
    const { db, migrate, closeDb } = await load('db');
    close = closeDb;
    await migrate();
    const { enqueueJob } = await load('research/enqueue');
    const { startResearchWorker } = await load('research/worker');
    const { digest } = await load('research/text');
    const workspace = randomUUID(), owner = randomUUID(), editor = randomUUID();
    const actor = { id: editor, workspace_id: workspace, role: 'member', name: 'editor' };
    const ancestor = randomUUID(), middle = randomUUID(), leaf = randomUUID(), edit = randomUUID(), unrelated = randomUUID();
    const doc = randomUUID(), revision = randomUUID(), path = join(root, 'probe.md');
    const text = '# Measurements\n\n' + 'Cooling at pressure sensor A. '.repeat(28);
    await writeFile(path, text, { flag: 'wx' });
    await db.query("INSERT INTO workspaces(id,name) VALUES ($1,'matrix')", [workspace]);
    for (const id of [owner, editor]) await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [id, workspace]);
    for (const [id, parent] of [[ancestor], [middle, ancestor], [leaf, middle], [edit], [unrelated]]) {
      await db.query("INSERT INTO projects(id,parent_id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,$4,'test','private')",
        [id, parent, workspace, owner]);
      await db.query('INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,$3)', [id, editor, id === edit ? 'editor' : 'viewer']);
    }
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'test','markdown')", [doc, workspace, owner]);
    await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) " +
      "VALUES($1,$2,$3,'probe.md','text/markdown',$4,$5)", [revision, doc, digest(text), path, Buffer.byteLength(text)]);
    await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, doc]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$3),($2,$3)', [leaf, edit, doc]);
    const request = { kind: 'parse', document_id: doc, revision_id: revision, project_id: ancestor };
    await enqueueJob(actor, request);
    const stop = await startResearchWorker();
    try {
      const until = performance.now() + 15000;
      for (;;) {
        const summary = (await db.query("SELECT count(*)::int n,count(*) FILTER(WHERE status='succeeded')::int ok," +
          "count(*) FILTER (WHERE status NOT IN ('succeeded','running','queued'))::int errors FROM research_jobs")).rows[0];
        assert.equal(summary.errors, 0);
        assert.ok(summary.n <= 3);
        if (summary.ok === 3) break;
        assert.ok(performance.now() < until, 'expected all three source jobs to finish');
        await delay(25);
      }
    } finally { await stop(); }
    const evidence = (await db.query("SELECT COALESCE(j.payload->>'target',j.kind) target," +
      "j.xmin=a.xmin AS same_attempt,j.xmin=CASE WHEN j.kind='parse' THEN i.xmin ELSE e.xmin END AS same_publication," +
      "j.status='succeeded' AND a.status='succeeded' AND j.attempts=1 AND a.finished_at IS NOT NULL AS succeeded " +
      "FROM research_jobs j JOIN research_job_attempts a ON a.job_id=j.id AND a.attempt=j.attempts " +
      "JOIN document_indexes i ON i.revision_id=j.revision_id LEFT JOIN document_enrichments e ON e.revision_id=j.revision_id " +
      "AND e.target=j.payload->>'target' WHERE j.revision_id=$1 ORDER BY target", [revision])).rows;
    t.diagnostic(JSON.stringify(evidence));
    assert.deepEqual(evidence,['lexical','parse','structure'].map(target => ({ target, same_attempt: true, same_publication: true, succeeded: true })));
    assert.equal(digest(await readFile(path)), digest(text));
  } finally {
    try { await close?.(); }
    finally {
      try { if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
      finally { await admin.end(); await rm(root, { recursive: true, force: true }); }
    }
  }
});
