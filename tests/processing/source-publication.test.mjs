import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../domain/database.ts';
import { epubFixture, pdfFixture } from '../support/fixtures.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('durable TypeScript indexing cannot publish substituted bytes for an existing revision', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'publication-integrity-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  assert.ok(!process.env.DATA_DIR_FILE);
  Object.assign(process.env, { DATA_DIR:root, RUN_WORKER:'false', INDEX_ENRICHMENT_ENABLED:'true',
    FERAE_TEXT_PROCESSOR:'legacy', FERAE_EPUB_PROCESSOR:'legacy', FERAE_STRUCTURE_PROCESSOR:'legacy' });
  const { app, db, owner } = await fixture(t);
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const row = async (sql, ...args) => (await db.query(sql, args)).rows[0];
  async function run() {
    const stop = await startResearchWorker();
    try {
      const until = performance.now() + 15000;
      while (await row("SELECT 1 FROM research_jobs WHERE status IN ('queued','running') LIMIT 1")) {
        assert.ok(performance.now() < until, 'Unfinished work');
        await delay(40);
      }
    } finally { await stop(); }
  }
  async function upload(filename, original) {
    const form = new FormData();
    form.set('file', new Blob([original]), filename);
    const request = new Request('http://127.0.0.1/', { method:'POST',body:form });
    const response = await app.inject({ method:'POST', url:'/api/v1/documents',
      headers:{ ...owner,'content-type':request.headers.get('content-type') }, payload:Buffer.from(await request.arrayBuffer()) });
    assert.equal(response.statusCode, 201, response.body);
    const { revision_id, job_id, id } = response.json();
    assert.ok(job_id && revision_id);
    const file = await row('SELECT storage_path,hash FROM document_revisions WHERE id=$1',revision_id);
    assert.ok(file.storage_path.startsWith(root + sep));
    assert.equal(file.hash, hash(original));
    return { path:file.storage_path, revision_id, job_id, id };
  }
  async function attempt(id) {
    return row('SELECT status,error_code FROM research_jobs WHERE id=$1', id);
  }

  const pdf = pdfFixture();
  const epub = epubFixture();
  const altered = Buffer.from(epub);
  // Change a ZIP central directory timestamp without changing entry contents.
  const central = altered.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));
  assert.ok(central > 0);
  altered[central + 12] ^= 1;
  for (const [name, before, after] of [
    ['paper.md', Buffer.from('# Alpha\n\n中文 😀'), Buffer.from('# Bravo\n\n中文 😀')],
    ['curve.csv', Buffer.from('t,v\n1,0\n'), Buffer.from('t,v\n1,9\n')],
    ['source.tex', Buffer.from('Alpha 中文'), Buffer.from('Bravo 中文')],
    ['text.epub', epub, altered],
    ['file.pdf', pdf, Buffer.from(pdf.toString('latin1').replace('Gas turbine', 'Jet turbine'), 'latin1')],
  ]) {
    await t.test(name + ' rejects an equal-length replacement, then retries the restored file', async () => {
      assert.equal(before.length, after.length);
      assert.notEqual(hash(before), hash(after));
      const { path, job_id, revision_id } = await upload(name, before);
      await writeFile(path, after);
      await run();
      assert.deepEqual(await attempt(job_id), { status:'failed', error_code:'source_changed' });
      for (const table of ['document_indexes','document_enrichments','source_blocks']) {
        assert.equal(await row('SELECT 1 FROM ' + table + ' WHERE revision_id=$1', revision_id), undefined);
      }
      assert.equal(hash(await readFile(path)),hash(after));
      await writeFile(path, before);
      const retry = await app.inject({ method:'POST',url:'/api/v1/jobs/' + job_id + '/retry', headers:owner });
      assert.equal(retry.statusCode,200,retry.body);
      await run();
      assert.deepEqual(await attempt(job_id), { status:'succeeded',error_code:null });
      assert.ok((await row('SELECT block_count FROM document_indexes WHERE revision_id=$1',revision_id)).block_count > 0);
      assert.equal(await row("SELECT 1 FROM research_jobs WHERE revision_id=$1 AND status<>'succeeded'",revision_id),undefined);
    });
  }

  await t.test('a later structure rebuild cannot replace the last complete generation', async () => {
    const { path, revision_id, id } = await upload('stable.md', Buffer.from('# Alpha\n\nReading body.'));
    await run();
    const sql = "SELECT xmin::text AS generation,nodes,source_fingerprint FROM document_enrichments WHERE revision_id=$1 AND target='structure'";
    const original = await row(sql,revision_id);
    assert.ok(original?.nodes.length);
    await writeFile(path, Buffer.from('# Bravo\n\nReading body.'));
    const response = await app.inject({ method:'POST', url:'/api/v1/jobs',headers:owner,
      payload:{ kind:'index_enrichment', document_id:id,revision_id,payload:{ target:'structure' } } });
    assert.equal(response.statusCode,202,response.body);
    await run();
    assert.deepEqual(await attempt(response.json().id),{ status:'failed', error_code:'source_changed' });
    assert.deepEqual(await row(sql,revision_id),original);
  });
});
