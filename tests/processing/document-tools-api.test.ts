import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { strToU8, zipSync } from 'fflate';
import { digest } from '../../server/research/text.js';
import { pdfFixture } from '../support/fixtures.mjs';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('document tools: immutable Office PDF indexing and authorized page-image answers', { skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000 }, async t => {
  requireDisposableDatabase();
  const originalUrl = process.env.DATABASE_URL;
  assert.ok(originalUrl, 'An explicit disposable DATABASE_URL is required');
  const admin = new pg.Client({ connectionString: originalUrl }); await admin.connect();
  const schema = 'document_tools_' + randomUUID().replaceAll('-', '');
  await admin.query('BEGIN');
  try {
    await admin.query('SELECT pg_advisory_xact_lock(7631001)');
    await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query('COMMIT');
  } catch (error) { await admin.query('ROLLBACK'); await admin.end(); throw error; }
  const url = new URL(originalUrl); url.searchParams.set('options', `-csearch_path=${schema},public`); process.env.DATABASE_URL = url.href;
  const directory = await mkdtemp(join(tmpdir(), 'ferae-document-api-'));
  const previousData = process.env.DATA_DIR; process.env.DATA_DIR = directory;
  const previousOrigins = process.env.MODEL_ALLOWED_ORIGINS;
  let calls = 0; let sentImages = false; let invalidCitation = false;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    calls++; const input = JSON.parse(Buffer.concat(chunks).toString());
    sentImages = JSON.stringify(input.messages).includes('data:image/png;base64,');
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ id: 'page-fixture', model: 'fixture', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ answer: 'Page explains gas turbine research.', cited_pages: [invalidCitation ? 99 : 1] }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 10 } }));
  });
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(model.address() as { port: number }).port}`; process.env.MODEL_ALLOWED_ORIGINS = origin;
  const [{ db, migrate, closeDb }, { createApp }, { hashToken }, { config }, { sealExecutionKey }, { setModelCapabilities }, { readPages }, { runParse }, jobs, { enqueueParse }] = await Promise.all([
    import('../../server/db.js'), import('../../server/app.js'), import('../../server/auth.js'), import('../../server/config.js'), import('../../server/credentials/store.js'), import('../../server/credentials/model-capabilities.js'), import('../../server/tools/vision.js'), import('../../server/research/indexer.js'), import('../../server/research/jobs.js'), import('../../server/research/enqueue.js'),
  ]);
  const workspace = randomUUID(); const alice = { id: randomUUID(), workspace_id: workspace, role: 'owner' as const, name: 'Tool Alice' }; const bob = { id: randomUUID(), workspace_id: workspace, role: 'member' as const, name: 'Tool Bob' };
  const document = randomUUID(), source = randomUUID(), pdf = randomUUID(), vault = randomUUID(), provider = randomUUID(), providerRevision = randomUUID(), grant = randomUUID();
  const token = randomBytes(32).toString('base64url'); const file = join(directory, 'page.pdf'); const bytes = pdfFixture(); await writeFile(file, bytes);
  const office = zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Gas turbine research</w:t></w:r></w:p></w:body></w:document>'),
  });
  const original = join(directory, 'input.docx');
  await writeFile(original, office);
  assert.notEqual(digest(office), digest(bytes));
  await migrate(); const app = await createApp({ logger: false }); await app.ready();
  try {
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Tool fixture')", [workspace]);
    for (const user of [alice, bob]) await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [user.id, workspace, user.name, user.role]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), alice.id, hashToken(token)]);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Office fixture','office')", [document, workspace, alice.id]);
    for (const [revision, content, name, mime, path] of [
      [source, office, 'input.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', original],
      [pdf, bytes, 'derived.pdf', 'application/pdf', file],
    ] as const) {
      await db.query('INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [revision, document, digest(content), name, mime, path, content.length]);
    }
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, source]);
    await db.query("INSERT INTO document_derivatives(source_revision_id,kind,revision_id) VALUES($1,'office_pdf',$2)", [source, pdf]);
    await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'fixture','personal')", [vault, workspace, alice.id]);
    await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'fixture','personal')", [provider, workspace, alice.id, vault]);
    await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,'openai',$3,'fixture','chat','{}')", [providerRevision, provider, origin + '/v1']);
    await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, providerRevision]);
    await db.query("INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key) VALUES($1,$2,$3,$4,'full',$5)", [grant, provider, providerRevision, alice.id, JSON.stringify(sealExecutionKey('fixture-only', grant))]);

    await t.test('a same-size replacement of the Office derivative publishes no index', async () => {
      const changed = Buffer.from(bytes.toString('latin1').replace('Gas turbine', 'Jet turbine'), 'latin1');
      assert.equal(changed.length, bytes.length);
      assert.notEqual(digest(changed), digest(bytes));
      const id = await enqueueParse(document, source, alice.id);
      const job = await jobs.claimJob();
      assert.ok(job);
      assert.equal(job.id, id);
      try {
        await writeFile(file, changed);
        await assert.rejects(runParse(job, {
          signal: new AbortController().signal,
          checkpoint: progress => jobs.checkpoint(job, progress),
          assertActive: async () => { await jobs.heartbeat(job); await jobs.assertJobAccess(alice, job); },
        }), { code: 'source_changed' });
        await jobs.finishJob(job, 'failed', null, 'source_changed');
        assert.equal((await db.query('SELECT id FROM source_blocks WHERE document_id=$1', [document])).rowCount, 0);
        assert.equal((await db.query('SELECT revision_id FROM document_indexes WHERE revision_id IN ($1,$2)', [source, pdf])).rowCount, 0);
        assert.equal((await db.query('SELECT current_revision_id FROM documents WHERE id=$1', [document])).rows[0].current_revision_id, source);
      } finally { await writeFile(file, bytes); }
    });
    await t.test('Office indexing keeps the original current revision and points blocks at the immutable PDF', async () => {
      const id = await enqueueParse(document, source, alice.id); const job = await jobs.claimJob(); assert.equal(job?.id, id); assert.ok(job);
      const result = await runParse(job, { signal: new AbortController().signal, checkpoint: progress => jobs.checkpoint(job, progress), assertActive: async () => { await jobs.heartbeat(job); await jobs.assertJobAccess(alice, job); } });
      await jobs.finishJob(job, 'succeeded', result);
      const blocks = (await db.query('SELECT revision_id,locator FROM source_blocks WHERE document_id=$1', [document])).rows;
      assert.ok(blocks.length); assert.ok(blocks.every(block => block.revision_id === source && block.locator.revision_id === pdf));
      assert.equal((await db.query('SELECT current_revision_id FROM documents WHERE id=$1', [document])).rows[0].current_revision_id, source);
      const response = await app.inject({ url: `/api/v1/documents/${document}/derived?revision_id=${source}`, headers: { cookie: `ferae_session=${token}`, origin: config.publicOrigin } });
      assert.equal(response.statusCode, 200); assert.equal(response.json().pdf_revision_id, pdf);
      assert.equal((await app.inject({ url: `/api/v1/documents/${document}/derived?revision_id=${source}` })).statusCode, 401);
    });
    const input = { revision_id: source, provider_id: provider, pages: [1], question: 'Explain this page.' };
    await t.test('unknown vision capability and inaccessible documents never reach the model', async () => {
      await assert.rejects(readPages(alice, document, input, 'unknown', new AbortController().signal), /视觉能力/);
      await assert.rejects(readPages(bob, document, input, 'denied', new AbortController().signal)); assert.equal(calls, 0);
    });
    await t.test('page-image answers retain their original source relationship and duplicate keys do not bill twice', async () => {
      await setModelCapabilities(alice, provider, { vision: true, context_window: 32000, max_output_tokens: 4096 });
      const result = await readPages(alice, document, input, 'once', new AbortController().signal);
      assert.equal(sentImages, true); assert.equal(calls, 1);
      const citations = result.citations as { revision_id: string; locator: { revision_id: string; page: number } }[];
      assert.equal(citations[0]?.revision_id, source); assert.equal(citations[0]?.locator.revision_id, pdf); assert.equal(citations[0]?.locator.page, 1);
      assert.equal((await readPages(alice, document, input, 'once', new AbortController().signal)).id, result.id); assert.equal(calls, 1);
      await assert.rejects(readPages(alice, document, { ...input, question: 'Different' }, 'once', new AbortController().signal), /同一请求/); assert.equal(calls, 1);
      invalidCitation = true;
      await assert.rejects(readPages(alice, document, input, 'bad-citation', new AbortController().signal), /未提供/);
      assert.equal((await db.query("SELECT count(*) FROM visual_readings WHERE status='succeeded'")).rows[0].count, '1');
    });
  } finally {
    await app.close(); await closeDb(); await new Promise<void>(resolve => model.close(() => resolve()));
    process.env.DATABASE_URL = originalUrl;
    if (previousData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previousData;
    if (previousOrigins === undefined) delete process.env.MODEL_ALLOWED_ORIGINS; else process.env.MODEL_ALLOWED_ORIGINS = previousOrigins;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(directory, { recursive: true, force: true });
  }
});
