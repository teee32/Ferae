import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('account reading history: migration, activity, idempotency, conflicts and current access', { skip:process.env.FERAE_INTEGRATION_TESTS!=='1',timeout:60000 }, async t=>{
  requireDisposableDatabase();
  const original=process.env.DATABASE_URL!;const admin=new pg.Client({connectionString:original});await admin.connect();
  const schema=`reading_${randomUUID().replaceAll('-','')}`;
  await admin.query('BEGIN');await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`);await admin.query('COMMIT');
  const url=new URL(original);url.searchParams.set('options',`-csearch_path=${schema},public`);process.env.DATABASE_URL=url.href;
  const [{db,migrate,closeDb},{createApp},{hashToken},{config}]=await Promise.all([import('../../server/db.js'),import('../../server/app.js'),import('../../server/auth.js'),import('../../server/config.js')]);
  let app:Awaited<ReturnType<typeof createApp>>|undefined;
  try {
    await db.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    for(const name of (await readdir('server/migrations')).filter(name=>name.endsWith('.sql')&&name<'015-').sort()) {
      await db.query(await readFile(`server/migrations/${name}`,'utf8'));await db.query('INSERT INTO schema_migrations(name) VALUES($1)',[name]);
    }
    const workspace=randomUUID();const owner=randomUUID(),member=randomUUID(),manager=randomUUID();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'reading history tests')",[workspace]);
    for(const [id,role] of [[owner,'owner'],[member,'member'],[manager,'admin']]) await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)',[id,workspace,id,role]);
    async function document(title:string,who=owner) {
      const id=randomUUID(),revision=randomUUID();
      await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,$4,'markdown')",[id,workspace,who,title]);
      await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,'fixture','book.md','text/markdown','test-not-a-file',10)",[revision,id]);
      await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[id,revision]);return {id,revision};
    }
    const first=await document('First'),second=await document('Second');
    await db.query("INSERT INTO reading_positions(user_id,document_id,revision_id,locator,progress,updated_at) VALUES($1,$2,$3,$4,0.7,'2020-01-02T03:04:05Z')",[owner,first.id,first.revision,JSON.stringify({type:'markdown',start_line:7,revision_id:first.revision})]);
    await migrate();await migrate();
    const headers=new Map<string,{cookie:string;origin:string}>();
    for(const userId of [owner,member,manager]) {const token=randomBytes(32).toString('base64url');await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[randomUUID(),userId,hashToken(token)]);headers.set(userId,{cookie:`ferae_session=${token}`,origin:config.publicOrigin});}
    app=await createApp({logger:false});await app.ready();
    const recent=(who=owner,query='')=>app!.inject({url:'/api/v1/reading/recent'+query,headers:headers.get(who)});
    const position=(doc=first,who=owner)=>app!.inject({url:`/api/v1/documents/${doc.id}/position`,headers:headers.get(who)});
    const activity=(doc=first,operation_id=randomUUID(),who=owner)=>app!.inject({method:'POST',url:`/api/v1/documents/${doc.id}/reading-activity`,headers:headers.get(who),payload:{revision_id:doc.revision,operation_id}});
    const save=(doc:typeof first,version:number,progress:number,extra:Record<string,unknown>={},who=owner)=>app!.inject({method:'PUT',url:`/api/v1/documents/${doc.id}/position`,headers:headers.get(who),payload:{revision_id:doc.revision,locator:{type:'markdown',start_line:Math.round(progress*100)+1,revision_id:doc.revision},progress,version,...extra}});
    await t.test('migration keeps historical time and excludes other accounts',async()=>{
      const response=await recent();assert.equal(response.statusCode,200,response.body);assert.equal(response.headers['cache-control'],'private, no-store');
      assert.equal(response.json().items[0].last_read_at,'2020-01-02T03:04:05.000Z');
      assert.equal(response.json().items[0].progress,0.7);
      const saved=(await position()).json();assert.equal(saved.user_id,owner);assert.equal(saved.document_id,first.id);assert.equal(saved.updated_at,'2020-01-02T03:04:05.000Z');
      assert.deepEqual((await recent(manager)).json().items,[]);assert.deepEqual((await recent(member)).json().items,[]);
      assert.equal((await position(first,manager)).statusCode,404);assert.equal((await recent(owner,'?user_id='+manager)).json().items.length,1);
    });
    await t.test('activity replays the first result and never changes saved position',async()=>{
      const op=randomUUID();const before=(await position()).json();const a=await activity(first,op);assert.equal(a.statusCode,200,a.body);
      await activity(second);const repeated=await activity(first,op);assert.deepEqual(repeated.json(),a.json());
      assert.equal((await recent()).json().items[0].document_id,second.id);assert.deepEqual((await position()).json(),before);
      assert.equal((await activity(second,op)).statusCode,409);assert.equal((await activity(first,randomUUID(),manager)).statusCode,404);
      const changed=await app!.inject({method:'POST',url:`/api/v1/documents/${first.id}/reading-activity`,headers:headers.get(owner),payload:{revision_id:second.revision,operation_id:randomUUID()}});assert.equal(changed.statusCode,404);
    });
    await t.test('limits are strict and successful empty differs from failure',async()=>{
      for(const value of ['0','21','-1','1.0','1e0','01','x','']) assert.equal((await recent(owner,'?limit='+value)).statusCode,400,value);
      assert.equal((await recent(owner,'?limit=1')).json().items.length,1);
      assert.equal((await app!.inject({url:'/api/v1/reading/recent'})).statusCode,401);
    });
    await t.test('backwards position and lost-response replay preserve actual current state',async()=>{
      const op=randomUUID();const saved=await save(first,1,0.2,{operation_id:op});assert.equal(saved.statusCode,200,saved.body);assert.equal(saved.json().version,2);
      const next=await save(first,2,0.4,{operation_id:randomUUID()});assert.equal(next.statusCode,200,next.body);
      const replay=await save(first,1,0.2,{operation_id:op});assert.deepEqual(replay.json(),saved.json());assert.equal((await position()).json().progress,0.4);
      assert.equal((await save(first,1,0.9,{operation_id:op})).statusCode,409);
    });
    await t.test('stale attempts persist private conflicts without changing recency',async()=>{
      const time=(await recent()).json().items.find((item:{document_id:string})=>item.document_id===first.id).last_read_at;
      const op=randomUUID();const stale=await save(first,1,0.8,{operation_id:op});assert.equal(stale.statusCode,409);
      assert.deepEqual((await save(first,1,0.8,{operation_id:op})).json(),stale.json());
      const snapshot=(await position()).json();assert.equal(snapshot.version,3);assert.equal(snapshot.progress,0.4);assert.equal(snapshot.conflicts.length,1);
      let item=(await recent()).json().items.find((item:{document_id:string})=>item.document_id===first.id);assert.equal(item.progress,null);assert.equal(item.last_read_at,time);
      await activity(first);assert.equal((await position()).json().conflicts.length,1);
      assert.equal((await save(first,3,0.5,{operation_id:randomUUID()})).statusCode,409);
      await save(first,1,0.6,{operation_id:randomUUID()});
      assert.equal((await save(first,3,0.4,{operation_id:randomUUID(),resolve_conflicts:snapshot.conflicts.map((c:{id:string})=>c.id)})).statusCode,409,'unseen conflict must remain');
      const current=(await position()).json();const accepted=await save(first,3,0.4,{operation_id:randomUUID(),resolve_conflicts:current.conflicts.map((c:{id:string})=>c.id)});
      assert.equal(accepted.statusCode,200,accepted.body);assert.deepEqual(accepted.json().conflicts,[]);
      await save(first,1,0.8,{operation_id:op});assert.deepEqual((await position()).json().conflicts,[],'late replay must not recreate resolved conflict');
      item=(await recent()).json().items.find((item:{document_id:string})=>item.document_id===first.id);assert.equal(item.progress,0.4);
    });
    await t.test('concurrent windows have one winner and one explicit conflict',async()=>{
      const [a,b]=await Promise.all([save(second,0,0.1,{operation_id:randomUUID()}),save(second,0,0.9,{operation_id:randomUUID()})]);
      assert.deepEqual([a.statusCode,b.statusCode].sort(),[200,409]);assert.equal((await position(second)).json().conflicts.length,1);
    });
    await t.test('revision and conflict UUIDs accept different casing without weakening revision or account checks',async()=>{
      const doc=await document('Revision spelling');
      try {
        const operation_id=randomUUID();
        const input={operation_id,revision_id:doc.revision.toUpperCase()};
        const saved=await save(doc,0,0.35,input);
        assert.equal(saved.statusCode,200,saved.body);
        assert.equal(saved.json().revision_id,doc.revision);
        assert.deepEqual((await save(doc,0,0.35,input)).json(),saved.json());
        assert.equal((await save(doc,0,0.35,input,member)).statusCode,404);
        for(const wrong of [first.revision,null,42]) {
          const rejected=await save(doc,1,0.5,{locator:{revision_id:wrong}});
          assert.equal(rejected.statusCode,400);
          assert.equal(rejected.json().error.code,'REVISION_MISMATCH');
        }
        assert.equal((await save(doc,0,0.1)).statusCode,409);
        const conflict=(await position(doc)).json().conflicts[0].id;
        const duplicate=await save(doc,1,0.5,{resolve_conflicts:[conflict,conflict.toUpperCase()]});
        assert.equal(duplicate.statusCode,400);
        assert.equal(duplicate.json().error.code,'INVALID_CONFLICTS');
        const resolved=await save(doc,1,0.5,{resolve_conflicts:[conflict.toUpperCase()]});
        assert.equal(resolved.statusCode,200,resolved.body);
        assert.deepEqual((await position(doc)).json().conflicts,[]);
      } finally {
        await db.query('DELETE FROM documents WHERE id=$1',[doc.id]);
      }
    });
    await t.test('case variants of one UUID share the same position and operation locks',async()=>{
      const left=await document('Left'), right=await document('Right'), race=await document('Case variants');
      try {
        const op=randomUUID();
        const attempts=await Promise.all([
          save(left,0,0.2,{operation_id:op}),
          save(right,0,0.8,{operation_id:op.toUpperCase()}),
        ]);
        assert.deepEqual(attempts.map(row=>row.statusCode).sort(),[200,409]);
        assert.equal(attempts.find(row=>row.statusCode===409)!.json().error.code,'IDEMPOTENCY_CONFLICT');
        const concurrent=await Promise.all([
          save(race,0,0.4,{operation_id:randomUUID()}),
          save({...race,id:race.id.toUpperCase()},0,0.6,{operation_id:randomUUID()}),
        ]);
        assert.deepEqual(concurrent.map(row=>row.statusCode).sort(),[200,409]);
        const stored=(await position(race)).json();
        assert.equal(stored.version,1);
        assert.equal(stored.conflicts.length,1);
        assert.notEqual(stored.conflicts[0].progress,stored.progress);
      } finally {
        await db.query('DELETE FROM documents WHERE id=ANY($1::uuid[])',[[left.id,right.id,race.id]]);
      }
    });
    await t.test('historical and derived revisions stay bound to one recent document',async()=>{
      const newer=randomUUID(),derived=randomUUID();
      for(const [revision,mime,filename] of [[newer,'text/markdown','newer.md'],[derived,'application/pdf','derived.pdf']]) await db.query('INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,$3,$4,$5,$6,10)',[revision,first.id,revision,filename,mime,'test-not-a-file']);
      await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[first.id,newer]);
      await activity(first);assert.equal((await position()).json().revision_id,first.revision,'opening history must not move the position');
      const current=(await position()).json();
      const saved=await app!.inject({method:'PUT',url:`/api/v1/documents/${first.id}/position`,headers:headers.get(owner),payload:{revision_id:derived,locator:{type:'pdf',page:2,revision_id:derived,source_revision_id:newer},progress:0.25,version:current.version,operation_id:randomUUID()}});
      assert.equal(saved.statusCode,200,saved.body);assert.equal(saved.json().revision_id,derived);
      assert.equal((await recent()).json().items.filter((item:{document_id:string})=>item.document_id===first.id).length,1);
      await activity(first);assert.equal((await position()).json().revision_id,derived);assert.equal((await recent()).json().items.find((item:{document_id:string})=>item.document_id===first.id).progress,0.25);
      const future=await save(first,saved.json().version+1,0.3,{operation_id:randomUUID()});assert.equal(future.statusCode,409);
      assert.deepEqual((await position()).json().conflicts,[],'unobserved future versions are not competing historical positions');
    });
    await t.test('recent filtering precedes limit, deduplicates references and excludes archived ancestors',async()=>{
      const project=randomUUID(),child=randomUUID(),active=randomUUID();
      for(const [id,parent,title] of [[project,null,'Archive root'],[child,project,'Nested'],[active,null,'Active']]) await db.query("INSERT INTO projects(id,workspace_id,owner_id,parent_id,title,visibility) VALUES($1,$2,$3,$4,$5,'private')",[id,workspace,owner,parent,title]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2),($3,$2)',[child,second.id,active]);
      await activity(second);assert.equal((await recent()).json().items.filter((item:{document_id:string})=>item.document_id===second.id).length,1);
      await db.query("UPDATE projects SET status='archived' WHERE id=ANY($1::uuid[])",[[project,active]]);
      const visible=await recent(owner,'?limit=1');assert.equal(visible.json().items[0].document_id,first.id);
      await db.query("UPDATE projects SET status='active' WHERE id=$1",[active]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')",[active,member]);
      const memberOperation=randomUUID();assert.equal((await activity(second,memberOperation,member)).statusCode,200);
      assert.equal((await recent(member)).json().items[0].document_id,second.id);
      // Hold the revocation open until the writer is actually waiting on it.
      // A cached membership decision must not get a late write through.
      const operation=randomUUID();
      await admin.query('BEGIN');
      let blocked=false;
      // Revocation triggers also access the approvals and workflow tables.
      // Run them in this fixture's schema even if public holds no app tables.
      try {
        await admin.query(`SET LOCAL search_path=${schema},public`);
        await admin.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[active,member]);
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
      const writing=save(second,0,0.3,{operation_id:operation},member).then(row=>row);
      try {
        for(let i=0;i<200&&!blocked;i++) {
          blocked=Boolean((await admin.query(`SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount);
          if(!blocked) await new Promise(resolve=>setTimeout(resolve,20));
        }
      } finally { await admin.query('COMMIT'); }
      const result=await writing;
      assert.equal(blocked,true,'writer must lock the membership it relies on');
      assert.equal(result.statusCode,404,result.body);
      assert.equal((await db.query('SELECT 1 FROM reading_positions WHERE document_id=$1 AND user_id=$2',[second.id,member])).rowCount,0);
      assert.equal((await db.query('SELECT 1 FROM reading_operations WHERE operation_id=$1',[operation])).rowCount,0);
      assert.deepEqual((await recent(member)).json().items,[]);assert.equal((await activity(second,randomUUID(),member)).statusCode,404);
      assert.equal((await activity(second,memberOperation,member)).statusCode,404,'an idempotent replay must recheck revoked access');
      await db.query("UPDATE documents SET status='archived' WHERE id=$1",[second.id]);assert.equal((await recent()).json().items.length,1);
      await db.query('DELETE FROM documents WHERE id=$1',[second.id]);assert.equal((await recent()).json().items.length,1);
    });
  } finally {
    process.env.DATABASE_URL=original;
    try {
      await app?.close();
      await closeDb();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await admin.end(); }
  }
});
