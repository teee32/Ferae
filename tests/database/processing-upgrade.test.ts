import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';
import { epubFixture, pdfFixture } from '../support/fixtures.mjs';

const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const sorted=(rows:Record<string,unknown>[])=>rows.map(row=>JSON.stringify(row)).sort();
const legacyPlan={protocol:1,engine:'vibe-processing-1',legacy:'vibe-native-1',processors:{text:'legacy',structure:'legacy',file:'legacy',epub:'legacy',pdf_text:'legacy'}};

test('014 to processing upgrade keeps original files, reading data, citations and completed evidence readable', {skip:process.env.FERAE_INTEGRATION_TESTS!=='1',timeout:60000}, async t=>{
  requireDisposableDatabase();
  const previous={url:process.env.DATABASE_URL!,data:process.env.DATA_DIR};
  const admin=new pg.Client({connectionString:previous.url});await admin.connect();
  const schema=`processing_upgrade_${randomUUID().replaceAll('-','')}`;
  await admin.query('BEGIN');await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`);await admin.query('COMMIT');
  const url=new URL(previous.url);url.searchParams.set('options',`-csearch_path=${schema},public`);
  const old=new pg.Client({connectionString:url.href});await old.connect();
  const directory=await mkdtemp(join(tmpdir(),'ferae-processing-upgrade-'));
  process.env.DATABASE_URL=url.href;process.env.DATA_DIR=directory;
  const [{migrate,closeDb},{createApp},{config}]=await Promise.all([import('../../server/db.js'),import('../../server/app.js'),import('../../server/config.js')]);
  let app:Awaited<ReturnType<typeof createApp>>|undefined;
  try {
    // Build an actual pre-change database, including its migration ledger, before
    // invoking the production migrator. No current schema is used to seed old rows.
    await old.query('BEGIN');await old.query('SELECT pg_advisory_xact_lock(7631001)');
    await old.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    const migrations=new URL('../../server/migrations/',import.meta.url);
    for(const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')&&name<'015-').sort()) {
      await old.query(await readFile(new URL(file,migrations),'utf8'));await old.query('INSERT INTO schema_migrations(name) VALUES($1)',[file]);
    }
    await old.query('COMMIT');
    const workspace=randomUUID(),user=randomUUID(),project=randomUUID(),provider=randomUUID();
    const timestamp='2020-02-03T04:05:06.000Z';
    await old.query("INSERT INTO workspaces(id,name) VALUES($1,'Pre-processing upgrade')",[workspace]);
    await old.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Historical reader','owner')",[user,workspace]);
    await old.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'Historical project','private')",[project,workspace,user]);
    const quote='中文😀 & 实体 <tag>。重复文字\r\n第二行';
    const markdown=Buffer.from(`# 历史书籍\r\n\r\n${quote}\r\n`);
    const metadata={authors:['旧作者 😀'],year:2020,tags:['兼容验证','历史资料']};
    const imported=[];
    for(const [format,bytes,mime,extension] of [
      ['markdown',markdown,'text/markdown','md'],['pdf',pdfFixture(),'application/pdf','pdf'],['epub',epubFixture(),'application/epub+zip','epub'],
    ] as const) {
      const document=randomUUID(),revision=randomUUID(),block=randomUUID(),annotation=randomUUID(),tombstone=randomUUID(),analysis=randomUUID(),job=randomUUID();
      const filename=`历史原件 😀.${extension}`,path=join(directory,`${revision}.${extension}`);await writeFile(path,bytes);
      const text=format==='markdown'?quote:format==='pdf'?'Gas turbine research':'Gas turbine handbook';
      const locator:Record<string,unknown>={type:format,revision_id:revision,quote:text,...(format==='markdown'
        ?{start:markdown.toString().indexOf(quote),end:markdown.toString().indexOf(quote)+quote.length,start_line:3,end_line:4}
        :format==='pdf'?{page:1,rects:[[0.1,0.2,0.5,0.06]],page_index:0}
          :{href:'OEBPS/chapter.xhtml',cfi:'epubcfi(/6/2[chapter]!/4/2/1:0)',start:0,end:text.length})};
      const fingerprint=`legacy-index-${format}`;
      const citation={source_block_id:block,document_id:document,revision_id:revision,quote:text,locator};
      const result={summary:`已保存的 ${format} 分析`,citations:[citation]};
      const snapshot={kind:'summary',selection:{revision_id:revision,source_fingerprint:fingerprint},result};
      await old.query('INSERT INTO documents(id,workspace_id,owner_id,title,format,metadata,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)',[document,workspace,user,filename,format,metadata,timestamp]);
      await old.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,'ready',$8)",[revision,document,hash(bytes),filename,mime,path,bytes.length,timestamp]);
      await old.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[document,revision]);
      await old.query('INSERT INTO project_documents(project_id,document_id,created_at) VALUES($1,$2,$3)',[project,document,timestamp]);
      await old.query("INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version,created_at) VALUES($1,$2,$3,0,$4,$4,to_tsvector('simple',$4),'历史章节',$5,$6,'vibe-native-1',$7)",[block,document,revision,text,locator,hash(text),timestamp]);
      await old.query("INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count,warnings,indexed_at) VALUES($1,'vibe-native-1',$2,1,'[]',$3)",[revision,fingerprint,timestamp]);
      await old.query('INSERT INTO reading_positions(user_id,document_id,revision_id,locator,progress,version,updated_at) VALUES($1,$2,$3,$4,0.35,7,$5)',[user,document,revision,locator,timestamp]);
      await old.query("INSERT INTO annotations(id,user_id,document_id,revision_id,kind,quote,note,locator,analysis_snapshot,version,created_at,updated_at) VALUES($1,$2,$3,$4,'note',$5,'既有笔记',$6,$7,4,$8,$8)",[annotation,user,document,revision,text,locator,snapshot,timestamp]);
      await old.query("INSERT INTO annotations(id,user_id,document_id,revision_id,kind,quote,locator,deleted_at,created_at,updated_at) VALUES($1,$2,$3,$4,'highlight',$5,$6,$7,$7,$7)",[tombstone,user,document,revision,text,locator,timestamp]);
      await old.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,status,attempts,result,created_at,updated_at) VALUES($1,$2,$3,'summary',$4,$5,'succeeded',1,$6,$7,$7)",[job,user,workspace,document,revision,result,timestamp]);
      await old.query("INSERT INTO analysis_artifacts(id,job_id,user_id,document_id,revision_id,kind,source_fingerprint,provider_revision_id,result,visibility,created_at) VALUES($1,$2,$3,$4,$5,'summary',$6,$7,$8,'private',$9)",[analysis,job,user,document,revision,fingerprint,provider,result,timestamp]);
      await old.query("INSERT INTO document_enrichments(revision_id,target,source_fingerprint,index_version,nodes,block_count,updated_at) VALUES($1,'lexical',$2,'lexical-question-1','[]',1,$3)",[revision,fingerprint,timestamp]);
      await old.query("INSERT INTO source_lexical_indexes(block_id,content_hash,index_version,terms) VALUES($1,$2,'lexical-question-1',to_tsvector('simple',$3))",[block,hash(text),text]);
      const space=randomUUID();
      await old.query("INSERT INTO embedding_spaces(id,workspace_id,fingerprint,provider_id,provider_revision_id,model,dimensions,created_at) VALUES($1,$2,$3,$4,$4,'historical-model',2,$5)",[space,workspace,`legacy-space-${format}`,provider,timestamp]);
      await old.query("INSERT INTO source_embeddings(space_id,block_id,content_hash,embedding,created_at) VALUES($1,$2,$3,'[1,2]'::vector,$4)",[space,block,hash(text),timestamp]);
      await old.query('INSERT INTO document_embedding_indexes(revision_id,space_id,source_fingerprint,block_count,provider_revision_id,completed_at) VALUES($1,$2,$3,1,$4,$5)',[revision,space,fingerprint,provider,timestamp]);
      imported.push({format,document,revision,block,annotation,tombstone,analysis,bytes,path,locator,fingerprint,citation,result,snapshot});
    }
    const fixtures=Object.freeze(imported);
    const historical=fixtures[0]!;const newer=randomUUID();const newerBytes=Buffer.from('# 新修订\r\n不能覆盖旧引用 😀\r\n');const newerPath=join(directory,`${newer}.md`);await writeFile(newerPath,newerBytes);
    await old.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status,created_at) VALUES($1,$2,$3,'新修订.md','text/markdown',$4,$5,'queued',$6)",[newer,historical.document,hash(newerBytes),newerPath,newerBytes.length,timestamp]);
    await old.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[historical.document,newer]);
    const queuedJob=randomUUID();await old.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,status,created_at,updated_at) VALUES($1,$2,$3,'parse',$4,$5,'queued',$6,$6)",[queuedJob,user,workspace,historical.document,newer,timestamp]);
    const note=randomUUID(),conversation=randomUUID();
    await old.query('INSERT INTO project_notes(id,project_id,user_id,title,body,attachments,version,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,3,$7,$7)',[note,project,user,'旧项目笔记','旧分析结论',JSON.stringify([{...historical.citation,analysis_snapshot:historical.snapshot}]),timestamp]);
    await old.query('INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,provider_revision_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[conversation,user,project,'旧问题','有引用的旧回答',JSON.stringify(fixtures.map(f=>f.citation)),provider,timestamp]);
    const upload=randomUUID();
    await old.query(`INSERT INTO upload_sessions(id,user_id,workspace_id,result_document_id,revision_id,filename,format,mime,title,metadata,byte_size,sha256,chunk_bytes,total_chunks,reserved_bytes,status,request_fingerprint,result,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,'历史原件.md','markdown','text/markdown','Historical original',$6,$7,$8,8388608,1,0,'completed','old-upload-fingerprint',$9,$10,$10)`,[upload,user,workspace,historical.document,historical.revision,metadata,markdown.length,hash(markdown),{id:historical.document,revision_id:historical.revision},timestamp]);
    const tables=['documents','document_revisions','project_documents','reading_positions','annotations','source_blocks','document_indexes','research_jobs','analysis_artifacts','research_conversations','project_notes','document_enrichments','source_lexical_indexes','embedding_spaces','source_embeddings','document_embedding_indexes','upload_sessions'];
    const before=new Map<string,{columns:string[];rows:string[]}>();
    for(const table of tables){const rows=(await old.query(`SELECT * FROM ${table}`)).rows;before.set(table,{columns:Object.keys(rows[0]),rows:sorted(rows)});}
    await migrate();await migrate();
    await t.test('all old columns, rows and timestamps survive the additive upgrade unchanged',async()=>{
      for(const [table,snapshot] of before)assert.deepEqual(sorted((await old.query(`SELECT ${snapshot.columns.map(column=>`"${column}"`).join(',')} FROM ${table}`)).rows),snapshot.rows,table);
      const ledger=(await old.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map(row=>row.name);
      assert.deepEqual(ledger,(await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort());
      assert.deepEqual(ledger.filter(name=>name>='015-'&&name<'020-'),['015-reading-activity.sql','016-import-batches.sql','017-processing-plan.sql','018-processing-plan-pinning.sql','019-pdf-processing-source.sql']);
      assert.deepEqual(ledger.filter(name=>name>='020-'&&name<'022-'),['020-plugin-loading.sql','021-science.sql']);
      assert.equal((await old.query('SELECT count(*)::int AS count FROM reading_activity')).rows[0].count,3);
      assert.equal((await old.query('SELECT count(*)::int AS count FROM reading_activity WHERE last_read_at=$1',[timestamp])).rows[0].count,3);
    });
    const token=randomBytes(32).toString('base64url');await old.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[randomUUID(),user,hash(token)]);
    app=await createApp({logger:false});await app.ready();
    const request=(path:string)=>app!.inject({url:`/api/v1${path}`,headers:{cookie:`ferae_session=${token}`,origin:config.publicOrigin}});
    await t.test('the new server reads original bytes, metadata, historical revisions and source locators',async()=>{
      for(const fixture of fixtures){
        const detail=await request(`/documents/${fixture.document}`);assert.equal(detail.statusCode,200,detail.body);assert.deepEqual(detail.json().metadata,metadata);
        assert.ok(detail.json().revisions.some((r:{id:string})=>r.id===fixture.revision));
        const file=await request(`/documents/${fixture.document}/file?revision_id=${fixture.revision}`);assert.equal(file.statusCode,200,file.body);assert.deepEqual(file.rawPayload,fixture.bytes);assert.equal(file.headers.etag,`"${hash(fixture.bytes)}"`);
        assert.deepEqual(await readFile(fixture.path),fixture.bytes);
        const source=await request(`/documents/${fixture.document}/blocks?revision_id=${fixture.revision}`);assert.equal(source.statusCode,200,source.body);assert.equal(source.json().items[0].id,fixture.block);assert.deepEqual(source.json().items[0].locator,fixture.locator);assert.equal(source.json().index.fingerprint,fixture.fingerprint);
      }
      assert.equal((await request(`/documents/${historical.document}`)).json().current_revision_id,newer);
      assert.deepEqual((await request(`/documents/${historical.document}/file`)).rawPayload,newerBytes);
    });
    await t.test('positions, personal notes, tombstones and saved analysis citations remain usable',async()=>{
      for(const fixture of fixtures){
        const position=(await request(`/documents/${fixture.document}/position`)).json();assert.equal(position.version,7);assert.equal(position.progress,0.35);assert.equal(position.updated_at,timestamp);assert.deepEqual(position.locator,fixture.locator);assert.deepEqual(position.conflicts,[]);
        const annotations=(await request(`/documents/${fixture.document}/annotations?include_deleted=true`)).json().items;
        assert.equal(annotations.length,2);assert.deepEqual(annotations.find((a:{id:string})=>a.id===fixture.annotation).analysis_snapshot,fixture.snapshot);assert.equal(annotations.find((a:{id:string})=>a.id===fixture.tombstone).deleted_at,timestamp);
        assert.equal((await request(`/documents/${fixture.document}/annotations`)).json().items.length,1);
        const analysis=(await request(`/documents/${fixture.document}/analyses?revision_id=${fixture.revision}`)).json().items[0];assert.equal(analysis.id,fixture.analysis);assert.deepEqual(analysis.result,fixture.result);assert.equal(analysis.stale,false);
      }
      const notes=(await request(`/projects/${project}/notes`)).json().items;assert.equal(notes[0].id,note);assert.equal(notes[0].attachments[0].source_block_id,historical.block);assert.deepEqual(notes[0].attachments[0].locator,historical.locator);
      const conversations=(await request(`/conversations?project_id=${project}`)).json().items;assert.equal(conversations[0].id,conversation);assert.deepEqual(conversations[0].citations,fixtures.map(f=>f.citation));
      const recent=(await request('/reading/recent')).json().items;assert.equal(recent.length,3);assert.ok(recent.every((item:{last_read_at:string;progress:number})=>item.last_read_at===timestamp&&item.progress===0.35));
      const search=await request('/search?mode=fulltext&q=turbine');assert.equal(search.statusCode,200,search.body);assert.ok(search.json().items.some((hit:{source_block_id:string})=>hit.source_block_id===fixtures[1]!.block));
    });
    await t.test('migration preserves legacy processors without enqueuing or starting attempts',async()=>{
      assert.deepEqual(sorted((await old.query(`SELECT ${before.get('research_jobs')!.columns.map(column=>`"${column}"`).join(',')} FROM research_jobs`)).rows),before.get('research_jobs')!.rows);
      const plans=(await old.query('SELECT processing_plan FROM research_jobs')).rows;assert.equal(plans.length,before.get('research_jobs')!.rows.length);
      for(const row of plans)assert.deepEqual(row.processing_plan,legacyPlan);
      const receipt=(await old.query('SELECT processing_plan,processing_attempts,import_item_id FROM upload_sessions WHERE id=$1',[upload])).rows[0];assert.deepEqual(receipt,{processing_plan:legacyPlan,processing_attempts:0,import_item_id:null});
      for(const table of ['import_batches','import_batch_items','reading_operations','reading_position_conflicts'])assert.equal((await old.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count,0,table);
      assert.equal((await old.query('SELECT current_revision_id FROM documents WHERE id=$1',[historical.document])).rows[0].current_revision_id,newer);
      assert.deepEqual(await readFile(newerPath),newerBytes);
    });
  } finally {
    await app?.close();await old.query('ROLLBACK');await old.end();await closeDb();process.env.DATABASE_URL=previous.url;
    if(previous.data===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous.data;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();await rm(directory,{recursive:true,force:true});
  }
});
