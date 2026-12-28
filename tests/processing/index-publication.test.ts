import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import type { ParsedBlock, ResearchJob, WorkerContext } from '../../server/research/types.js';

test('batched source publication is atomic, permission fenced and preserves unchanged evidence', { skip:process.env.FERAE_INTEGRATION_TESTS!=='1',timeout:60000 }, async t=>{
  requireDisposableDatabase();
  const original=process.env.DATABASE_URL!;
  const admin=new pg.Client({connectionString:original});await admin.connect();
  const schema=`publication_${randomUUID().replaceAll('-','')}`;
  await admin.query('BEGIN');await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`);await admin.query('COMMIT');
  const url=new URL(original);url.searchParams.set('options',`-csearch_path=${schema},public`);process.env.DATABASE_URL=url.href;
  const [{db,migrate,closeDb},{saveBlocks},{blockId,digest}]=await Promise.all([import('../../server/db.js'),import('../../server/research/indexer.js'),import('../../server/research/text.js')]);
  const owner=randomUUID(),editor=randomUUID(),workspace=randomUUID(),project=randomUUID(),document=randomUUID(),revision=randomUUID();
  const context=(controller=new AbortController()):WorkerContext=>({signal:controller.signal,assertActive:async()=>{},checkpoint:async()=>{}});
  const blocks=(count:number,prefix:string):ParsedBlock[]=>Array.from({length:count},(_,ordinal)=>({
    text:`${prefix} 第 ${ordinal} 节 😀 repeated words\r\n中文内容`,heading:`章节 ${ordinal}`,
    locator:{type:'markdown',revision_id:revision,start:ordinal*100,end:ordinal*100+50,start_line:ordinal*3+1,end_line:ordinal*3+2,quote:`${prefix} 第 ${ordinal} 节 😀`},
  }));
  async function job(user=owner):Promise<ResearchJob> {
    await db.query("UPDATE research_jobs SET status='succeeded' WHERE revision_id=$1 AND kind='parse' AND status='running'",[revision]);
    return (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,status,lease_owner,lease_until)
      VALUES($1,$2,$3,'parse',$4,$5,'running',$6,clock_timestamp()+interval '60 seconds') RETURNING *`,[randomUUID(),user,workspace,document,revision,randomUUID()])).rows[0]!;
  }
  async function snapshot() {
    return {
      blocks:(await db.query('SELECT * FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal',[revision])).rows,
      index:(await db.query('SELECT * FROM document_indexes WHERE revision_id=$1',[revision])).rows,
      embeddings:(await db.query('SELECT e.* FROM source_embeddings e JOIN source_blocks b ON b.id=e.block_id WHERE b.revision_id=$1 ORDER BY e.block_id',[revision])).rows,
      completion:(await db.query('SELECT * FROM document_embedding_indexes WHERE revision_id=$1',[revision])).rows,
      lexical:(await db.query('SELECT l.* FROM source_lexical_indexes l JOIN source_blocks b ON b.id=l.block_id WHERE b.revision_id=$1 ORDER BY l.block_id',[revision])).rows,
      revision:(await db.query('SELECT parse_status,error FROM document_revisions WHERE id=$1',[revision])).rows,
    };
  }
  try {
    await migrate();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'index publication tests')",[workspace]);
    for(const id of [owner,editor]) await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Publisher','member')",[id,workspace]);
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'Publication','private')",[project,workspace,owner]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')",[project,editor]);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Publication','markdown')",[document,workspace,owner]);
    await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,'fixture','source.md','text/markdown','test-not-a-file',100)",[revision,document]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[document,revision]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)',[project,document]);
    const originalBlocks=blocks(2,'Original');await saveBlocks(await job(),originalBlocks,[],context());
    const space=randomUUID(),provider=randomUUID();
    await db.query("INSERT INTO embedding_spaces(id,workspace_id,fingerprint,provider_id,provider_revision_id,model,dimensions) VALUES($1,$2,'fixture',$3,$3,'fixture',2)",[space,workspace,provider]);
    await db.query("INSERT INTO source_embeddings(space_id,block_id,content_hash,embedding) SELECT $1,id,content_hash,'[1,2]'::vector FROM source_blocks WHERE revision_id=$2",[space,revision]);
    await db.query('INSERT INTO document_embedding_indexes(revision_id,space_id,source_fingerprint,block_count,provider_revision_id) SELECT revision_id,$2,fingerprint,block_count,$3 FROM document_indexes WHERE revision_id=$1',[revision,space,provider]);
    await db.query("INSERT INTO source_lexical_indexes(block_id,content_hash,index_version,terms) SELECT id,content_hash,'fixture',search_vector FROM source_blocks WHERE revision_id=$1",[revision]);

    await t.test('the same source fingerprint retains rows, vectors and lexical evidence',async()=>{
      const before=await snapshot();
      const result=await saveBlocks(await job(),originalBlocks,[],context());
      const after=await snapshot();
      assert.equal(result.fingerprint,before.index[0].fingerprint);
      assert.deepEqual(after.blocks,before.blocks,'source identity and created_at must not be regenerated');
      assert.deepEqual(after.embeddings,before.embeddings);assert.deepEqual(after.lexical,before.lexical);assert.deepEqual(after.completion,before.completion);
    });
    const baseline=await snapshot();const replacement=blocks(1025,'Replacement');
    await t.test('cancelled, expired and replaced leases retain the previous complete generation',async()=>{
      for(const mutation of ["cancel_requested=true","lease_until=clock_timestamp()-interval '1 second'",`lease_owner='${randomUUID()}'`]) {
        const attempt=await job();await db.query(`UPDATE research_jobs SET ${mutation} WHERE id=$1`,[attempt.id]);
        await assert.rejects(saveBlocks(attempt,replacement,[],context()),/取消|租约/u);assert.deepEqual(await snapshot(),baseline);
      }
    });
    await t.test('heartbeats and cancellation stay writable between staging batches',async()=>{
      const attempt=await job();let checkpoints=0;
      const active:WorkerContext={...context(),assertActive:async()=>{
        checkpoints++;
        if(checkpoints!==3)return; // One batch is staged; the next batch has not been inserted.
        const observer=await db.connect();
        try {
          await observer.query('BEGIN');await observer.query("SET LOCAL lock_timeout='500ms'");
          const renewed=await observer.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 AND lease_owner=$2 AND status='running' AND NOT cancel_requested RETURNING id",[attempt.id,attempt.lease_owner]);
          assert.equal(renewed.rowCount,1,'an independent heartbeat must not wait for staging');
          await observer.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1",[attempt.id]);
          await observer.query('COMMIT');
        } catch(error) {await observer.query('ROLLBACK');throw error;}
        finally {observer.release();}
        assert.deepEqual(await snapshot(),baseline);
        const {heartbeat}=await import('../../server/research/jobs.js');await heartbeat(attempt);
      }};
      await assert.rejects(saveBlocks(attempt,replacement,[],active),/取消|租约/u);
      assert.equal(checkpoints,3,'cancellation is observed at a bounded batch boundary');
      assert.deepEqual(await snapshot(),baseline);
    });
    await t.test('an unstaged unchanged index is not republished over a concurrent replacement',async()=>{
      const attempt=await job();let checkpoints=0;
      const oldFingerprint=baseline.index[0].fingerprint;
      try {
        await assert.rejects(saveBlocks(attempt,originalBlocks,[],{...context(),assertActive:async()=>{
          if(++checkpoints===2)await db.query("UPDATE document_indexes SET fingerprint='concurrent-generation' WHERE revision_id=$1",[revision]);
        }}),/原文索引已变化/u);
        assert.equal((await db.query('SELECT fingerprint FROM document_indexes WHERE revision_id=$1',[revision])).rows[0].fingerprint,'concurrent-generation');
        assert.deepEqual((await snapshot()).blocks,baseline.blocks);
      } finally {await db.query('UPDATE document_indexes SET fingerprint=$2 WHERE revision_id=$1',[revision,oldFingerprint]);}
      assert.deepEqual(await snapshot(),baseline);
    });
    await t.test('expiry during publication rolls back staged rows and embedding invalidation',async()=>{
      const attempt=await job();
      await assert.rejects(saveBlocks(attempt,replacement,[],context(),undefined,async client=>{
        assert.equal((await client.query('SELECT count(*)::int AS count FROM source_blocks WHERE revision_id=$1',[revision])).rows[0].count,1025);
        assert.deepEqual(await snapshot(),baseline,'another connection continues seeing the old generation');
        await client.query("UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[attempt.id]);
      }),/租约/u);
      assert.deepEqual(await snapshot(),baseline);
    });
    await t.test('a terminal status at the final fence cannot publish despite an unexpired lease',async()=>{
      const attempt=await job();
      await assert.rejects(saveBlocks(attempt,replacement,[],context(),undefined,async client=>{
        await client.query("UPDATE research_jobs SET status='failed' WHERE id=$1",[attempt.id]);
      }),/租约/u);
      assert.deepEqual(await snapshot(),baseline);
    });
    await t.test('a revision from another document cannot replace the source generation',async()=>{
      const other=randomUUID(),otherRevision=randomUUID();
      await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Other','markdown')",[other,workspace,owner]);
      await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,'fixture','other.md','text/markdown','test-not-a-file',100)",[otherRevision,other]);
      const attempt=await job();await db.query('UPDATE research_jobs SET revision_id=$2 WHERE id=$1',[attempt.id,otherRevision]);
      await assert.rejects(saveBlocks({...attempt,revision_id:otherRevision},replacement,[],context()),/原文修订/u);
      assert.deepEqual(await snapshot(),baseline);
      assert.equal((await db.query('SELECT count(*)::int AS count FROM source_blocks WHERE revision_id=$1',[otherRevision])).rows[0].count,0);
    });
    await t.test('abort at the final publish fence rolls back every staged batch',async()=>{
      const controller=new AbortController();
      await assert.rejects(saveBlocks(await job(),replacement,[],context(controller),undefined,async()=>{
        assert.deepEqual(await snapshot(),baseline);controller.abort(new Error('publication cancelled by test'));
      }),/publication cancelled/u);
      assert.deepEqual(await snapshot(),baseline);
    });
    await t.test('permission revoked while waiting for its grant lock prevents publication',async()=>{
      const attempt=await job(editor);const blocker=await db.connect();
      await blocker.query('BEGIN');const pid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      await blocker.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[project,editor]);
      const rejected=assert.rejects(saveBlocks(attempt,replacement,[],context()),/权限/u);
      try {
        let waiting=false;
        for(let tries=0;tries<100;tries++) {waiting=Boolean((await db.query('SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))',[pid])).rowCount);if(waiting)break;await delay(20);}
        assert.ok(waiting,'publisher reaches and waits on the locked grant');
      } finally {await blocker.query('COMMIT');blocker.release();}
      await rejected;assert.deepEqual(await snapshot(),baseline);
    });
    await t.test('a 1,025-block generation becomes searchable in one commit with stable locators and IDs',async()=>{
      const result=await saveBlocks(await job(),replacement,['synthetic scale fixture'],context(),undefined,async client=>{
        assert.deepEqual(await snapshot(),baseline);
        assert.equal((await client.query('SELECT block_count FROM document_indexes WHERE revision_id=$1',[revision])).rows[0].block_count,1025);
      });
      const published=await snapshot();assert.equal(result.block_count,1025);assert.equal(published.blocks.length,1025);
      assert.equal(result.fingerprint,digest(JSON.stringify(replacement)));assert.equal(published.index[0].fingerprint,result.fingerprint);
      for(const [ordinal,block] of replacement.entries()) {
        assert.equal(published.blocks[ordinal].id,blockId(revision,ordinal,block.text));assert.equal(published.blocks[ordinal].ordinal,ordinal);
        assert.deepEqual(published.blocks[ordinal].locator,block.locator);assert.equal(published.blocks[ordinal].text,block.text);
      }
      assert.equal((await db.query("SELECT count(*)::int AS count FROM source_blocks WHERE revision_id=$1 AND search_vector @@ to_tsquery('simple','replacement')",[revision])).rows[0].count,1025);
      assert.deepEqual(published.embeddings,[]);assert.deepEqual(published.completion,[]);assert.deepEqual(published.lexical,[]);
      assert.equal((await db.query("SELECT count(*)::int AS count FROM research_jobs WHERE revision_id=$1 AND kind='index_enrichment' AND status='queued'",[revision])).rows[0].count,2);
    });
    for (const [revoke, code] of [
      ['downgrade', 'DOCUMENT_READ_ONLY'],
      ['membership removal', 'DOCUMENT_NOT_FOUND'],
      ['scoped downgrade', 'DOCUMENT_READ_ONLY'],
      ['explicit parser deactivation', 'DOCUMENT_READ_ONLY'],
      ['project access loss', 'PROJECT_NOT_FOUND'],
    ] as const) {
      await t.test(`a late ${revoke} closes the attempt without invalidating its committed index`, async () => {
        const { assertWorkerActive, finishJob } = await import('../../server/research/jobs.js');
        await db.query(`INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')
          ON CONFLICT (project_id,user_id) DO UPDATE SET role='editor'`, [project,editor]);
        const scoped = revoke === 'scoped downgrade' || revoke === 'project access loss';
        if (revoke === 'project access loss') {
          // Retain independent document access after the selected project is revoked.
          const other = randomUUID();
          await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Other')", [other,workspace,editor]);
          await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [other,document]);
        }
        const initial = await job(editor);
        const attempt = (await db.query<ResearchJob>(`UPDATE research_jobs SET attempts=1,project_id=$2,payload=$3
          WHERE id=$1 RETURNING *`, [initial.id, scoped ? project : null,
          revoke === 'explicit parser deactivation' ? { parser: 'docling' } : initial.payload])).rows[0]!;
        await db.query('INSERT INTO research_job_attempts(job_id,attempt,lease_owner) VALUES($1,1,$2)', [attempt.id,attempt.lease_owner]);
        const requester = { id: editor, workspace_id: workspace, name: 'Publisher', role: 'member' as const };
        const active = { ...context(), assertActive: () => assertWorkerActive(requester,attempt) };
        const saved = await saveBlocks(attempt, blocks(2,revoke), [], active);
        const before = await snapshot();
        if (revoke === 'downgrade' || revoke === 'scoped downgrade') {
          await db.query("UPDATE users SET role='viewer' WHERE id=$1", [editor]);
        } else if (revoke === 'explicit parser deactivation') {
          await db.query('UPDATE users SET active=false WHERE id=$1', [editor]);
        } else {
          await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project,editor]);
        }
        try {
          await assert.rejects(active.assertActive(), { code });
          await finishJob(attempt, 'failed', null, code, 'Permission changed');
          const { rows: [summary] } = await db.query(`SELECT j.status,j.error_code,j.result,a.status AS attempt_status,
            a.finished_at IS NOT NULL AS closed, i.fingerprint
            FROM research_jobs j JOIN research_job_attempts a ON a.job_id=j.id AND a.attempt=j.attempts
            JOIN document_indexes i ON i.revision_id=j.revision_id WHERE j.id=$1`, [attempt.id]);
          assert.deepEqual(summary, { status: 'failed', error_code: code, result: null, attempt_status: 'failed',
            closed: true, fingerprint: saved.fingerprint });
          assert.deepEqual((await snapshot()).revision, [{ parse_status: 'ready', error: null }]);
          assert.deepEqual(await snapshot(), before);
        } finally {
          await db.query("UPDATE users SET role='member',active=true WHERE id=$1", [editor]);
        }
      });
    }
  } finally {
    await closeDb();process.env.DATABASE_URL=original;await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();
  }
});
