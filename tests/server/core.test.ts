import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

// Uses a real, explicitly configured disposable PostgreSQL database. Sessions
// are seeded here; the application has no test login endpoint or auth bypass.
test('core: ACL, private state, optimistic concurrency, CSRF and session revocation', {skip:process.env.FERAE_INTEGRATION_TESTS!=='1'}, async(t)=>{
  requireDisposableDatabase();
  const [{createApp},{db,migrate,closeDb},{config},{hashToken,csrfForToken},{visibleDocumentIds}]=await Promise.all([
    import('../../server/app.js'),import('../../server/db.js'),import('../../server/config.js'),import('../../server/auth.js'),import('../../server/access.js'),
  ]);
  await migrate();
  const app=await createApp({logger:false});await app.ready();
  const workspace=randomUUID();const otherWorkspace=randomUUID();
  const users=[
    {id:randomUUID(),workspace_id:workspace,name:'Core Alice',role:'member' as const},
    {id:randomUUID(),workspace_id:workspace,name:'Core Bob',role:'member' as const},
    {id:randomUUID(),workspace_id:workspace,name:'Core Owner',role:'owner' as const},
    {id:randomUUID(),workspace_id:workspace,name:'Core Admin',role:'admin' as const},
    {id:randomUUID(),workspace_id:otherWorkspace,name:'Core Outsider',role:'owner' as const},
    {id:randomUUID(),workspace_id:workspace,name:'Core Viewer',role:'viewer' as const},
  ];
  const tokens=users.map(()=>randomBytes(32).toString('base64url'));
  const sessionIds=users.map(()=>randomUUID());
  let documentId='';let projectId='';let revisionId='';
  try{
    await db.query('INSERT INTO workspaces(id,name) VALUES($1,$3),($2,$3)',[workspace,otherWorkspace,'Core integration fixture']);
    for(let i=0;i<users.length;i++){
      const u=users[i];await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)',[u.id,u.workspace_id,u.name,u.role]);
      await db.query(`INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')`,[sessionIds[i],hashToken(tokens[i]),u.id]);
    }
    async function request(index:number,method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',url:string,payload?:unknown,headers:Record<string,string>={}){
      return app.inject({method,url,headers:{cookie:`ferae_session=${tokens[index]}`,origin:config.publicOrigin,...headers},...(payload===undefined?{}:{payload:payload as object})});
    }
    function uploadTo(projectId:string,url='/api/v1/documents'){
      const boundary=`ferae-${randomUUID()}`;
      const body=`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="paper.md"\r\nContent-Type: text/markdown\r\n\r\n# Hello\n燃气轮机 test paper\n\r\n--${boundary}\r\nContent-Disposition: form-data; name="project_id"\r\n\r\n${projectId}\r\n--${boundary}--\r\n`;
      return request(0,'POST',url,Buffer.from(body),{'content-type':`multipart/form-data; boundary=${boundary}`});
    }
    await t.test('signed-in clients can retrieve the versioned OpenAPI document', async () => {
      const response = await request(0, 'GET', '/api/v1/openapi.json');
      assert.equal(response.statusCode, 200);
      assert.match(String(response.headers['content-type']), /^application\/json\b/);
      const contract = response.json();
      assert.equal(contract.openapi, '3.0.3');
      assert.ok(contract.paths['/api/v1/documents/{id}/file'].get);
    });
    await t.test('private projects and files are hidden from other members and workspace administrators',async()=>{
      const created=await request(0,'POST','/api/v1/projects',{title:'Private turbine project',visibility:'private'});
      assert.equal(created.statusCode,201,created.body);projectId=created.json().id;
      const uploaded=await uploadTo(projectId);
      assert.equal(uploaded.statusCode,201,uploaded.body);documentId=uploaded.json().id;revisionId=uploaded.json().revision_id;
      assert.ok(uploaded.json().job_id);
      assert.equal(uploaded.json().parse_status,'queued');
      for(const i of [1,2,3,4]){
        assert.equal((await request(i,'GET',`/api/v1/projects/${projectId}`)).statusCode,404);
        assert.equal((await request(i,'GET',`/api/v1/documents/${documentId}`)).statusCode,404);
        assert.equal((await request(i,'GET',`/api/v1/documents/${documentId}/file`)).statusCode,404);
      }
      const allowed=await request(0,'GET',`/api/v1/documents/${documentId}/file`,undefined,{range:'bytes=0-4'});
      assert.equal(allowed.statusCode,206);assert.equal(allowed.body,'# Hel');assert.match(String(allowed.headers['content-range']),/^bytes 0-4\//);
      const bad=await request(0,'GET',`/api/v1/documents/${documentId}/file`,undefined,{range:'bytes=9999999-'});assert.equal(bad.statusCode,416);
    });
    // Force races between persistence and automatic scheduling in the disposable database.
    // A competing editor's job is private, even when the uploader can still edit.
    for(const [existing,revoke] of [
      ['queued',false],['queued',true],['running',true],['ready',true],['failed',true],[null,true],
    ] as const){
      await t.test(`upload with competing parse ${existing??'absent'} and write permission ${revoke?'revoked':'retained'}`,async()=>{
        const project=randomUUID(), trigger='race_parse_'+project.replaceAll('-','');
        await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Concurrent parsing')",[project,workspace,users[0].id]);
        await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')",[project,users[1].id]);
        await db.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF TG_ARGV[0]<>'absent' THEN
              INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,status)
                SELECT gen_random_uuid(),m.user_id,d.workspace_id,'parse',d.id,d.current_revision_id,
                  CASE WHEN TG_ARGV[0]='ready' THEN 'succeeded' ELSE TG_ARGV[0] END
                FROM documents d JOIN project_members m ON m.project_id=NEW.project_id AND m.role='editor'
                WHERE d.id=NEW.document_id;
              UPDATE document_revisions SET parse_status=TG_ARGV[0],
                error=CASE WHEN TG_ARGV[0]='failed' THEN 'Worker failure' END WHERE document_id=NEW.document_id;
            END IF;
            IF TG_ARGV[1]::boolean THEN
              UPDATE users SET role='viewer' WHERE id=(SELECT owner_id FROM documents WHERE id=NEW.document_id);
            END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER ${trigger} AFTER INSERT ON project_documents FOR EACH ROW
          WHEN (NEW.project_id='${project}') EXECUTE FUNCTION ${trigger}('${existing??'absent'}','${revoke}')`);
        let document:string|undefined;
        try{
          const response=await uploadTo(project);
          assert.equal(response.statusCode,201,response.body);
          const result=response.json();document=result.id;
          assert.equal(result.job_id,null);
          assert.equal(result.parse_status,!existing||existing==='failed'?'failed':'queued');
          const {rows}=await db.query(`SELECT r.parse_status,r.error,j.user_id FROM document_revisions r
            LEFT JOIN research_jobs j ON j.revision_id=r.id WHERE r.id=$1`,[result.revision_id]);
          assert.equal(rows.length,1);
          assert.equal(rows[0].user_id,existing?users[1].id:null);
          assert.equal(rows[0].parse_status,existing??'failed');
          if(existing==='failed') assert.equal(rows[0].error,'Worker failure');
        }finally{
          await db.query(`DROP TRIGGER ${trigger} ON project_documents; DROP FUNCTION ${trigger}()`);
          if(revoke) await db.query("UPDATE users SET role='member' WHERE id=$1",[users[0].id]);
          if(document) await request(0,'DELETE',`/api/v1/documents/${document}`);
          await db.query('DELETE FROM projects WHERE id=$1',[project]);
        }
      });
    }
    await t.test('source edits recheck the owner and keep one private parse when an editor competes at commit',async()=>{
      const { putSource }=await import('../../server/research/latex.js');
      const { readdir }=await import('node:fs/promises');
      const project=randomUUID(), trigger='source_parse_'+project.replaceAll('-','');
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Source edits')",[project,workspace,users[0].id]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')",[project,users[1].id]);
      const uploaded=await uploadTo(project);
      assert.equal(uploaded.statusCode,201,uploaded.body);
      const {id,revision_id}=uploaded.json();
      const base=`/api/v1/documents/${id}/source`, path='paper.md', content='# Saved revision';
      const save=(revision:string)=>request(0,'PUT',base,{revision_id:revision,path,content});
      try{
        // Simulate a request authenticated before the account was downgraded.
        const assets=()=>readdir(config.dataDir+'/assets').then(names=>names.sort());
        const before=await assets();
        await db.query("UPDATE users SET role='viewer' WHERE id=$1",[users[0].id]);
        try{
          await assert.rejects(putSource(users[0],id,revision_id,path,content),{statusCode:403,code:'DOCUMENT_READ_ONLY'});
          assert.deepEqual(await assets(),before);
        }finally{await db.query("UPDATE users SET role='member' WHERE id=$1",[users[0].id]);}

        // An atomic source editor already has a private parse at COMMIT. On
        // hosts that schedule after commit, the competing editor wins here.
        await db.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id)
              VALUES(gen_random_uuid(),'${users[1].id}','${workspace}','parse',NEW.document_id,NEW.id)
              ON CONFLICT DO NOTHING;
            RETURN NEW;
          END $$;
          CREATE CONSTRAINT TRIGGER ${trigger} AFTER INSERT ON document_revisions
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
          WHEN (NEW.document_id='${id}') EXECUTE FUNCTION ${trigger}()`);
        const saved=await save(revision_id).finally(()=>db.query(`DROP TRIGGER ${trigger} ON document_revisions; DROP FUNCTION ${trigger}()`));
        assert.equal(saved.statusCode,200,saved.body);
        const next=saved.json().revision_id;
        assert.ok(next && next!==revision_id);
        const current=await request(0,'GET',base+'?path='+path);
        assert.equal(current.json().revision_id,next);
        assert.equal(current.json().content,content);
        const jobs=await db.query(`SELECT id,user_id,status FROM research_jobs
          WHERE revision_id=$1 AND kind='parse' AND status IN ('queued','running','waiting_authorization')`,[next]);
        assert.equal(jobs.rowCount,1);
        const job=jobs.rows[0];
        assert.equal(job.status,'queued');
        if(job.user_id===users[0].id) assert.equal(saved.json().job_id,job.id);
        else {
          assert.equal(job.user_id,users[1].id);
          assert.deepEqual(saved.json(),{revision_id:next});
        }
        assert.equal((await save(revision_id)).json().error.code,'revision_conflict');
        const ordinary=await save(next);
        assert.equal(ordinary.statusCode,200,ordinary.body);
        assert.ok(ordinary.json().job_id);
      }finally{
        await request(0,'DELETE',`/api/v1/documents/${id}`);
        await db.query('DELETE FROM projects WHERE id=$1',[project]);
      }
    });
    await t.test('legacy writes authorize the publication and reconcile lost commit replies',async context=>{
      const {default:pg}=await import('pg');
      const {AsyncLocalStorage}=await import('node:async_hooks');
      const {readdir}=await import('node:fs/promises');
      const active=new AsyncLocalStorage<boolean>();
      type Connection=typeof pg.Client.prototype;
      type Action=()=>ReturnType<typeof uploadTo>;
      // Mutate the real grant after all bytes arrived and before BEGIN, or
      // deliver COMMIT to PostgreSQL and drop only its acknowledgement.
      async function boundary(action:Action,before?:(client:Connection)=>Promise<unknown>,loseRead=false){
        const original=pg.Client.prototype.query;
        let fired=false;
        let restoreRead:(()=>void)|undefined;
        const hook=context.mock.method(pg.Client.prototype,'query',function(this:Connection,...args:unknown[]){
          if(!active.getStore()||fired||args[0]!== (before?'BEGIN':'COMMIT')) return Reflect.apply(original,this,args);
          fired=true;
          if(before) return before(this).then(()=>this.query('BEGIN'));
          return this.query('COMMIT').then(()=>{
            if(loseRead){
              const query=db.query;
              const read=context.mock.method(db,'query',(...params:unknown[])=>active.getStore()
                ? Promise.reject(new Error('Read unavailable')) : Reflect.apply(query,db,params));
              restoreRead=()=>read.mock.restore();
            }
            throw new Error('Lost COMMIT acknowledgement');
          });
        });
        try{
          const response=await active.run(true,action);
          assert.ok(fired,'Expected a publication transaction');
          return response;
        }finally{restoreRead?.();hook.mock.restore();}
      }
      const project=randomUUID();
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Upload rights')",[project,workspace,users[1].id]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')",[project,users[0].id]);
      const assets=()=>readdir(config.dataDir+'/assets').then(names=>names.sort());
      const start=await uploadTo('');
      assert.equal(start.statusCode,201,start.body);
      const first=start.json(), url='/api/v1/documents/'+first.id;
      let recovered:string|undefined;
      try{
        for(const [action,code] of [
          [()=>uploadTo(''),'READ_ONLY'],[()=>uploadTo('',url+'/revisions'),'DOCUMENT_READ_ONLY'],
        ] as const){
          await context.test('downgrade while uploading returns '+code,async()=>{
            const files=await assets();
            try{
              const response=await boundary(action,c=>c.query("UPDATE users SET role='viewer' WHERE id=$1",[users[0].id]));
              assert.equal(response.statusCode,403,response.body);
              assert.equal(response.json().error.code,code);
              assert.deepEqual(await assets(),files);
            }finally{await db.query("UPDATE users SET role='member' WHERE id=$1",[users[0].id]);}
          });
        }
        await context.test('a readable project can lose the upload grant before commit',async()=>{
          const files=await assets();
          const response=await boundary(()=>uploadTo(project),c=>c.query(
            "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[project,users[0].id]));
          assert.equal(response.statusCode,403,response.body);
          assert.equal(response.json().error.code,'PROJECT_READ_ONLY');
          assert.deepEqual(await assets(),files);
          assert.equal((await db.query('SELECT 1 FROM project_documents WHERE project_id=$1',[project])).rowCount,0);
        });
        await context.test('removing membership hides the private project at publication',async()=>{
          const files=await assets();
          await db.query("UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2",[project,users[0].id]);
          const response=await boundary(()=>uploadTo(project),c=>c.query(
            'DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[project,users[0].id]));
          assert.equal(response.statusCode,404,response.body);
          assert.equal(response.json().error.code,'PROJECT_NOT_FOUND');
          assert.deepEqual(await assets(),files);
        });
        await context.test('BEGIN failure cleans only the new source file',async()=>{
          const files=await assets();
          const response=await boundary(()=>request(0,'PUT',url+'/source',{
            path:'paper.md',content:'# Rejected',revision_id:first.revision_id,
          }),async()=>{throw new Error('BEGIN unavailable');});
          assert.equal(response.statusCode,500);
          assert.deepEqual(await assets(),files);
          assert.equal((await request(0,'GET',url)).json().current_revision_id,first.revision_id);
        });
        await context.test('a newer head wins over a stale multipart revision',async()=>{
          const next=await uploadTo('',url+'/revisions');
          assert.equal(next.statusCode,201,next.body);
          const files=await assets();
          const response=await boundary(()=>uploadTo('',url+'/revisions'),c=>c.query(
            'UPDATE documents SET current_revision_id=$2,version=version+1 WHERE id=$1',[first.id,first.revision_id]));
          assert.equal(response.statusCode,409,response.body);
          assert.equal(response.json().error.code,'REVISION_CONFLICT');
          assert.equal((await request(0,'GET',url)).json().current_revision_id,first.revision_id);
          assert.deepEqual(await assets(),files);
        });
        await context.test('a lost acknowledgement and a failed reconciliation read leave the file intact',async()=>{
          const response=await boundary(()=>uploadTo('',url+'/revisions'),undefined,true);
          assert.equal(response.statusCode,500);
          const committed=(await request(0,'GET',url)).json().current_revision_id;
          assert.notEqual(committed,first.revision_id);
          const file=await request(0,'GET',url+'/file?revision_id='+committed);
          assert.equal(file.statusCode,200,file.body);
          assert.equal(file.body,'# Hello\n燃气轮机 test paper\n');
        });
        await context.test('all three entry points keep the exact committed bytes after a lost reply',async()=>{
          const created=await boundary(()=>uploadTo(''));
          assert.equal(created.statusCode,201,created.body);
          recovered=created.json().id;
          const base='/api/v1/documents/'+recovered;
          const replaced=await boundary(()=>uploadTo('',base+'/revisions'));
          assert.equal(replaced.statusCode,201,replaced.body);
          assert.equal(replaced.json().parse_status,'queued');
          const edited=await boundary(()=>request(0,'PUT',base+'/source',{
            path:'paper.md',content:'# Kept',revision_id:replaced.json().revision_id,
          }));
          assert.equal(edited.statusCode,200,edited.body);
          const ids=new Set();
          for(const response of [created,replaced,edited]){
            const {revision_id,job_id}=response.json();
            ids.add(revision_id);
            assert.ok(job_id);
            const file=await request(0,'GET',base+'/file?revision_id='+revision_id);
            assert.equal(file.statusCode,200,file.body);
            assert.equal(file.body,response===edited?'# Kept':'# Hello\n燃气轮机 test paper\n');
          }
          assert.equal(ids.size,3);
        });
      }finally{
        if(recovered) await request(0,'DELETE','/api/v1/documents/'+recovered);
        await request(0,'DELETE',url);
        await db.query('DELETE FROM projects WHERE id=$1',[project]);
      }
    });
    await t.test('project sharing grants read without global file ownership or private annotations',async()=>{
      assert.equal((await request(0,'POST',`/api/v1/projects/${projectId}/members`,{user_id:users[1].id,role:'viewer'})).statusCode,200);
      assert.equal((await request(1,'GET',`/api/v1/documents/${documentId}`)).statusCode,200);
      assert.equal((await request(1,'DELETE',`/api/v1/documents/${documentId}`)).statusCode,403);
      assert.equal((await request(1,'POST',`/api/v1/projects/${projectId}/notes`,{title:'Not an editor',body:'x'})).statusCode,403);
      const annotation=await request(1,'POST',`/api/v1/documents/${documentId}/annotations`,{revision_id:revisionId,kind:'highlight',quote:'Hello',note:'Bob only',locator:{type:'markdown',line:1}});
      assert.equal(annotation.statusCode,201,annotation.body);
      const id=annotation.json().id;
      assert.equal((await request(0,'GET',`/api/v1/documents/${documentId}/annotations`)).json().items.length,0);
      assert.equal((await request(0,'PATCH',`/api/v1/annotations/${id}`,{version:1,note:'intrusion'})).statusCode,404);
      assert.equal((await request(1,'PATCH',`/api/v1/annotations/${id}`,{version:0,note:'stale'})).statusCode,409);
      assert.equal((await request(1,'DELETE',`/api/v1/annotations/${id}?version=1`)).statusCode,200);
      assert.equal((await request(1,'PATCH',`/api/v1/annotations/${id}`,{version:1,note:'resurrect'})).statusCode,404);
      const tombstones=(await request(1,'GET',`/api/v1/documents/${documentId}/annotations?include_deleted=true`)).json().items;
      assert.equal(tombstones.length,1);assert.ok(tombstones[0].deleted_at);assert.equal(tombstones[0].version,2);
    });
    await t.test('reading position is latest location, not furthest progress, with stale-write rejection',async()=>{
      const first=await request(1,'PUT',`/api/v1/documents/${documentId}/position`,{revision_id:revisionId,locator:{line:75},progress:0.75,version:0});
      assert.equal(first.statusCode,200,first.body);assert.equal(first.json().version,1);
      const moved=await request(1,'PUT',`/api/v1/documents/${documentId}/position`,{revision_id:revisionId,locator:{line:20},progress:0.2,version:1});
      assert.equal(moved.statusCode,200);assert.equal(moved.json().progress,0.2);assert.equal(moved.json().version,2);
      assert.equal((await request(1,'PUT',`/api/v1/documents/${documentId}/position`,{revision_id:revisionId,locator:{line:99},progress:0.99,version:1})).statusCode,409);
      assert.equal((await request(0,'GET',`/api/v1/documents/${documentId}/position`)).json(),null);
      assert.equal((await request(1,'GET',`/api/v1/documents/${documentId}/position`)).json().progress,0.2);
    });
    await t.test('author, year and tag filters preserve ACL and metadata updates preserve omitted fields',async()=>{
      const initial=(await request(0,'GET',`/api/v1/documents/${documentId}`)).json();
      const edited=await request(0,'PATCH',`/api/v1/documents/${documentId}`,{version:initial.version,metadata:{authors:['李明','Jane Doe'],year:2024,tags:['Turbine','中文']}});
      assert.equal(edited.statusCode,200,edited.body);
      const selected=await request(1,'GET','/api/v1/documents?author=%E6%9D%8E&tag=turbine&year_from=2023&year_to=2025&format=markdown');
      assert.equal(selected.statusCode,200,selected.body);assert.equal(selected.json().total,1);assert.equal(selected.json().items[0].id,documentId);
      assert.equal((await request(4,'GET','/api/v1/documents?author=Jane&tag=turbine')).json().total,0);
      assert.equal((await request(0,'GET','/api/v1/documents?year_from=2025&year_to=2023')).statusCode,400);
      assert.equal((await request(0,'GET','/api/v1/documents?year_from=NaN')).statusCode,400);
      const partial=await request(0,'PATCH',`/api/v1/documents/${documentId}`,{version:edited.json().version,metadata:{tags:['Changed']}});
      assert.equal(partial.statusCode,200,partial.body);assert.deepEqual(partial.json().metadata,{authors:['李明','Jane Doe'],year:2024,tags:['Changed']});
      assert.equal((await request(0,'PATCH',`/api/v1/documents/${documentId}`,{version:edited.json().version,metadata:{year:2020}})).statusCode,409);
      assert.equal((await request(0,'GET','/api/v1/documents?q=does-not-exist')).json().total,0);
    });
    await t.test('system diagnostics require a manager, scope queue counts, and never expose secrets or private job fields',async()=>{
      assert.equal((await request(0,'GET','/api/v1/admin/system')).statusCode,403);
      assert.equal((await app.inject({method:'GET',url:'/api/v1/admin/system'})).statusCode,401);
      await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,kind,payload) VALUES($1,$2,$3,'suggestions',$4)`,[randomUUID(),users[4].id,otherWorkspace,{private_message:'other-workspace-private-prompt'}]);
      const response=await request(2,'GET','/api/v1/admin/system');assert.equal(response.statusCode,200,response.body);
      const diagnostic=response.json();
      const expected=await db.query('SELECT count(*)::int AS count FROM research_jobs WHERE workspace_id=$1',[workspace]);
      assert.equal(diagnostic.queue.total,expected.rows[0].count);
      assert.equal(diagnostic.queue.available,true);assert.equal(diagnostic.database.connected,true);
      assert.ok(diagnostic.database.version);assert.equal(diagnostic.public_origin,config.publicOrigin);assert.equal(diagnostic.rp_id,config.rpId);
      assert.ok(['ok','partial','unavailable'].includes(diagnostic.storage.status));
      if(config.publicOrigin.startsWith('http:')) assert.equal(diagnostic.tls.status,'not_https');
      assert.equal(response.headers['cache-control'],'private, no-store');
      assert.equal(response.body.includes(config.masterKey),false,'Master key must not appear in diagnostics');
      assert.equal(response.body.includes(config.databaseUrl),false,'Database credentials must not appear in diagnostics');
      if(config.bootstrapToken) assert.equal(response.body.includes(config.bootstrapToken),false,'Bootstrap token must not appear in diagnostics');
      assert.equal(response.body.includes('other-workspace-private-prompt'),false);
      const forbidden=new Set(['api_key','secret','encrypted_key','storage_path','database_url','master_key','bootstrap_token','environment','env','data_dir']);
      const inspect=(value:unknown)=>{if(value&&typeof value==='object'){for(const [key,child] of Object.entries(value)){assert.equal(forbidden.has(key),false,`Forbidden diagnostic field: ${key}`);inspect(child);}}};inspect(diagnostic);
      const other=await request(4,'GET','/api/v1/admin/system');assert.equal(other.statusCode,200);assert.equal(other.json().queue.total,1);
    });
    await t.test('archived project data remains readable only when requested and sharing removal takes effect',async()=>{
      assert.ok((await visibleDocumentIds(users[1],projectId)).includes(documentId));
      const project=(await request(0,'GET',`/api/v1/projects/${projectId}`)).json();
      assert.equal((await request(0,'PATCH',`/api/v1/projects/${projectId}`,{version:project.version,status:'archived'})).statusCode,200);
      assert.deepEqual(await visibleDocumentIds(users[1],projectId),[]);
      assert.ok((await visibleDocumentIds(users[1],projectId,true)).includes(documentId));
      assert.equal((await request(0,'DELETE',`/api/v1/projects/${projectId}/members/${users[1].id}`)).statusCode,200);
      assert.equal((await request(1,'GET',`/api/v1/documents/${documentId}/file`)).statusCode,404);
      assert.equal((await request(1,'GET',`/api/v1/documents/${documentId}/annotations?include_deleted=true`)).statusCode,404);
    });
    await t.test('CSRF checks reject foreign origins and accept an authenticated nonbrowser token',async()=>{
      assert.equal((await request(0,'POST','/api/v1/projects',{title:'Attack'},{origin:'https://attacker.invalid'})).statusCode,403);
      assert.equal((await app.inject({method:'POST',url:'/api/v1/projects',headers:{cookie:`ferae_session=${tokens[0]}`},payload:{title:'Missing CSRF'}})).statusCode,403);
      const legitimate=await app.inject({method:'POST',url:'/api/v1/projects',headers:{cookie:`ferae_session=${tokens[0]}`,'x-csrf-token':csrfForToken(tokens[0])},payload:{title:'CLI-created'}});
      assert.equal(legitimate.statusCode,201,legitimate.body);
    });
    await t.test('recent sessions skip the activity write while expiry and account status are checked on every request', async context => {
      const me = async () => (await request(0,'GET','/api/v1/auth/me')).json();
      const id = sessionIds[0];
      const age = async (minutes: number) => db.query(
        "UPDATE sessions SET last_seen_at=now()-$2*interval '1 minute' WHERE id=$1", [id, minutes]);
      await age(3);
      // A transparent spy counts statements including zero-row writes.
      const statements = context.mock.method(db, 'query');
      const touches = () => statements.mock.calls.filter(call => /^UPDATE sessions SET last_seen_at=now/.test(String(call.arguments[0]))).length;
      assert.deepEqual((await me()).user,users[0]);
      assert.equal(touches(),0);
      statements.mock.restore();

      await age(6);
      const results = await Promise.all([me(),me(),me()]);
      for (const result of results) assert.deepEqual(result.user,users[0]);
      const current = await db.query("SELECT last_seen_at>now()-interval '1 minute' AS refreshed FROM sessions WHERE id=$1",[id]);
      assert.equal(current.rows[0].refreshed,true);
      try {
        await db.query('UPDATE users SET active=false WHERE id=$1',[users[0].id]);
        assert.equal((await me()).user,null);
        await db.query('UPDATE users SET active=true WHERE id=$1',[users[0].id]);
        await db.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE id=$1",[id]);
        assert.equal((await me()).user,null);
      } finally {
        await db.query('UPDATE users SET active=true WHERE id=$1',[users[0].id]);
        await db.query("UPDATE sessions SET expires_at=now()+interval '1 hour' WHERE id=$1",[id]);
      }
    });

    await t.test('an explicit tab binding fences reads and writes across a session change', async () => {
      const path = '/api/v1/projects';
      const title = 'Changed account ' + randomUUID();
      const alice = { 'x-csrf-token': csrfForToken(tokens[0]) };
      for (const method of ['GET', 'POST'] as const) {
        const stale = await request(1, method, path, method === 'POST' ? { title } : undefined, alice);
        assert.equal(stale.statusCode, 401);
        assert.equal(stale.json().error.code, 'SESSION_CHANGED');
        assert.equal((await app.inject({ method, url: path, headers: { ...alice, origin: config.publicOrigin } })).statusCode, 401);
      }
      assert.equal((await db.query('SELECT 1 FROM projects WHERE title=$1', [title])).rowCount, 0);
      assert.equal((await request(1, 'POST', path, { title }, { ...alice, origin: 'https://foreign.invalid' })).statusCode, 403);
      assert.equal((await request(0, 'POST', path, { title }, alice)).statusCode, 201);
      assert.equal((await request(1, 'GET', path)).statusCode, 200);
    });
    await t.test('invitation authority and session revocation are enforced',async()=>{
      assert.equal((await request(0,'POST','/api/v1/invitations',{role:'member'})).statusCode,403);
      assert.equal((await request(3,'POST','/api/v1/invitations',{role:'admin'})).statusCode,403);
      const invitation=await request(2,'POST','/api/v1/invitations',{role:'viewer'});assert.equal(invitation.statusCode,200,invitation.body);
      assert.equal(invitation.json().role,'viewer');
      assert.equal((await request(2,'POST','/api/v1/invitations',{role:'owner'})).statusCode,400);
      assert.equal((await request(0,'DELETE',`/api/v1/auth/sessions/${sessionIds[1]}`)).statusCode,200);
      assert.equal((await request(1,'GET','/api/v1/auth/me')).json().user.id,users[1].id);
      assert.equal((await request(1,'POST','/api/v1/auth/logout')).statusCode,200);
      assert.equal((await request(1,'GET','/api/v1/auth/me')).json().user,null);
      assert.equal((await request(1,'GET','/api/v1/documents')).statusCode,401);
      const stored=await db.query('SELECT token_hash FROM sessions WHERE id=$1',[sessionIds[0]]);assert.notEqual(stored.rows[0].token_hash,tokens[0]);assert.equal(stored.rows[0].token_hash.length,64);
    });
    await t.test('recovery requires authority and uses expiring, browser-bound, one-use challenges',async()=>{
      assert.equal((await request(0,'POST',`/api/v1/members/${users[1].id}/recovery`,{})).statusCode,403);
      assert.equal((await request(3,'POST',`/api/v1/members/${users[2].id}/recovery`,{})).statusCode,403);
      const first=await request(2,'POST',`/api/v1/members/${users[1].id}/recovery`,{});assert.equal(first.statusCode,200,first.body);
      const second=await request(2,'POST',`/api/v1/members/${users[1].id}/recovery`,{});assert.equal(second.statusCode,200,second.body);
      const old=await app.inject({method:'POST',url:'/api/v1/auth/recovery/options',headers:{origin:config.publicOrigin},payload:{recovery_token:first.json().token}});assert.equal(old.statusCode,403);
      const options=await app.inject({method:'POST',url:'/api/v1/auth/recovery/options',headers:{origin:config.publicOrigin},payload:{recovery_token:second.json().token}});assert.equal(options.statusCode,200,options.body);
      assert.equal(options.json().options.authenticatorSelection.userVerification,'required');
      const challengeId=options.json().challenge_id;const cookie=String(options.headers['set-cookie']).split(';')[0];
      const unbound=await app.inject({method:'POST',url:'/api/v1/auth/recovery/verify',headers:{origin:config.publicOrigin},payload:{challenge_id:challengeId,response:{}}});assert.equal(unbound.json().error.code,'CHALLENGE_INVALID');
      const invalid=await app.inject({method:'POST',url:'/api/v1/auth/recovery/verify',headers:{origin:config.publicOrigin,cookie},payload:{challenge_id:challengeId,response:{}}});assert.equal(invalid.json().error.code,'PASSKEY_INVALID');
      const replay=await app.inject({method:'POST',url:'/api/v1/auth/recovery/verify',headers:{origin:config.publicOrigin,cookie},payload:{challenge_id:challengeId,response:{}}});assert.equal(replay.json().error.code,'CHALLENGE_EXPIRED');
      await db.query(`UPDATE account_recoveries SET expires_at=now()-interval '1 minute' WHERE token_hash=$1`,[hashToken(second.json().token)]);
      const expired=await app.inject({method:'POST',url:'/api/v1/auth/recovery/options',headers:{origin:config.publicOrigin},payload:{recovery_token:second.json().token}});assert.equal(expired.statusCode,403);
      await db.query('DELETE FROM auth_challenges WHERE token_hash=$1',[hashToken(challengeId)]);
    });
    await t.test('global deletion removes revisions and queued parsing references',async()=>{
      assert.equal((await request(0,'DELETE',`/api/v1/documents/${documentId}`)).statusCode,200);
      assert.equal((await db.query('SELECT 1 FROM document_revisions WHERE document_id=$1',[documentId])).rowCount,0);
      assert.equal((await db.query('SELECT 1 FROM research_jobs WHERE document_id=$1',[documentId])).rowCount,0);
    });
  }finally{
    await db.query('DELETE FROM invitations WHERE workspace_id=ANY($1::uuid[])',[[workspace,otherWorkspace]]);
    await db.query('DELETE FROM projects WHERE workspace_id=ANY($1::uuid[])',[[workspace,otherWorkspace]]);
    await db.query('DELETE FROM documents WHERE workspace_id=ANY($1::uuid[])',[[workspace,otherWorkspace]]);
    await db.query('DELETE FROM users WHERE workspace_id=ANY($1::uuid[])',[[workspace,otherWorkspace]]);
    await db.query('DELETE FROM workspaces WHERE id=ANY($1::uuid[])',[[workspace,otherWorkspace]]);
    await app.close();await closeDb();
  }
});
