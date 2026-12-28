import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

function twoPagePdf(): Buffer {
  const stream = (text: string) => `BT /F1 18 Tf 50 750 Td (${text}) Tj ET`;
  const one = stream('First page source evidence'); const two = stream('Second page source evidence');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${one.length} >>\nstream\n${one}\nendstream`, `<< /Length ${two.length} >>\nstream\n${two}\nendstream`];
  let result = '%PDF-1.4\n'; const offsets: number[] = [];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(result)); result += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(result);
  result += `xref\n0 8\n0000000000 65535 f \n${offsets.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(result);
}

test('large PDF service integration preserves private pages and resumes atomic indexing', { skip: process.env.VIBE_INTEGRATION_TESTS !== '1', timeout: 60_000 }, async t => {
  requireDisposableDatabase();
  const originalUrl = process.env.DATABASE_URL; assert.ok(originalUrl, 'Explicit disposable DATABASE_URL required');
  const admin = new pg.Client({ connectionString: originalUrl }); await admin.connect();
  const schema = `large_pdf_${randomUUID().replaceAll('-', '')}`;
  await admin.query('BEGIN');
  await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`); await admin.query('COMMIT');
  const url = new URL(originalUrl); url.searchParams.set('options', `-csearch_path=${schema},public`);
  const previous = { database: originalUrl, data: process.env.DATA_DIR, service: process.env.PDF_SERVICE_URL, token: process.env.PDF_SERVICE_TOKEN, tokenFile: process.env.PDF_SERVICE_TOKEN_FILE };
  const directory = await mkdtemp(join(tmpdir(), 'vibe-large-pdf-'));
  process.env.DATABASE_URL = url.href; process.env.DATA_DIR = directory;
  const token = randomBytes(32).toString('base64url'); process.env.PDF_SERVICE_TOKEN = token; delete process.env.PDF_SERVICE_TOKEN_FILE;
  const { createPdfServer } = await import('../../deploy/pdf/service.mjs');
  const service = await createPdfServer({ token, dataDir: join(directory, 'sidecar'), minFreeBytes: 1 });
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve));
  process.env.PDF_SERVICE_URL = `http://127.0.0.1:${service.address().port}`;
  const [{ db, migrate, closeDb }, { createApp }, { hashToken }, { config }, { preparePdfPage }, { getRevision }, { runLargePdfParse }, jobs] = await Promise.all([
    import('../../server/db.js'), import('../../server/app.js'), import('../../server/auth.js'), import('../../server/config.js'), import('../../server/pdf/render.js'), import('../../server/research/parsers.js'), import('../../server/pdf/indexing.js'), import('../../server/research/jobs.js'),
  ]);
  await migrate();
  const workspace = randomUUID(); const user = { id: randomUUID(), workspace_id: workspace, name: 'PDF Owner', role: 'owner' as const };
  const other = { id: randomUUID(), workspace_id: workspace, name: 'PDF Other', role: 'admin' as const };
  const document = randomUUID(); const revisionId = randomUUID(); const session = randomBytes(32).toString('base64url');
  const file = join(directory, 'original.pdf'); const bytes = twoPagePdf(); await writeFile(file, bytes);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'PDF tests')", [workspace]);
  for (const member of [user, other]) await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [member.id, workspace, member.name, member.role]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), user.id, hashToken(session)]);
  await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'PDF fixture','pdf')", [document, workspace, user.id]);
  await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,$3,'source.pdf','application/pdf',$4,$5)", [revisionId, document, createHash('sha256').update(bytes).digest('hex'), file, bytes.length]);
  await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, revisionId]);
  const app = await createApp({ logger: false }); await app.ready();
  const headers = { cookie: `vibe_session=${session}`, origin: config.publicOrigin };
  try {
    await t.test('real Poppler page products are private and bind the source revision', async () => {
      const page = await preparePdfPage(user, document, revisionId, 1);
      assert.match(page.text.text, /First page source evidence/u);
      assert.equal(page.text.page, 1); assert.ok(page.text.words.length);
      const response = await app.inject({ url: `/api/v1/documents/${document}/pdf/pages/1/text?revision_id=${revisionId}`, headers });
      assert.equal(response.statusCode, 200, response.body); assert.equal(response.json().revision_id, revisionId);
      assert.equal(response.headers['cache-control'], 'private, no-store');
      assert.equal((await app.inject({ url: `/api/v1/documents/${document}/pdf/pages/1/image?revision_id=${revisionId}` })).statusCode, 401);
      await assert.rejects(preparePdfPage(other, document, revisionId, 1), /not found/u);
      assert.ok(!response.body.includes(directory)); assert.ok(!response.body.includes(token));
    });
    await t.test('interrupted indexing resumes and publishes the complete stable source index', async () => {
      const id = randomUUID();
      await db.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id) VALUES($1,$2,$3,'parse',$4,$5)", [id, user.id, workspace, document, revisionId]);
      const job = await jobs.claimJob(); assert.ok(job); assert.equal(job.id, id);
      const revision = await getRevision(document, revisionId);
      await assert.rejects(runLargePdfParse(job, revision, { signal: new AbortController().signal, assertActive: () => jobs.heartbeat(job), checkpoint: async () => { throw new Error('simulate executor stop'); } }), /simulate executor stop/u);
      assert.equal((await db.query('SELECT count(*) FROM source_blocks WHERE revision_id=$1', [revisionId])).rows[0].count, '0');
      assert.equal((await db.query('SELECT count(*) FROM pdf_index_pages WHERE job_id=$1', [id])).rows[0].count, '1');
      const oldLease = job.lease_owner; job.lease_owner = randomUUID();
      await db.query('UPDATE research_jobs SET lease_owner=$2 WHERE id=$1', [id, job.lease_owner]);
      await assert.rejects(runLargePdfParse({ ...job, lease_owner: oldLease }, revision, { signal: new AbortController().signal, assertActive: async () => {}, checkpoint: async () => {} }), /租约/u);
      const result = await runLargePdfParse(job, revision, { signal: new AbortController().signal, assertActive: () => jobs.heartbeat(job), checkpoint: progress => jobs.checkpoint(job, progress) });
      assert.equal(result.block_count, 2);
      const blocks = (await db.query('SELECT id,locator,text FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [revisionId])).rows;
      assert.deepEqual(blocks.map(row => row.locator.page), [1, 2]); assert.ok(blocks.every(row => row.locator.revision_id === revisionId));
      assert.equal((await db.query('SELECT count(*) FROM pdf_index_pages WHERE job_id=$1', [id])).rows[0].count, '0');
      const again = await runLargePdfParse(job, revision, { signal: new AbortController().signal, assertActive: () => jobs.heartbeat(job), checkpoint: progress => jobs.checkpoint(job, progress) });
      assert.equal(result.fingerprint, again.fingerprint);
      assert.deepEqual((await db.query('SELECT id FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [revisionId])).rows.map(row => row.id), blocks.map(row => row.id));
    });
    await t.test('asynchronous page preparation returns before work and survives cache misses', async () => {
      const response = await app.inject({ method: 'POST', url: `/api/v1/documents/${document}/pdf/pages/2/prepare?revision_id=${revisionId}`, headers });
      assert.equal(response.statusCode, 202, response.body);
      let state;
      for (let n = 0; n < 30; n++) { state = await app.inject({ url: `/api/v1/documents/${document}/pdf/pages/2?revision_id=${revisionId}`, headers }); if (state.json().status === 'ready') break; await delay(150); }
      assert.equal(state?.json().status, 'ready', state?.body);
      await db.query('UPDATE users SET active=false WHERE id=$1', [user.id]);
      await assert.rejects(preparePdfPage(user, document, revisionId, 1), /停用/u);
    });
  } finally {
    await app.close(); await closeDb(); await service.stop();
    process.env.DATABASE_URL = previous.database;
    for (const [key, value] of [['DATA_DIR', previous.data], ['PDF_SERVICE_URL', previous.service], ['PDF_SERVICE_TOKEN', previous.token], ['PDF_SERVICE_TOKEN_FILE', previous.tokenFile]]) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(directory, { recursive: true, force: true });
  }
});
