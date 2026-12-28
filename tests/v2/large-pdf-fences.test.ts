import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { pdfFixture } from './fixtures.mjs';
import { requireDisposableDatabase } from './disposable-database.mjs';

test('PDF cache publication fences and terminal staging cleanup', { skip: process.env.VIBE_INTEGRATION_TESTS !== '1', timeout: 60_000 }, async t => {
  requireDisposableDatabase();
  const originalUrl = process.env.DATABASE_URL; assert.ok(originalUrl, 'Explicit disposable DATABASE_URL required');
  const admin = new pg.Client({ connectionString: originalUrl }); await admin.connect();
  const schema = `pdf_fences_${randomUUID().replaceAll('-', '')}`;
  await admin.query('BEGIN'); await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public'); await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`); await admin.query('COMMIT');
  const url = new URL(originalUrl); url.searchParams.set('options', `-csearch_path=${schema},public`);
  const previous = { DATABASE_URL: originalUrl, DATA_DIR: process.env.DATA_DIR, PDF_SERVICE_URL: process.env.PDF_SERVICE_URL, PDF_SERVICE_TOKEN: process.env.PDF_SERVICE_TOKEN, PDF_SERVICE_TOKEN_FILE: process.env.PDF_SERVICE_TOKEN_FILE };
  const directory = await mkdtemp(join(tmpdir(), 'vibe-pdf-fences-'));
  process.env.DATABASE_URL = url.href; process.env.DATA_DIR = directory;
  const token = randomBytes(32).toString('base64url'); process.env.PDF_SERVICE_TOKEN = token; delete process.env.PDF_SERVICE_TOKEN_FILE;
  const { createPdfServer } = await import('../../deploy/pdf/service.mjs');
  const service = await createPdfServer({ token, dataDir: join(directory, 'sidecar'), minFreeBytes: 1 });
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve));
  process.env.PDF_SERVICE_URL = `http://127.0.0.1:${service.address().port}`;
  const [{ db, migrate, closeDb }, { preparePdfPage }, { cleanupPdfIndexStaging }, { runLargePdfParse }, { getRevision }] = await Promise.all([
    import('../../server/db.js'), import('../../server/pdf/render.js'), import('../../server/pdf/staging.js'), import('../../server/pdf/indexing.js'), import('../../server/research/parsers.js'),
  ]);
  await migrate();
  const workspace = randomUUID(); const user = { id: randomUUID(), workspace_id: workspace, name: 'PDF owner', role: 'owner' as const };
  const document = randomUUID(); const revision = randomUUID(); const bytes = pdfFixture(); const file = join(directory, 'source.pdf'); await writeFile(file, bytes);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'PDF fence tests')", [workspace]);
  await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [user.id, workspace, user.name, user.role]);
  await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'PDF fixture','pdf')", [document, workspace, user.id]);
  await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,$3,'source.pdf','application/pdf',$4,$5)", [revision, document, createHash('sha256').update(bytes).digest('hex'), file, bytes.length]);
  await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, revision]);

  async function waitForPublicationLock(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const waiting = (await db.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=7631013 AND NOT granted")).rowCount;
      if (waiting) return;
      await delay(20);
    }
    assert.fail('Page publication did not reach the held advisory lock');
  }
  try {
    await t.test('account revocation while waiting for cache lock prevents publication', async () => {
      const lock = await db.connect(); await lock.query('BEGIN'); await lock.query('SELECT pg_advisory_xact_lock(7631013)');
      const result = preparePdfPage(user, document, revision, 1);
      const rejected = assert.rejects(result, /停用/u);
      try { await waitForPublicationLock(); await db.query('UPDATE users SET active=false WHERE id=$1', [user.id]); }
      finally { await lock.query('COMMIT'); lock.release(); }
      await rejected;
      assert.equal((await db.query('SELECT count(*) FROM pdf_page_cache')).rows[0].count, '0');
      await db.query('UPDATE users SET active=true WHERE id=$1', [user.id]);
    });
    await t.test('a replaced rendering lease cannot publish after waiting for cache lock', async () => {
      const request = randomUUID(); const lease = randomUUID();
      await db.query("INSERT INTO pdf_render_requests(id,revision_id,user_id,page,status,lease_owner,lease_until) VALUES($1,$2,$3,1,'running',$4,now()+interval '1 minute')", [request, revision, user.id, lease]);
      const lock = await db.connect(); await lock.query('BEGIN'); await lock.query('SELECT pg_advisory_xact_lock(7631013)');
      const result = preparePdfPage(user, document, revision, 1, undefined, undefined, { requestId: request, leaseOwner: lease });
      const rejected = assert.rejects(result, /已失效/u);
      try { await waitForPublicationLock(); await db.query('UPDATE pdf_render_requests SET lease_owner=$2 WHERE id=$1', [request, randomUUID()]); }
      finally { await lock.query('COMMIT'); lock.release(); }
      await rejected;
      assert.equal((await db.query('SELECT count(*) FROM pdf_page_cache')).rows[0].count, '0');
    });
    await t.test('project membership is rechecked at publication and authorized readers still render', async () => {
      const reader = { ...user, id: randomUUID(), role: 'member' as const }; const project = randomUUID();
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'PDF reader','member')", [reader.id, workspace]);
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'Shared PDF','private')", [project, workspace, user.id]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, document]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [project, reader.id]);
      const lock = await db.connect(); await lock.query('BEGIN'); await lock.query('SELECT pg_advisory_xact_lock(7631013)');
      const result = preparePdfPage(reader, document, revision, 1);
      const rejected = assert.rejects(result, /权限已撤销/u);
      try { await waitForPublicationLock(); await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, reader.id]); }
      finally { await lock.query('COMMIT'); lock.release(); }
      await rejected;
      assert.equal((await db.query('SELECT count(*) FROM pdf_page_cache')).rows[0].count, '0');
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [project, reader.id]);
      assert.match((await preparePdfPage(reader, document, revision, 1)).text.text, /Gas turbine/u);
    });
    await t.test('index publication rechecks access after waiting for its job lock', async () => {
      const jobId = randomUUID(); const lease = randomUUID();
      await db.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,status,lease_owner,lease_until) VALUES($1,$2,$3,'parse',$4,$5,'running',$6,now()+interval '1 minute')", [jobId, user.id, workspace, document, revision, lease]);
      const job = (await db.query('SELECT * FROM research_jobs WHERE id=$1', [jobId])).rows[0];
      const lock = await db.connect(); const pid = (await lock.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      let locked = false;
      const result = runLargePdfParse(job, await getRevision(document, revision), {
        signal: new AbortController().signal,
        assertActive: async () => {},
        checkpoint: async () => { await lock.query('BEGIN'); await lock.query('SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE', [jobId]); locked = true; },
      });
      const rejected = assert.rejects(result, /停用/u);
      try {
        let waiting = false;
        for (let attempt = 0; attempt < 150; attempt++) {
          waiting = locked && Boolean((await db.query('SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))', [pid])).rowCount);
          if (waiting) break;
          await delay(20);
        }
        assert.ok(waiting, 'Index publisher did not wait for the held job row');
        await db.query('UPDATE users SET active=false WHERE id=$1', [user.id]);
      } finally { if (locked) await lock.query('COMMIT'); lock.release(); }
      await rejected;
      await assert.rejects(result, { code: 'pdf_access_revoked', statusCode: 403 });
      assert.equal((await db.query('SELECT count(*) FROM source_blocks WHERE revision_id=$1', [revision])).rows[0].count, '0');
      await db.query('UPDATE users SET active=true WHERE id=$1', [user.id]);
      await db.query("UPDATE research_jobs SET status='failed' WHERE id=$1", [jobId]);
      await cleanupPdfIndexStaging();
    });
    await t.test('terminal jobs release staging while queued and running jobs retain restart checkpoints', async () => {
      const ids = new Map<string, string>();
      for (const status of ['failed', 'cancelled', 'succeeded', 'queued', 'running']) {
        const job = randomUUID(); ids.set(status, job);
        await db.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,status) VALUES($1,$2,$3,'summary',$4,$5,$6)", [job, user.id, workspace, document, revision, status]);
        await db.query("INSERT INTO pdf_index_pages(job_id,revision_id,source_hash,engine_version,page,block_count,text_bytes,fingerprint) VALUES($1,$2,'hash','fixture',1,1,10,'page-hash')", [job, revision]);
        await db.query("INSERT INTO pdf_index_blocks(job_id,page,page_ordinal,id,ordinal,text,normalized_text,tokenized_text,heading,locator,content_hash) VALUES($1,1,0,$2,0,'source','source','source','page','{}','block-hash')", [job, randomUUID()]);
      }
      await cleanupPdfIndexStaging();
      const pages = (await db.query('SELECT job_id FROM pdf_index_pages ORDER BY job_id')).rows.map(row => row.job_id).sort();
      assert.deepEqual(pages, [ids.get('queued'), ids.get('running')].sort());
      assert.equal((await db.query('SELECT count(*) FROM pdf_index_blocks')).rows[0].count, '2');
      assert.equal((await db.query('SELECT count(*) FROM document_revisions')).rows[0].count, '1');
    });
  } finally {
    await closeDb(); await service.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(directory, { recursive: true, force: true });
  }
});
