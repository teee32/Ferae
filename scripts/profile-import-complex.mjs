// Standalone attribution only. Never part of the published throughput trial.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { diagnosticDocuments } from './profile-import-probes.mjs';

const { values } = parseArgs({options:{
  processors:{type:'string',default:'legacy'}, cpus:{type:'string'},
  heap:{type:'string',default:'256'}, output:{type:'string'}, child:{type:'boolean'},
}});
assert.ok(['legacy','rust'].includes(values.processors));
assert.match(values.cpus,/^\d+(?:[-,]\d+)*$/);
assert.match(values.heap,/^(?:192|256|384)$/);
requireDisposableDatabase();
assert.equal(process.env.FERAE_PRIVATE_PG,'1');
assert.equal(process.env.FERAE_INTEGRATION_TESTS,'1');
assert.equal(process.env.NODE_ENV,'test');
assert.ok(!process.env.DATABASE_URL_FILE);
const original = new URL(process.env.DATABASE_URL);
assert.ok(['127.0.0.1','localhost','[::1]'].includes(original.hostname) && !original.search);
const output = resolve(values.output);
const path = name => resolve(output,name+'.json');
const write = (name,data) => writeFile(path(name),JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'});
const hash = value => createHash('sha256').update(value).digest('hex');
const load = name => import(pathToFileURL(resolve('server',name+'.ts')).href);
const event = event => process.stdout.write(JSON.stringify({event})+'\n');

if (!values.child) {
  await mkdir(output,{mode:0o700}); // No recursive creation or reuse of a failed trial.
  const preload = fileURLToPath(new URL('./profile-import-stages.mjs',import.meta.url));
  const worker = resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/release/ferae-processing-worker');
  const driver = fileURLToPath(import.meta.url);
  execFileSync('taskset',['-c',values.cpus,process.execPath,'--max-old-space-size='+values.heap,
    '--import','tsx','--import',preload,driver,'--child','--processors',values.processors,
    '--cpus',values.cpus,'--output',output,'--heap',values.heap],{stdio:'inherit',env:{
    ...process.env,FERAE_PROFILE_OUTPUT:path('phases'),FERAE_BATCH_SLOTS:'1',
    FERAE_PROCESSING_SLOTS:'1',FERAE_PROCESSING_WORKER:worker,
  }});
  const phases = await readFile(path('phases'));
  const report = JSON.parse(phases);
  const checks = await readFile(path('checks'));
  assert.equal(report.fixture,'complex');
  assert.equal(report.driver_sha256,hash(await readFile(driver)));
  assert.equal(report.instrumentation_sha256,hash(await readFile(preload)));
  if (values.processors==='rust') assert.equal(report.worker_sha256,hash(await readFile(worker)));
  assert.equal(JSON.parse(checks).documents.length,2);
  await write('success',{sha:report.sha,driver_sha:report.driver_sha,processors:values.processors,
    phases_sha256:hash(phases),checks_sha256:hash(checks),worker_sha256:report.worker_sha256});
} else {
  assert.equal(process.env.FERAE_PROFILE_OUTPUT,path('phases'));
  assert.equal(typeof globalThis[Symbol.for('ferae.disposable.import.trace')],'function');
  await run();
}

async function run() {
  const schema = 'import_complex_'+randomUUID().replaceAll('-','');
  const admin = new pg.Client({connectionString:original.href});
  const data = await mkdtemp(resolve(tmpdir(),'import-complex-'));
  let created = false, stop, closeDatabase, closeWorker;
  try {
    await admin.connect();
    const { rows:[settings] } = await admin.query("SELECT current_setting('fsync') AS fsync, " +
      "current_setting('synchronous_commit') AS synchronous_commit, current_setting('server_version') AS version");
    assert.equal(settings.fsync,'on');
    assert.equal(settings.synchronous_commit,'on');
    await admin.query('CREATE SCHEMA '+schema);
    created = true;
    await admin.query('CREATE TABLE '+schema+'.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    const url = new URL(original);
    url.searchParams.set('options','-csearch_path='+schema+',public');
    Object.assign(process.env,{DATABASE_URL:url.href,DATA_DIR:data,FERAE_PROCESSING_ROOT:data,
      RUN_WORKER:'false',INDEX_ENRICHMENT_ENABLED:'true'});
    for (const module of ['FILE','TEXT','STRUCTURE','EPUB','PDF_TEXT']) {
      process.env['FERAE_'+module+'_PROCESSOR'] = values.processors;
    }
    const { db,migrate,closeDb } = await load('db');
    closeDatabase = closeDb;
    const uploads = await load('uploads/store');
    const {startResearchWorker} = await load('research/worker');
    closeWorker = (await load('processing/client')).closeProcessingWorker;
    await migrate();
    const user = {id:randomUUID(),workspace_id:randomUUID(),name:'Disposable diagnostics',role:'owner'};
    await db.query('INSERT INTO workspaces(id,name) VALUES($1,$2)',[user.workspace_id,user.name]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,'owner')",[user.id,user.workspace_id,user.name]);
    const documents = diagnosticDocuments();
    event('timing_started');
    for (const doc of documents) {
      const source = Buffer.from(doc.text);
      const digest = hash(source);
      const upload = await uploads.createUpload(user,{filename:doc.filename,byte_size:source.length,sha256:digest});
      await uploads.receiveChunk(user,upload.id,0,digest,Readable.from([source]));
      await uploads.completeUpload(user,upload.id);
      assert.equal(await uploads.processNextUpload(),true);
      const saved = await uploads.uploadDto(user,upload.id);
      assert.equal(saved.status,'completed');
      doc.revision = saved.result.revision_id;
      assert.ok(doc.revision);
    }
    stop = await startResearchWorker();
    const deadline = performance.now()+90000;
    for (;;) {
      const {rows} = await db.query('SELECT status,error_code FROM research_jobs');
      assert.ok(rows.every(row => ['queued','running','succeeded'].includes(row.status)),
        'Unexpected job state '+JSON.stringify(rows));
      if (rows.length===6 && rows.every(row => row.status==='succeeded')) break;
      assert.ok(performance.now()<deadline,'Jobs did not complete before the deadline');
      await delay(30);
    }
    await stop();
    stop = undefined;
    event('timing_finished');
    await globalThis[Symbol.for('ferae.disposable.import.queue')];
    // Match the scale driver: release upload reservations outside timing.
    await uploads.cleanupUploads();
    const results = [];
    for (const doc of documents) results.push(await check(db,doc));
    const { rows:[counts] } = await db.query("SELECT count(*)::int AS n," +
      "sum(reserved_bytes)::int AS reserved FROM upload_sessions WHERE status='completed'");
    assert.deepEqual(counts,{n:2,reserved:0});
    await write('checks',{settings,cpus:values.cpus,heap_mib:Number(values.heap),
      processing_slots:1,batch_slots:1,processors:values.processors,documents:results});
  } finally {
    try {
      await stop?.();
      await closeWorker?.();
      await closeDatabase?.();
    } finally {
      try { if (created) await admin.query('DROP SCHEMA '+schema+' CASCADE'); }
      finally { await admin.end(); await rm(data,{recursive:true,force:true}); }
    }
  }
}

// Reconstruct canonical source, identifiers and bindings outside the window.
// Use the target's TS reference for both arms, including file-backed Rust runs.
async function check(db,{text,filename,revision}) {
  const { parseSource } = await load('research/sources');
  const { blockId } = await load('research/text');
  const { markdownStructure,bindStructure } = await load('research/structure');
  const { rows:[record] } = await db.query('SELECT r.filename,r.hash,r.storage_path,i.block_count,i.fingerprint'+
    ' FROM document_revisions r JOIN document_indexes i ON i.revision_id=r.id WHERE r.id=$1',[revision]);
  assert.equal(record.filename,filename);
  assert.equal(record.hash,hash(text));
  assert.equal(hash(await readFile(record.storage_path)),record.hash);
  const chunks = parseSource(text,filename,'markdown');
  const blocks = chunks.map(block => ({...block,locator:{...block.locator,revision_id:revision}}));
  assert.equal(record.fingerprint,hash(JSON.stringify(blocks)));
  assert.equal(record.block_count,blocks.length);
  const { rows } = await db.query('SELECT b.id,b.ordinal,b.text,b.locator,b.content_hash,l.content_hash AS lexical_hash'+
    ' FROM source_blocks b LEFT JOIN source_lexical_indexes l ON l.block_id=b.id WHERE b.revision_id=$1 ORDER BY b.ordinal',[revision]);
  assert.equal(rows.length,blocks.length);
  for (const [i,row] of rows.entries()) {
    const block = blocks[i];
    assert.equal(row.id,blockId(revision,i,block.text));
    assert.equal(row.ordinal,i);
    assert.equal(row.text,block.text);
    assert.equal(row.content_hash,hash(block.text));
    assert.equal(row.lexical_hash,row.content_hash);
    assert.deepEqual(row.locator,JSON.parse(JSON.stringify(block.locator)));
  }
  const { rows:markers } = await db.query('SELECT target,source_fingerprint,block_count,nodes'+
    ' FROM document_enrichments WHERE revision_id=$1 ORDER BY target',[revision]);
  assert.deepEqual(markers.map(row => row.target),['lexical','structure']);
  for (const marker of markers) {
    assert.equal(marker.block_count,blocks.length);
    assert.equal(marker.source_fingerprint,record.fingerprint);
  }
  const ranges = markdownStructure(text,filename);
  const nodes = markers[1].nodes;
  assert.deepEqual(nodes,bindStructure(revision,ranges,rows));
  const maxSpans = Math.max(...nodes.filter(node => node.kind==='paragraph').map(node => node.block_spans.length));
  if (filename==='complex.md') {
    assert.ok(maxSpans>=3);
    assert.ok(blocks.length>256);
    for (const kind of ['table','code','list']) assert.ok(nodes.some(node => node.kind===kind));
  }
  return {filename,sha256:record.hash,bytes:Buffer.byteLength(text),utf16_units:text.length,
    blocks:rows.length,nodes:nodes.length,max_paragraph_spans:maxSpans,
    source_layout_sha256:hash(JSON.stringify(chunks)),structure_ranges_sha256:hash(JSON.stringify(ranges))};
}
