import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { splitText as SplitText, tokenize as Tokenize } from '../server/research/text.js';

// Private child of benchmark-mixed.mjs. Never accepts arbitrary database schemas.
const database = new URL(process.env.DATABASE_URL ?? '');
const schema = process.env.FERAE_MIXED_SCHEMA ?? '';
if (process.env.FERAE_INTEGRATION_TESTS !== '1' || !decodeURIComponent(database.pathname).endsWith('_test') ||
    !/^mixed_[a-f0-9]{32}$/u.test(schema) || database.searchParams.get('options') !== `-csearch_path=${schema},public`) {
  throw new Error('Mixed benchmark requires its own isolated schema in an explicit *_test database');
}
const { db, migrate, closeDb } = await import('../server/db.js');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const sample = '\ufeff# 中文与 emoji 😀\r\n\r\nResearch evidence. 重复文字；逐页定位。\r\n' + 'Long paragraph '.repeat(120) + '\n';
const text = sample.repeat(512);

if (process.argv.includes('--seed')) {
  try {
    // A schema-local migration ledger is essential: public may contain another test's ledger.
    await db.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    await migrate();
    const client = await db.connect();
    try {
      const { tokenize, normalizeSearch } = await import('../server/research/text.js');
      await client.query('CREATE TEMP TABLE benchmark_terms(value text PRIMARY KEY, terms text NOT NULL, normalized text NOT NULL)');
      const terms: { value: string; terms: string; normalized: string }[] = [];
      for (let topic = 0; topic < 50; topic++) for (let section = 1; section <= 100; section++) for (const rare of [false, true]) {
        const value = `Research topic ${topic} section ${section} ` + (rare ? '燃气轮机 blade cooling heat transfer ' : 'Literature review data experiment method ').repeat(20);
        terms.push({ value, terms: tokenize(value).join(' '), normalized: normalizeSearch(value) });
      }
      for (let first = 0; first < terms.length; first += 200) await client.query(`INSERT INTO benchmark_terms SELECT value,terms,normalized FROM jsonb_to_recordset($1::jsonb) AS t(value text,terms text,normalized text)`, [JSON.stringify(terms.slice(first, first + 200))]);
      await client.query("INSERT INTO workspaces(id,name) VALUES($1,'Disposable mixed benchmark')", [process.env.FERAE_MIXED_WORKSPACE]);
      await client.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Synthetic benchmark reader','owner')", [process.env.FERAE_MIXED_USER, process.env.FERAE_MIXED_WORKSPACE]);
      await client.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()+interval '4 hours')", [process.env.FERAE_MIXED_USER, hash(process.env.FERAE_MIXED_TOKEN!)]);
      await client.query('CREATE TEMP TABLE benchmark_documents AS SELECT generate_series AS n,gen_random_uuid() AS document_id,gen_random_uuid() AS revision_id FROM generate_series(1,1000)');
      await client.query(`INSERT INTO documents(id,workspace_id,owner_id,title,format)
        SELECT document_id,$1,$2,'Benchmark document '||n||
          CASE WHEN n%100=0 THEN repeat(' 长标题与📚',32) ELSE '' END,'markdown' FROM benchmark_documents`, [process.env.FERAE_MIXED_WORKSPACE, process.env.FERAE_MIXED_USER]);
      await client.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
        SELECT revision_id,document_id,md5(n::text),'synthetic.md','text/markdown','benchmark-not-a-file',100000,'ready' FROM benchmark_documents`);
      await client.query('UPDATE documents d SET current_revision_id=b.revision_id FROM benchmark_documents b WHERE d.id=b.document_id');
      const corpus = createHash('sha256');
      for (let first = 1; first <= 1000; first += 100) {
        await client.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version)
          SELECT gen_random_uuid(),d.document_id,d.revision_id,s.n,text.value,t.normalized,to_tsvector('simple',t.terms),'Synthetic section '||s.n,
            jsonb_build_object('type','markdown','start_line',s.n,'quote',left(text.value,80)),md5(text.value),'benchmark-synthetic-v1'
          FROM benchmark_documents d CROSS JOIN generate_series(1,100) AS s(n)
          CROSS JOIN LATERAL (SELECT 'Research topic '||(d.n%50)||' section '||s.n||' '||
            repeat(CASE WHEN d.n%17=0 THEN '燃气轮机 blade cooling heat transfer ' ELSE 'Literature review data experiment method ' END,20) AS value) text
          JOIN benchmark_terms t ON t.value=text.value
          WHERE d.n BETWEEN $1 AND $2`, [first, first + 99]);
        const records = await client.query(`SELECT d.n,b.ordinal,b.text,b.normalized_text,b.locator,b.search_vector::text FROM source_blocks b JOIN benchmark_documents d ON d.revision_id=b.revision_id WHERE d.n BETWEEN $1 AND $2 ORDER BY d.n,b.ordinal`, [first, first + 99]);
        for (const record of records.rows) corpus.update(JSON.stringify(record)).update('\n');
      }
      await client.query(`INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count)
        SELECT revision_id,'benchmark-synthetic-v1',md5(n::text),100 FROM benchmark_documents`);
      await client.query(`INSERT INTO reading_positions(user_id,document_id,revision_id,locator,progress,updated_at)
        SELECT $1,document_id,revision_id,jsonb_build_object('type','markdown','start_line',51),0.5,'2026-01-01T00:00:00Z'::timestamptz FROM benchmark_documents WHERE n<=20`, [process.env.FERAE_MIXED_USER]);
      await client.query(`INSERT INTO reading_activity(user_id,document_id,revision_id,last_read_at)
        SELECT $1,document_id,revision_id,'2026-01-01T00:00:00Z'::timestamptz+n*interval '1 second' FROM benchmark_documents WHERE n<=20`, [process.env.FERAE_MIXED_USER]);
      for (const table of ['documents', 'document_revisions', 'source_blocks', 'document_indexes', 'reading_activity', 'reading_positions', 'users', 'sessions']) await client.query(`ANALYZE ${table}`);
      const docs = (await client.query('SELECT document_id,revision_id FROM benchmark_documents WHERE n<=20 ORDER BY n')).rows;
      process.send?.({ kind: 'seeded', documents: docs, corpus_sha256: corpus.digest('hex'), processing_input_sha256: hash(text), processing_utf16_units: text.length,
        database_version: (await client.query('SELECT version() AS version')).rows[0].version });
    } finally { client.release(); }
  } finally { await closeDb(); process.disconnect?.(); }
} else {
  const mode = process.env.FERAE_MIXED_MODE;
  const reference = mode === 'baseline-ts' ? process.env.FERAE_MIXED_REFERENCE : undefined;
  if (mode === 'baseline-ts' && !reference) throw new Error('Missing reference checkout');
  const appModule = reference ? pathToFileURL(join(reference, 'server/app.ts')).href : '../server/app.js';
  const baselineDb = reference ? await import(pathToFileURL(join(reference, 'server/db.ts')).href) : null;
  const [{ createApp }, current, { splitSource }, { closeProcessingWorker }] = await Promise.all([
    import(appModule) as Promise<typeof import('../server/app.js')>, import('../server/research/text.js'), import('../server/processing/text.js'), import('../server/processing/client.js'),
  ]);
  const baseline = reference
    ? await import(pathToFileURL(join(reference, 'server/research/text.ts')).href) as { splitText: typeof SplitText; tokenize: typeof Tokenize }
    : current;
  if (!['baseline-ts', 'optimized-ts', 'rust'].includes(mode!)) throw new Error('Invalid mixed benchmark arm');
  const split = mode === 'baseline-ts' ? baseline.splitText : mode === 'optimized-ts' ? current.splitText : splitSource;
  const tokenize = mode === 'baseline-ts' ? baseline.tokenize : current.tokenize;
  const diagnostics = process.env.FERAE_MIXED_DIAGNOSE === '1'
    ? (await import('./benchmark-mixed-diagnostics.mjs')).diagnoseMixed(baselineDb?.db ?? db)
    : undefined;
  const app = await createApp({ logger: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  let running = false;
  let background: Promise<void> | undefined;
  const timings: number[] = [];
  let outputHash = '';
  let blocksPerTask = 0;
  let failure: string | undefined;
  async function processLoad() {
    try {
      while (running) {
        const start = performance.now();
        const blocks = await split(text);
        let fingerprint: string;
        if (mode === 'baseline-ts' && process.env.FERAE_MIXED_MATCHED !== '1') {
          const records = blocks.map(({ text, start, end }) => ({ text, start, end, terms: tokenize(text) }));
          fingerprint = hash(JSON.stringify(records));
        } else {
          // Match saveBlocks' production fairness policy in BOTH optimized arms.
          // Do not mistake removing a whole-book synchronous map for a Rust gain.
          const records: { text: string; start: number; end: number; terms: string[] }[] = [];
          for (const [ordinal, block] of blocks.entries()) {
            if (ordinal % 16 === 15) await yieldTurn();
            records.push({ text: block.text, start: block.start, end: block.end, terms: tokenize(block.text) });
          }
          const output = createHash('sha256').update('[');
          for (const [ordinal, record] of records.entries()) {
            if (ordinal) output.update(',');
            output.update(JSON.stringify(record));
            if (ordinal % 16 === 15) await yieldTurn();
          }
          fingerprint = output.update(']').digest('hex');
        }
        if (outputHash && fingerprint !== outputHash) throw new Error('Nondeterministic processing output');
        outputHash = fingerprint; blocksPerTask = blocks.length;
        timings.push(performance.now() - start);
        // One task per event-loop turn: same saturated CPU slot, no tight microtask starvation.
        await yieldTurn();
      }
    } catch (error) { failure = error instanceof Error ? error.message : String(error); running = false; }
  }
  process.on('message', (message: { kind?: string }) => {
    if (message.kind === 'start' && !background) {
      running = true; process.send?.({ kind: 'started' }); background = yieldTurn().then(processLoad);
    } else if (message.kind === 'stop') {
      running = false;
      void (async () => {
        await background;
        process.send?.({ kind: 'finished', diagnostics: diagnostics?.(), processing: { tasks: timings.length, times_ms: timings, blocks_per_task: blocksPerTask,
          output_sha256: outputHash, input_sha256: hash(text), failure: failure ?? null } });
        await app.close(); closeProcessingWorker(); if (baselineDb && baselineDb.db !== db) await baselineDb.closeDb(); await closeDb(); process.disconnect?.();
      })();
    }
  });
  process.on('disconnect', () => { running = false; closeProcessingWorker(); });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback TCP server');
  process.send?.({ kind: 'ready', port: address.port });
}
