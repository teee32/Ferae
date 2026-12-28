import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

test('013 to 014 upgrade preserves old evidence and personal state without an index rebuild', {skip:process.env.FERAE_INTEGRATION_TESTS!=='1'}, async()=>{
  requireDisposableDatabase();
  const original=process.env.DATABASE_URL!; const admin=new pg.Client({connectionString:original}); await admin.connect();
  const schema='upgrade_test_'+randomUUID().replaceAll('-','');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url=new URL(original); url.searchParams.set('options',`-csearch_path=${schema},public`);
  const old=new pg.Client({connectionString:url.href}); await old.connect();
  process.env.DATABASE_URL=url.href;
  const {migrate,closeDb}=await import('../../server/db.js');
  try {
    await old.query('BEGIN'); await old.query('SELECT pg_advisory_xact_lock(7631001)');
    await old.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public'); await old.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await old.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    const directory=new URL('../../server/migrations/',import.meta.url);
    for(const file of (await readdir(directory)).filter(name=>name.endsWith('.sql')&&name<'014').sort()) {
      await old.query(await readFile(new URL(file,directory),'utf8')); await old.query('INSERT INTO schema_migrations(name) VALUES($1)',[file]);
    }
    await old.query('COMMIT');
    const workspace=randomUUID(),user=randomUUID(),doc=randomUUID(),revision=randomUUID(),block=randomUUID();
    await old.query("INSERT INTO workspaces(id,name) VALUES($1,'upgrade')",[workspace]);
    await old.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'upgrade','owner')",[user,workspace]);
    await old.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Original','markdown')",[doc,workspace,user]);
    await old.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status) VALUES($1,$2,'immutable','original.md','text/markdown','fixture-not-a-file',8,'ready')",[revision,doc]);
    await old.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[doc,revision]);
    const locator={type:'markdown',revision_id:revision,start:0,end:8,start_line:1,end_line:1,quote:'Original'};
    await old.query("INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version) VALUES($1,$2,$3,0,'Original','original',to_tsvector('simple','original'),'Original',$4,'hash','vibe-native-1')",[block,doc,revision,JSON.stringify(locator)]);
    await old.query("INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count) VALUES($1,'vibe-native-1','original-fingerprint',1)",[revision]);
    await old.query("INSERT INTO annotations(id,user_id,document_id,revision_id,kind,quote,locator,deleted_at) VALUES($1,$2,$3,$4,'highlight','Original',$5,now())",[randomUUID(),user,doc,revision,JSON.stringify(locator)]);
    await old.query('INSERT INTO reading_positions(user_id,document_id,revision_id,locator,progress) VALUES($1,$2,$3,$4,0.2)',[user,doc,revision,JSON.stringify(locator)]);
    const tables=['documents','document_revisions','source_blocks','document_indexes','annotations','reading_positions'];
    const before=[]; for(const table of tables) before.push((await old.query(`SELECT * FROM ${table}`)).rows);
    await migrate(); await migrate();
    for(const [i,table] of tables.entries()) assert.deepEqual((await old.query(`SELECT * FROM ${table}`)).rows,before[i]);
    assert.equal((await old.query('SELECT count(*) FROM document_enrichments')).rows[0].count,'0');
    assert.equal((await old.query('SELECT count(*) FROM research_jobs')).rows[0].count,'0');
    assert.equal((await old.query("SELECT count(*) FROM schema_migrations WHERE name='014-index-enrichment.sql'")).rows[0].count,'1');
  } finally {
    await old.query('ROLLBACK'); await old.end(); await closeDb(); process.env.DATABASE_URL=original;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});
