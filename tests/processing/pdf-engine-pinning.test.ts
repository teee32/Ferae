import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import type { ResearchJob, Revision, WorkerContext } from '../../server/research/types.js';

test('PDF retries retain first source/build/page-count before any page and after staging cleanup',{skip:process.env.FERAE_INTEGRATION_TESTS!=='1',timeout:60000},async t=>{
  requireDisposableDatabase();
  const names=['DATABASE_URL','PDF_SERVICE_URL','PDF_SERVICE_TOKEN','PDF_SERVICE_TOKEN_FILE','FERAE_PDF_TEXT_PROCESSOR'];const saved=Object.fromEntries(names.map(key=>[key,process.env[key]]));
  const admin=new pg.Client({connectionString:saved.DATABASE_URL});await admin.connect();
  const schema=`pdf_pin_${randomUUID().replaceAll('-','')}`;
  await admin.query('BEGIN');await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');await admin.query(`CREATE SCHEMA ${schema}`);await admin.query('COMMIT');
  const url=new URL(saved.DATABASE_URL!);url.searchParams.set('options',`-csearch_path=${schema},public`);url.searchParams.set('application_name',schema);process.env.DATABASE_URL=url.href;
  let build='build-a';let pages=2;let busy=true;let pageRequests=0;
  const server=createServer((request,response)=>{
    if(request.url==='/sources/source-1'){response.setHeader('Content-Type','application/json');response.end(JSON.stringify({source_id:'source-1',engine_version:'22.12.0',engine_build_id:build,pages}));return;}
    const page=request.url?.match(/^\/sources\/source-1\/pages\/(\d+)\/text$/u);
    if(page){pageRequests++;if(busy){response.writeHead(503,{'Retry-After':'2'});response.end();return;}
      response.writeHead(200,{'Content-Type':'application/xml','X-PDF-Engine-Version':'22.12.0','X-PDF-Engine-Build-Id':build});
      response.end(`<doc><page width="100" height="100"><flow><block><line><word xMin="10" yMin="10" xMax="50" yMax="20">page ${page[1]}</word></line></block></flow></page></doc>`);return;
    }
    response.writeHead(404);response.end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  process.env.PDF_SERVICE_URL=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;process.env.PDF_SERVICE_TOKEN='test-pdf-pin-token-at-least-24-characters';delete process.env.PDF_SERVICE_TOKEN_FILE;process.env.FERAE_PDF_TEXT_PROCESSOR='legacy';
  const [{db,migrate,closeDb},{runLargePdfParse,pinPdfSource},{cleanupPdfIndexStaging}]=await Promise.all([import('../../server/db.js'),import('../../server/pdf/indexing.js'),import('../../server/pdf/staging.js')]);
  const workspace=randomUUID(),owner=randomUUID(),document=randomUUID(),revisionId=randomUUID();
  const revision:Revision={id:revisionId,document_id:document,hash:'a'.repeat(64),filename:'source.pdf',mime:'application/pdf',storage_path:'/unused-managed-fixture',byte_size:'100',parse_status:'queued',format:'pdf',current_revision_id:revisionId};
  const context=(interrupt=false):WorkerContext=>({signal:new AbortController().signal,assertActive:async()=>{},checkpoint:async()=>{if(interrupt)throw new Error('simulated restart');}});
  async function job():Promise<ResearchJob>{
    await db.query("UPDATE research_jobs SET status='failed' WHERE revision_id=$1 AND kind='parse' AND status='running'",[revisionId]);
    return (await db.query<ResearchJob>("INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,status,attempts,lease_owner,lease_until) VALUES($1,$2,$3,'parse',$4,$5,'running',1,$6,clock_timestamp()+interval '90 seconds') RETURNING *",[randomUUID(),owner,workspace,document,revisionId,randomUUID()])).rows[0]!;
  }
  async function resume(prior:ResearchJob):Promise<ResearchJob>{return(await db.query<ResearchJob>("UPDATE research_jobs SET status='running',attempts=attempts+1,lease_owner=$2,lease_until=clock_timestamp()+interval '90 seconds' WHERE id=$1 RETURNING *",[prior.id,randomUUID()])).rows[0]!;}
  const pin=async(id:string)=>(await db.query('SELECT pdf_processing_source FROM research_jobs WHERE id=$1',[id])).rows[0].pdf_processing_source;
  const staged=async(id:string)=>(await db.query('SELECT * FROM pdf_index_pages WHERE job_id=$1 ORDER BY page',[id])).rows;
  async function waitingForLock(){for(let i=0;i<100;i++){if((await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",[schema])).rowCount)return;await delay(20);}throw new Error('PDF attempt did not reach its publication lock');}
  try{
    await migrate();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'PDF pin tests')",[workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'PDF owner','member')",[owner,workspace]);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Pinned PDF','pdf')",[document,workspace,owner]);
    await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,$3,'source.pdf','application/pdf',$4,100)",[revisionId,document,revision.hash,revision.storage_path]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[document,revisionId]);
    await db.query("INSERT INTO pdf_source_cache(revision_id,source_hash,source_id,engine_version,page_count) VALUES($1,$2,'source-1','22.12.0@build-a',2)",[revisionId,revision.hash]);
    await t.test('first page failure still pins the original build across a new lease',async()=>{
      let attempt=await job();await assert.rejects(runLargePdfParse(attempt,revision,context()),{code:'pdf_service_busy',statusCode:503});
      assert.deepEqual(await staged(attempt.id),[]);assert.equal((await pin(attempt.id)).engine_version,'22.12.0@build-a');
      const count=pageRequests;build='build-b';busy=false;attempt=await resume(attempt);
      await assert.rejects(runLargePdfParse(attempt,revision,context()),{code:'pdf_engine_changed',statusCode:409});
      assert.equal(pageRequests,count,'Changed builds fail before requesting any page');assert.equal((await pin(attempt.id)).page_count,2);
    });
    await t.test('incompatible retry preserves staged pages and the pin survives terminal cleanup',async()=>{
      build='build-a';let attempt=await job();await assert.rejects(runLargePdfParse(attempt,revision,context(true)),/simulated restart/u);
      const before=await staged(attempt.id);assert.equal(before.length,1);
      build='build-b';attempt=await resume(attempt);await assert.rejects(runLargePdfParse(attempt,revision,context()),{code:'pdf_engine_changed'});assert.deepEqual(await staged(attempt.id),before);
      build='build-a';pages=3;attempt=await resume(attempt);await assert.rejects(runLargePdfParse(attempt,revision,context()),{code:'pdf_engine_changed'});assert.deepEqual(await staged(attempt.id),before);pages=2;
      await assert.rejects(pinPdfSource(attempt,{...revision,hash:'b'.repeat(64)},{source_id:'source-1',engine_version:'22.12.0@build-a',engine_build_id:'build-a',page_count:2}),{code:'pdf_engine_changed'});
      await db.query("UPDATE research_jobs SET status='failed' WHERE id=$1",[attempt.id]);await cleanupPdfIndexStaging();assert.deepEqual(await staged(attempt.id),[]);
      build='build-b';attempt=await resume(attempt);await assert.rejects(runLargePdfParse(attempt,revision,context()),{code:'pdf_engine_changed'});assert.equal((await pin(attempt.id)).engine_version,'22.12.0@build-a');
      build='build-a';attempt=await resume(attempt);assert.equal((await runLargePdfParse(attempt,revision,context())).block_count,2);
    });
    await t.test('pre-migration partial jobs are rejected without deleting their staging',async()=>{
      const attempt=await job();await db.query("INSERT INTO pdf_index_pages(job_id,revision_id,source_hash,engine_version,page,block_count,text_bytes,fingerprint) VALUES($1,$2,$3,'22.12.0@old-build',1,0,2,'old-page')",[attempt.id,revisionId,revision.hash]);
      const before=await staged(attempt.id);build='build-b';await assert.rejects(runLargePdfParse(attempt,revision,context()),{code:'pdf_engine_changed'});
      assert.deepEqual(await staged(attempt.id),before);assert.equal(await pin(attempt.id),null);
    });
    await t.test('a separate explicit job may adopt the new build; stale leases cannot pin',async()=>{
      const evidence=(await db.query('SELECT * FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal',[revisionId])).rows;
      const priorIndex=(await db.query('SELECT fingerprint FROM document_indexes WHERE revision_id=$1',[revisionId])).rows[0].fingerprint;
      const attempt=await job();const result=await runLargePdfParse(attempt,revision,context());assert.equal(result.block_count,2);assert.equal((await pin(attempt.id)).engine_version,'22.12.0@build-b');
      assert.equal(result.fingerprint,priorIndex,'Changing only the component build cannot change an identical evidence fingerprint');
      assert.deepEqual((await db.query('SELECT * FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal',[revisionId])).rows,evidence,'Identical reparse must not delete/recreate existing evidence rows');
      const stale={...attempt,lease_owner:randomUUID()};await assert.rejects(pinPdfSource(stale,revision,{source_id:'source-1',engine_version:'22.12.0@build-b',page_count:2}),{code:'job_cancelled'});
    });
    await t.test('a lease expiring while its job row is locked cannot write a durable source pin',async()=>{
      const attempt=await job();
      await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1",[attempt.id]);
      const blocker=await db.connect();await blocker.query('BEGIN');await blocker.query('SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE',[attempt.id]);
      const pending=pinPdfSource(attempt,revision,{source_id:'source-1',engine_version:'22.12.0@build-b',page_count:2}).then(()=>null,error=>error as {code:string});
      try{
        await waitingForLock();await blocker.query('SELECT pg_sleep(1.1)');await blocker.query('COMMIT');
        assert.equal((await pending)?.code,'job_cancelled');assert.equal(await pin(attempt.id),null);
      }finally{await blocker.query('ROLLBACK');blocker.release();await pending;}
    });
    await t.test('publication waiting beyond lease expiry preserves the prior complete evidence',async()=>{
      const attempt=await job();const before=(await db.query('SELECT * FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal',[revisionId])).rows;
      const priorIndex=(await db.query('SELECT * FROM document_indexes WHERE revision_id=$1',[revisionId])).rows;
      const blocker=await db.connect();let locked!:()=>void;const acquired=new Promise<void>(resolve=>{locked=resolve;});
      const active:WorkerContext={...context(),checkpoint:async progress=>{
        if(progress.page!==2)return;
        await blocker.query('BEGIN');await blocker.query('SELECT id FROM document_revisions WHERE id=$1 FOR UPDATE',[revisionId]);
        await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1",[attempt.id]);locked();
      }};
      const pending=runLargePdfParse(attempt,revision,active).then(()=>null,error=>error as {code:string});
      try{
        await acquired;await waitingForLock();await blocker.query('SELECT pg_sleep(1.1)');await blocker.query('COMMIT');
        assert.equal((await pending)?.code,'job_cancelled');
        assert.deepEqual((await db.query('SELECT * FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal',[revisionId])).rows,before);
        assert.deepEqual((await db.query('SELECT * FROM document_indexes WHERE revision_id=$1',[revisionId])).rows,priorIndex);
        assert.equal((await staged(attempt.id)).length,2,'Unpublished restart checkpoints remain available');
      }finally{await blocker.query('ROLLBACK');blocker.release();await pending;}
    });
    await t.test('a project editor demoted while PDF publication waits can still read but cannot replace the shared index', async () => {
      const editor = { id: randomUUID(), workspace_id: workspace, name: 'Editor', role: 'member' as const };
      const project = randomUUID();
      await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [editor.id, workspace, editor.name, editor.role]);
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Shared PDF')", [project, workspace, owner]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor.id]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, document]);
      const previous = await job();
      const attempt = (await db.query<ResearchJob>('UPDATE research_jobs SET user_id=$1 WHERE id=$2 RETURNING *', [editor.id, previous.id])).rows[0]!;
      const { assertJobAccess, heartbeat } = await import('../../server/research/jobs.js');
      const { getDocument } = await import('../../server/access.js');
      const active: WorkerContext = { ...context(), assertActive: async () => {
        await heartbeat(attempt);
        await assertJobAccess(editor, attempt);
      } };
      await active.assertActive();
      const before = (await db.query('SELECT * FROM document_indexes WHERE revision_id=$1', [revisionId])).rows;
      const blocker = await db.connect();
      await blocker.query('BEGIN');
      await blocker.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, editor.id]);
      const pending = runLargePdfParse(attempt, revision, active).then(() => null, error => error as {code: string});
      try {
        await waitingForLock();
        await blocker.query('COMMIT');
        const failure = await pending;
        assert.equal((await getDocument(editor, document)).can_reparse, false);
        assert.equal(failure?.code, 'DOCUMENT_READ_ONLY');
        assert.deepEqual((await db.query('SELECT * FROM document_indexes WHERE revision_id=$1', [revisionId])).rows, before);
        assert.equal((await staged(attempt.id)).length, 2);
      } finally { await blocker.query('ROLLBACK'); blocker.release(); await pending; }
      await db.query("UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2", [project, editor.id]);
      assert.equal((await runLargePdfParse(attempt, revision, active)).block_count, 2);
      assert.equal((await staged(attempt.id)).length, 0);
    });
  }finally{
    await closeDb();await new Promise<void>(resolve=>server.close(()=>resolve()));
    for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();
  }
});
