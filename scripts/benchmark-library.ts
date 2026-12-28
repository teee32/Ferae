import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { mkdir, writeFile } from 'node:fs/promises';
import pg from 'pg';

// This is an infrastructure benchmark with synthetic text, not a claim about
// real-book parsing, OCR quality or model retrieval relevance.
if (process.env.FERAE_INTEGRATION_TESTS !== '1' || !process.env.DATABASE_URL || !new URL(process.env.DATABASE_URL).pathname.endsWith('_test')) {
  throw new Error('Use the disposable *_test database with FERAE_INTEGRATION_TESTS=1');
}
const originalUrl=process.env.DATABASE_URL;
const admin=new pg.Client({connectionString:originalUrl}); await admin.connect();
const schema='benchmark_'+randomUUID().replaceAll('-','');
await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
await admin.query(`CREATE SCHEMA ${schema}`);
await admin.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`);
const isolatedUrl=new URL(originalUrl); isolatedUrl.searchParams.set('options',`-csearch_path=${schema},public`);
process.env.DATABASE_URL=isolatedUrl.href;
const [{db,migrate,closeDb},{search}] = await Promise.all([import('../server/db.js'),import('../server/research/search.js')]);
const workspace=randomUUID(), userId=randomUUID();
const user={id:userId,workspace_id:workspace,name:'Synthetic capacity benchmark',role:'owner' as const};
const documents=1000, blocksPerDocument=100;
const enrich = process.argv.includes('--enrichment');
const start=performance.now();
const client=await db.connect();
try {
  await migrate();
  await client.query('INSERT INTO workspaces(id,name) VALUES($1,$2)',[workspace,'Disposable capacity benchmark']);
  await client.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,'owner')",[userId,workspace,user.name]);
  await client.query('CREATE TEMP TABLE benchmark_documents AS SELECT generate_series AS n,gen_random_uuid() AS document_id,gen_random_uuid() AS revision_id FROM generate_series(1,$1)',[documents]);
  await client.query(`INSERT INTO documents(id,workspace_id,owner_id,title,format)
    SELECT document_id,$1,$2,'Benchmark document '||n,'markdown' FROM benchmark_documents`,[workspace,userId]);
  await client.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
    SELECT revision_id,document_id,md5(document_id::text),'synthetic.md','text/markdown','benchmark-not-a-file',100000,'ready' FROM benchmark_documents`);
  await client.query('UPDATE documents d SET current_revision_id=b.revision_id FROM benchmark_documents b WHERE d.id=b.document_id');
  // Bounded fixture loading observes the same statement timeout as production;
  // a 100,000-row synthetic INSERT must not require raising service limits.
  for (let first = 1; first <= documents; first += 100) await client.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version)
    SELECT gen_random_uuid(),d.document_id,d.revision_id,s.n,
      text.value,lower(text.value),to_tsvector('simple',text.value),'Synthetic section '||s.n,
      jsonb_build_object('type','markdown','start_line',s.n,'quote',left(text.value,80)),md5(text.value),'benchmark-synthetic-v1'
    FROM benchmark_documents d CROSS JOIN generate_series(1,$1) AS s(n)
    CROSS JOIN LATERAL (SELECT 'Research topic '||(d.n%50)||' section '||s.n||' '||
      repeat(CASE WHEN d.n%17=0 THEN '燃气轮机 blade cooling heat transfer ' ELSE 'Literature review data experiment method ' END,20) AS value) text
    WHERE d.n BETWEEN $2 AND $3`,[blocksPerDocument,first,first+99]);
  await client.query('ANALYZE documents');await client.query('ANALYZE source_blocks');
  const indexedMs=performance.now()-start;
  let enrichmentMs: number | null = null;
  if (enrich) {
    const {LEXICAL_VERSION}=await import('../server/research/enrichment-config.js');
    const begin=performance.now();
    // Measure the production index expression in bulk, excluding queue latency.
    await client.query(`INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count)
      SELECT revision_id,'benchmark-synthetic-v1',revision_id::text,$1 FROM benchmark_documents`,[blocksPerDocument]);
    await client.query(`INSERT INTO source_lexical_indexes(block_id,content_hash,index_version,terms)
      SELECT b.id,b.content_hash,$1,b.search_vector || to_tsvector('english',b.normalized_text)
      FROM source_blocks b JOIN benchmark_documents d ON b.revision_id=d.revision_id`,[LEXICAL_VERSION]);
    await client.query(`INSERT INTO document_enrichments(revision_id,target,source_fingerprint,index_version,block_count)
      SELECT revision_id,'lexical',revision_id::text,$1,$2 FROM benchmark_documents`,[LEXICAL_VERSION,blocksPerDocument]);
    enrichmentMs=performance.now()-begin;
    await client.query('ANALYZE source_lexical_indexes'); await client.query('ANALYZE document_enrichments');
  }
  const measures:Record<string,unknown>={};
  for(const queryMode of (enrich ? ['keywords','question'] : ['keywords']) as ('keywords'|'question')[]) for(const q of ['燃气轮机','blade cooling','research topic 12',...(enrich?['How does blade cooling affect heat transfer?']:[])]){
    const timings:number[]=[];
    for(let n=0;n<21;n++){
      const begin=performance.now();const hits=await search(user,{q,mode:'fulltext',query_mode:queryMode,limit:20});
      if(!hits.length && !(queryMode==='keywords' && q.startsWith('How ')))throw new Error(`Benchmark query unexpectedly returned no hits: ${q}`);
      timings.push(performance.now()-begin);
    }
    const warm=timings.slice(1).sort((a,b)=>a-b);
    measures[`${queryMode}: ${q}`]={first_ms:Math.round(timings[0]!),warm_samples:warm.length,warm_median_ms:Math.round(warm[Math.floor(warm.length/2)]!),warm_p95_ms:Math.round(warm[Math.ceil(warm.length*0.95)-1]!),warm_max_ms:Math.round(warm.at(-1)!)};
  }
  const concurrentStart=performance.now();
  await Promise.all(Array.from({length:5},()=>search(user,{q:'燃气轮机',mode:'fulltext',limit:20})));
  const storage=(await db.query(`SELECT pg_total_relation_size('source_blocks')::text AS source_blocks_bytes,pg_database_size(current_database())::text AS database_bytes`)).rows[0];
  const report={kind:'synthetic-infrastructure-only',documents,source_blocks:documents*blocksPerDocument,index_insert_ms:Math.round(indexedMs),enrichment_bulk_ms:enrichmentMs===null?null:Math.round(enrichmentMs),queries:measures,five_concurrent_queries_ms:Math.round(performance.now()-concurrentStart),storage,node:process.version};
  await mkdir('work/benchmarks',{recursive:true});
  await writeFile(`work/benchmarks/library${enrich?'-enrichment':''}.json`,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
}finally{
  // Each run owns its entire schema: cleanup cannot touch another fixture, and
  // dead tuples from a previous run cannot bias the next measurement.
  client.release();await closeDb();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  process.env.DATABASE_URL=originalUrl;
}
