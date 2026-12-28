import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { test } from 'node:test';
import {
  diagnosticDocuments,exclusiveCreation,importQuery,observeReturn,transportMode,
} from '../../scripts/profile-import-probes.mjs';

test('claim, upload, reconciliation, interruption and reservation lock retain separate SQL labels', () => {
  const cases = [
    ['WITH head AS (SELECT id FROM research_jobs r FOR UPDATE OF r\n SKIP LOCKED LIMIT 1) UPDATE research_jobs j SET status=$1','claim',true],
    ['WITH preferred AS MATERIALIZED (SELECT id FROM research_jobs r), head AS (SELECT p.* FROM preferred p JOIN research_jobs r ON r.id=p.id FOR UPDATE OF r SKIP LOCKED), granted AS (UPDATE research_jobs j SET status=$1 RETURNING *) SELECT g.* FROM granted g','claim',true],
    ['SELECT * FROM upload_sessions FOR UPDATE SKIP LOCKED LIMIT 1','claim-upload',false],
    ["SELECT j.id FROM research_jobs j WHERE j.kind='parse' AND NOT EXISTS (SELECT 1 FROM document_indexes i WHERE i.revision_id=j.revision_id) FOR UPDATE OF j SKIP LOCKED LIMIT 1",'interrupt-probe',false],
    ['SELECT id FROM documents d FOR SHARE OF d,r,i SKIP LOCKED','reconcile',false],
    ['SELECT * FROM other_tasks FOR UPDATE SKIP LOCKED','other-skip-locked',false],
    ["SELECT pg_advisory_xact_lock(7631042,'research_jobs'::regclass::int), EXISTS(SELECT 1) AS deep",'claim-budget-lock',false],
    ['SELECT pg_advisory_xact_lock(99, 1)','advisory-lock',false],
    ['SELECT * FROM data FOR UPDATE','locked-read',false],
  ];
  for (const [sql,group,write] of cases) assert.deepEqual(importQuery(sql),{group,write});
});

test('PDF background rendering and temporary index cleanup cannot be attributed to the restart probe', () => {
  const cleanup = 'WITH terminal AS (SELECT j.id FROM research_jobs j WHERE EXISTS (' +
    'SELECT 1 FROM pdf_index_pages p WHERE p.job_id=j.id) ORDER BY j.updated_at LIMIT 100 FOR UPDATE OF j SKIP LOCKED) ' +
    'DELETE FROM pdf_index_pages p USING terminal WHERE p.job_id=terminal.id';
  const render = 'WITH candidate AS (SELECT id FROM pdf_render_requests FOR UPDATE SKIP LOCKED LIMIT 1) ' +
    "UPDATE pdf_render_requests q SET status='running' FROM candidate WHERE q.id=candidate.id RETURNING q.*";
  assert.deepEqual(importQuery(cleanup),{group:'pdf-staging-cleanup',write:true});
  assert.deepEqual(importQuery(render),{group:'pdf-render-claim',write:true});
  assert.equal(importQuery('SELECT id FROM research_jobs j FOR UPDATE OF j SKIP LOCKED').group,'other-skip-locked');
});

test('publication from pg_temp never becomes a temporary insert or second statement', () => {
  const cases = [
    ['CREATE TEMP TABLE IF NOT EXISTS processing_source_blocks (LIKE source_blocks)','staging-ddl'],
    ['INSERT INTO processing_source_blocks(id) SELECT $1','stage'],
    ['INSERT INTO pg_temp.processing_source_blocks(id) SELECT $1','stage'],
    ['INSERT INTO source_blocks(id) SELECT id FROM pg_temp.processing_source_blocks','publish-blocks'],
    ['INSERT INTO source_blocks(id) VALUES ($1)','publish-blocks'],
    ['INSERT INTO source_lexical_indexes AS l(id) SELECT id FROM source_blocks','lexical'],
    ['INSERT INTO document_enrichments(revision_id) VALUES ($1)','publish-enrichment'],
    ['WITH held AS (SELECT id FROM research_jobs FOR UPDATE) UPDATE research_jobs j SET lease_until=clock_timestamp()','lease-write'],
    ['WITH held AS (SELECT id FROM research_jobs FOR UPDATE) UPDATE research_jobs j SET progress=$1','checkpoint'],
    ['WITH finished AS (UPDATE research_jobs SET status=$1) UPDATE research_job_attempts a SET status=$1','finish-attempt'],
    ['DELETE FROM source_blocks WHERE revision_id=$1','other'],
  ];
  for (const [sql,group] of cases) assert.deepEqual(importQuery(sql),{group,write:true});
  assert.deepEqual(importQuery('COMMIT'),{group:'commit',write:false});
});

test('exclusive file flags distinguish a successful creation opportunity from overwrite or append', () => {
  for (const flags of ['wx','ax+','xw+',constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY]) {
    assert.equal(exclusiveCreation(flags),true);
  }
  for (const flags of ['r','w','a',undefined,constants.O_EXCL,constants.O_CREAT]) {
    assert.equal(exclusiveCreation(flags),false);
  }
});

test('forwarded async calls stop only once upon settlement and return the original promise', async () => {
  for (const fail of [false,true]) {
    const {promise,resolve,reject} = Promise.withResolvers();
    let stopped = 0;
    const result = observeReturn(() => { stopped++; },() => promise);
    assert.equal(result,promise);
    await Promise.resolve();
    assert.equal(stopped,0);
    if (fail) {
      reject(new Error('failed'));
      await assert.rejects(result,/failed/);
    } else {
      resolve(42);
      assert.equal(await result,42);
    }
    assert.equal(stopped,1);
  }
});

test('direct returns and synchronous exceptions preserve their semantics', () => {
  let stopped = 0;
  const stop = () => { stopped++; };
  assert.equal(observeReturn(stop,() => 5),5);
  assert.throws(() => observeReturn(stop,() => {throw new Error('sync');}),/sync/);
  assert.equal(observeReturn(undefined,() => 'off'),'off');
  assert.equal(stopped,2);
});

test('IPC and startup modes require explicit transport observations', () => {
  assert.equal(transportMode('start',{reused:false}),'initial');
  assert.equal(transportMode('start',{reused:true}),'reused');
  assert.equal(transportMode('prepare',{inline:true}),'inline');
  assert.equal(transportMode('ipc',{inline:false}),'file');
  assert.equal(transportMode('ipc',{files:1}),undefined);
  assert.equal(transportMode('start',{reused:'no'}),undefined);
  assert.equal(transportMode('consume',{inline:true}),undefined);
});

test('fixed diagnostic inputs straddle the pipe bound and require long, multi-block content', () => {
  const [small,large] = diagnosticDocuments();
  assert.deepEqual(diagnosticDocuments(),[small,large]);
  assert.ok(Buffer.byteLength(small.text,'utf16le')<1024**2);
  assert.ok(Buffer.byteLength(large.text,'utf16le')>1024**2);
  assert.ok(Buffer.byteLength(large.text)<8*1024**2);
  assert.ok(large.text.split('\n\n').some(p => p.length>4*1800));
  assert.ok(large.text.length>256*1801);
  assert.match(large.text,/中文|压力/);
  assert.match(large.text,/😀/u);
  assert.match(large.text,/\| --- \| ---: \|/);
});
