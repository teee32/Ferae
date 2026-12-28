import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import type { ResearchJob, WorkerContext } from '../../server/research/types.js';
import { parseSource } from '../../server/research/sources.js';
import { blockId, digest, normalizeSearch, tokenize } from '../../server/research/text.js';

test('enrichment: real migrations, immutable evidence, retrieval, races and API compatibility', { skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000 }, async t => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL!;
  const admin = new pg.Client({ connectionString: original }); await admin.connect();
  const schema = `enrichment_test_${randomUUID().replaceAll('-','')}`;
  await admin.query('BEGIN'); await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public'); await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`);
  await admin.query('COMMIT');
  const url = new URL(original); url.searchParams.set('options',`-csearch_path=${schema},public`); process.env.DATABASE_URL=url.href;
  const [{db,migrate,closeDb},{enqueueJob,enqueueParse},jobs,{runEnrichment,readStructure},{search},{saveBlocks},{createApp},{hashToken},{config}] = await Promise.all([
    import('../../server/db.js'),import('../../server/research/enqueue.js'),import('../../server/research/jobs.js'),import('../../server/research/enrichment.js'),
    import('../../server/research/search.js'),import('../../server/research/indexer.js'),import('../../server/app.js'),import('../../server/auth.js'),import('../../server/config.js'),
  ]);
  await migrate();
  const directory = await mkdtemp(join(tmpdir(),'ferae-enrichment-'));
  const workspace=randomUUID(), project=randomUUID();
  const alice={id:randomUUID(),workspace_id:workspace,name:'Alice',role:'member' as const};
  const bob={id:randomUUID(),workspace_id:workspace,name:'Bob',role:'member' as const};
  const app=await createApp({logger:false}); await app.ready();
  const token=randomBytes(32).toString('hex');
  const headers={cookie:`ferae_session=${token}`,origin:config.publicOrigin};
  const context=(job:ResearchJob, user=alice):WorkerContext=>({signal:new AbortController().signal,checkpoint:p=>jobs.checkpoint(job,p),assertActive:()=>jobs.assertWorkerActive(user,job)});
  async function seed(text:string, shared=true) {
    const id=randomUUID(), revision=randomUUID(), filename=`${id}.md`; const storage=join(directory,filename); await writeFile(storage,text);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,$4,'markdown')",[id,workspace,alice.id,filename]);
    await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status) VALUES($1,$2,$3,$4,'text/markdown',$5,$6,'ready')",[revision,id,digest(text),filename,storage,Buffer.byteLength(text)]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[id,revision]);
    if(shared) await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)',[project,id]);
    const parsed=parseSource(text,filename,'markdown').map(block=>({...block,locator:{...block.locator,revision_id:revision}}));
    for(const [ordinal,block] of parsed.entries()) await db.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version)
      VALUES($1,$2,$3,$4,$5,$6,to_tsvector('simple',$7),$8,$9,$10,'vibe-native-1')`,[blockId(revision,ordinal,block.text),id,revision,ordinal,block.text,normalizeSearch(block.text),tokenize(block.text).join(' '),block.heading,JSON.stringify(block.locator),digest(block.text)]);
    const fingerprint=digest(JSON.stringify(parsed));
    await db.query("INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count) VALUES($1,'vibe-native-1',$2,$3)",[revision,fingerprint,parsed.length]);
    return {id,revision,parsed,fingerprint};
  }
  async function queue(doc:{id:string;revision:string},target='lexical',user=alice,key?:string) {
    return enqueueJob(user,{kind:'index_enrichment',document_id:doc.id,revision_id:doc.revision,payload:{target},idempotency_key:key});
  }
  async function finish(expected:ResearchJob,user=alice) {
    const job=await jobs.claimJob(); assert.equal(job?.id,expected.id); const result=await runEnrichment(job!,context(job!,user)); await jobs.finishJob(job!,'succeeded',result); return result;
  }
  try {
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'fixture')",[workspace]);
    for(const user of [alice,bob]) await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)',[user.id,workspace,user.name,user.role]);
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'shared')",[project,workspace,alice.id]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')",[project,bob.id]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[randomUUID(),alice.id,hashToken(token)]);
    const doc=await seed('# Turbine\n\nBlade cooling protects turbine materials.\n\n## 叶片\n燃气轮机叶片冷却提高热效率。');
    const privateDoc=await seed('# Private\nSecretword cooling protects private turbine materials.',false);
    const originalBlocks=(await db.query('SELECT * FROM source_blocks WHERE revision_id=$1',[doc.revision])).rows;
    await t.test('new kind needs no credentials, replays idempotently and preserves original blocks',async()=>{
      const request=await queue(doc,'structure',alice,'structure-one'); assert.equal(request.status,'queued'); assert.equal(request.provider_id,null);
      assert.equal((await queue(doc,'structure',alice,'structure-one')).id,request.id);
      await finish(request);
      assert.deepEqual((await db.query('SELECT * FROM source_blocks WHERE revision_id=$1',[doc.revision])).rows,originalBlocks);
      const structure=await readStructure(alice,doc.id,doc.revision,0,1) as {status:string;items:unknown[];has_more:boolean};
      assert.equal(structure.status,'ready'); assert.equal(structure.items.length,1); assert.equal(structure.has_more,true);
      await assert.rejects(queue(doc,'structure',bob),/编辑/u);
      await assert.rejects(readStructure(bob,privateDoc.id,privateDoc.revision,0,10));
    });
    await t.test('English questions recover inflection matches; keywords stay unchanged; private hits stay private',async()=>{
      const question='How does blade cooling protect turbine materials?';
      assert.equal((await search(alice,{q:question,mode:'fulltext',document_id:doc.id})).length,0);
      await finish(await queue(doc)); await finish(await queue(privateDoc));
      assert.equal((await search(bob,{q:question,mode:'fulltext',query_mode:'question'}))[0]?.document_id,doc.id);
      assert.equal((await search(bob,{q:'secretword',mode:'fulltext',query_mode:'question'})).length,0);
      assert.equal((await search(alice,{q:'热效率',mode:'fulltext',query_mode:'question',document_id:doc.id}))[0]?.document_id,doc.id);
      assert.equal((await search(alice,{q:'unicorns galaxies',mode:'fulltext',query_mode:'question'})).length,0);
      assert.equal((await search(alice,{q:'the and how',mode:'fulltext',query_mode:'question'})).length,0);
      assert.equal((await search(alice,{q:question,mode:'fulltext',document_id:doc.id})).length,0);
    });
    await t.test('API validates modes and reports missing enhancement while retaining legacy retrieval',async()=>{
      await seed('# Other\nCooling evidence without an enhanced index.');
      const response=await app.inject({method:'GET',url:'/api/v1/search?query_mode=question&q=cooling',headers});
      assert.equal(response.statusCode,200,response.body); assert.equal(response.json().retrieval.degraded,true); assert.ok(response.json().items.length);
      assert.equal((await app.inject({method:'GET',url:'/api/v1/search?query_mode=bad&q=cooling',headers})).statusCode,400);
      assert.equal((await app.inject({method:'GET',url:`/api/v1/documents/${doc.id}/structure?limit=1`,headers})).json().status,'ready');
      const outline=(await app.inject({method:'GET',url:`/api/v1/documents/${doc.id}/structure?view=outline&offset=1&limit=1`,headers})).json();
      assert.equal(outline.items[0].title,'叶片'); assert.equal(outline.items[0].kind,'section'); assert.equal(outline.has_more,false);
    });
    await t.test('obsolete source, cancellation and lost attempt cannot publish',async()=>{
      const pending=await queue(doc); let job=(await jobs.claimJob())!; assert.equal(job.id,pending.id);
      await db.query("UPDATE document_indexes SET fingerprint='changed' WHERE revision_id=$1",[doc.revision]);
      await assert.rejects(runEnrichment(job,context(job)),/变化/u); await jobs.finishJob(job,'failed');
      await db.query('UPDATE document_indexes SET fingerprint=$2 WHERE revision_id=$1',[doc.revision,doc.fingerprint]);
      const next=await queue(doc); job=(await jobs.claimJob())!; assert.equal(job.id,next.id);
      await db.query("UPDATE research_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",[job.id]);
      const recovered=(await jobs.claimJob())!; assert.equal(recovered.id,job.id); assert.notEqual(recovered.lease_owner,job.lease_owner);
      await assert.rejects(runEnrichment(job,context(job)),/取消|租约/u);
      await jobs.finishJob(recovered,'succeeded',await runEnrichment(recovered,context(recovered)));
      await queue(doc); job=(await jobs.claimJob())!; await db.query("UPDATE research_jobs SET cancel_requested=true,status='cancelled' WHERE id=$1",[job.id]);
      await assert.rejects(runEnrichment(job,context(job)),/取消|租约/u);
    });
    await t.test('a lease expiring during publication rolls back both index data and its ready marker',async()=>{
      const fixture=await seed('# Lease\nPublication must finish inside its lease.');
      await queue(fixture); const job=(await jobs.claimJob())!;
      await db.query(`CREATE FUNCTION expire_enrichment_lease() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id='${job.id}';
        RETURN NEW; END $$`);
      await db.query('CREATE TRIGGER expire_lease AFTER INSERT ON document_enrichments FOR EACH ROW EXECUTE FUNCTION expire_enrichment_lease()');
      try {
        await assert.rejects(runEnrichment(job,context(job)),/租约/u);
        assert.equal((await db.query('SELECT 1 FROM document_enrichments WHERE revision_id=$1',[fixture.revision])).rowCount,0);
        assert.equal((await db.query('SELECT 1 FROM source_lexical_indexes l JOIN source_blocks b ON b.id=l.block_id WHERE b.revision_id=$1',[fixture.revision])).rowCount,0);
      } finally {
        await db.query('DROP TRIGGER expire_lease ON document_enrichments'); await db.query('DROP FUNCTION expire_enrichment_lease()');
        await jobs.finishJob(job,'cancelled');
      }
    });
    await t.test('permission revocation committed while publication waits on membership is respected',async()=>{
      await db.query("UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2",[project,bob.id]);
      await queue(doc,'lexical',bob); const job=(await jobs.claimJob())!;
      const blocker=await db.connect();
      try {
        await blocker.query('BEGIN');
        const { rows: [grant] } = await blocker.query<{ pid: number }>(
          "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2 RETURNING pg_backend_pid() AS pid", [project,bob.id]);
        const rejection=assert.rejects(runEnrichment(job,context(job,bob)),/权限/u);
        let waiting=false;
        try {
          for (let tries=0; tries<100; tries++) {
            // Use the lock holder to observe the other transaction. A third
            // connection need not be available in a small deployment.
            await blocker.query('SELECT pg_stat_clear_snapshot()');
            waiting=Boolean((await blocker.query('SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))',[grant.pid])).rowCount);
            if (waiting) break;
            await delay(20);
          }
        } finally {
          await blocker.query('COMMIT');
          await rejection;
        }
        assert.ok(waiting,'publisher reached the locked project membership before revocation committed');
      } finally {
        blocker.release(true);
        await jobs.finishJob(job,'failed',null);
      }
    });
    await t.test('fixed bilingual relevance corpus preserves or improves Recall@10 and nDCG@10',async()=>{
      const corpus=JSON.parse(await readFile(new URL('../fixtures/retrieval-relevance.json',import.meta.url),'utf8')) as {documents:{key:string;text:string}[];queries:{q:string;relevant:string[]}[]};
      const ids=new Map<string,string>();
      for(const entry of corpus.documents) {const fixture=await seed(entry.text); ids.set(entry.key,fixture.id); await finish(await queue(fixture));}
      const scores={keywords:{recall:0,ndcg:0},question:{recall:0,ndcg:0}};
      for(const query of corpus.queries) for(const mode of ['keywords','question'] as const) {
        const hits=await search(alice,{q:query.q,mode:'fulltext',query_mode:mode,document_ids:[...ids.values()],limit:10,annotations:false});
        const relevant=new Set(query.relevant.map(key=>ids.get(key)));
        if(!relevant.size) {assert.equal(hits.length,0); continue;}
        const ranked=[...new Set(hits.map(hit=>hit.document_id))];
        scores[mode].recall+=ranked.filter(id=>relevant.has(id)).length/relevant.size;
        scores[mode].ndcg+=ranked.reduce((sum,id,i)=>sum+(relevant.has(id)?1/Math.log2(i+2):0),0);
      }
      assert.ok(scores.question.recall>=scores.keywords.recall,JSON.stringify(scores));
      assert.ok(scores.question.ndcg>=scores.keywords.ndcg,JSON.stringify(scores));
      t.diagnostic(`Synthetic relevance totals over 15 answerable queries: ${JSON.stringify(scores)}`);
    });
    await t.test('successful parsing schedules independent enhancement tasks; disabling prevents claims',async()=>{
      const parseId=await enqueueParse(doc.id,doc.revision,alice.id); const job=(await jobs.claimJob())!; assert.equal(job.id,parseId);
      const next=doc.parsed.map(block=>({...block,heading:block.heading+' updated'}));
      await jobs.finishJob(job,'succeeded',await saveBlocks(job,next,[],context(job)));
      assert.equal(Number((await db.query("SELECT count(*) FROM research_jobs WHERE revision_id=$1 AND kind='index_enrichment' AND status='queued'",[doc.revision])).rows[0].count),2);
      process.env.INDEX_ENRICHMENT_ENABLED='false'; assert.equal(await jobs.claimJob(),null);
      await assert.rejects(queue(doc),/关闭/u); delete process.env.INDEX_ENRICHMENT_ENABLED;
      process.env.QUESTION_SEARCH_ENABLED='false';
      const response=await app.inject({method:'GET',url:'/api/v1/search?query_mode=question&q=cooling',headers});
      assert.equal(response.json().retrieval.reason,'disabled'); assert.ok(response.json().items.length);
      delete process.env.QUESTION_SEARCH_ENABLED;
    });
  } finally {
    delete process.env.INDEX_ENRICHMENT_ENABLED; delete process.env.QUESTION_SEARCH_ENABLED;
    await app.close(); await closeDb(); process.env.DATABASE_URL=original;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(directory,{recursive:true,force:true});
  }
});
