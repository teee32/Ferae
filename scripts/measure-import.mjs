// Linux only. Observe a clean benchmark child without changing its workload.
// Supply a private, idle PostgreSQL cluster. Keep trace runs out of release times.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { postmaster, sample as sampleResources } from './benchmark-processing-matrix.resources.mjs';

const { values } = parseArgs({ options: {
  'batch-slots': { type: 'string' }, output: { type: 'string' }, processors: { type: 'string', default: 'legacy' },
  files: { type: 'string', default: '1000' }, cpus: { type: 'string' },
  diagnostic: { type: 'string', default: 'off' }, heap: { type: 'string' },
} });
requireDisposableDatabase();
assert.equal(process.platform, 'linux');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.equal(process.env.DATABASE_URL_FILE, undefined);
assert.equal(process.env.FERAE_PRIVATE_PG, '1', 'Requires a dedicated temporary PostgreSQL instance');
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(process.env.DATABASE_URL).hostname));
const n = Number(values.files);
assert.ok(Number.isSafeInteger(n) && n >= 10 && n <= 1000);
assert.ok(['rust','legacy'].includes(values.processors));
assert.ok(['off','phases','syscalls','cpu','statements'].includes(values.diagnostic));
if (values.diagnostic !== 'off') assert.ok(n <= 200);
const slots = values['batch-slots'];
if (slots !== undefined) {
  assert.ok(['1','2','4','8','auto'].includes(slots));
  assert.equal(values.diagnostic, 'off', 'Run instrumented diagnostics separately from the scheduler comparison');
}
if (values.heap) assert.ok(['192','256'].includes(values.heap));
if (values.cpus) assert.match(values.cpus,/^\d+(?:[-,]\d+)*$/u);
assert.ok(values.output && !existsSync(values.output), 'Use a new result directory');
const out = resolve(values.output);
mkdirSync(out,{mode:0o700,recursive:true});
const write = (name, data) => writeFileSync(resolve(out,name),JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'});
const read = file => readFileSync(file,'utf8');
const mask = pid => read('/proc/'+pid+'/status').match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1];
const track = new pg.Client({ connectionString:process.env.DATABASE_URL, application_name:'measure-import' });
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const tool = fileURLToPath(import.meta.url);
const worker = values.processors === 'rust'
  ? resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/release/ferae-processing-worker') : undefined;
const workerHash = worker ? hash(worker) : undefined;
const driver = 'scripts/benchmark-import-scale.ts';
const benchmark = slots === undefined ? driver : 'scripts/benchmark-import-scheduling.ts';
const env = { ...process.env, FERAE_BATCH_SLOTS:slots ?? '1', FERAE_PROCESSING_SLOTS:'1', FERAE_PROFILE_OUTPUT:resolve(out,'phases.json') };
const run = [
  ...(values.cpus ? ['taskset','-c',values.cpus] : []),
  ...(values.diagnostic === 'syscalls' ? ['strace','-f','-c','-e','trace=%file,read,write,readv,writev,pread64,pwrite64,fsync,fdatasync,close','-o',resolve(out,'syscalls.txt')] : []),
  process.execPath, ...(values.heap ? ['--max-old-space-size='+values.heap] : []),
  ...(values.diagnostic === 'cpu' ? ['--cpu-prof','--cpu-prof-dir='+out] : []),
  '--import','./scripts/env-test.mjs','--import','tsx',
  ...(values.diagnostic === 'phases' ? ['--import',resolve(dirname(tool),'profile-import-stages.mjs')] : []),
  benchmark,'--child','--files',String(n),'--processors',values.processors,'--report',resolve(out,'import.json'),
];
const scalar = async sql => (await track.query(sql)).rows[0];
const wal = () => scalar('SELECT pg_current_wal_insert_lsn()::text AS lsn');
async function counters() {
  return scalar(`SELECT xact_commit,xact_rollback,blks_read,blks_hit,tup_returned,tup_fetched,
    tup_inserted,tup_updated,tup_deleted,temp_files,temp_bytes,deadlocks,blk_read_time,blk_write_time
    FROM pg_stat_database WHERE datname=current_database()`);
}
// The kernel can charge much more than the number of bytes passed to
// write(2). Retain both, plus server counters for relation and WAL traffic.
// Dedicated instance only. Including setup and teardown keeps timed work free
// of extra SQL and catches final reports flushed by disconnected backends.
async function ioCounters() {
  const io = await scalar("SELECT to_regclass('pg_catalog.pg_stat_io') IS NOT NULL AS available");
  const result = {};
  if (io.available) {
    const rows = (await track.query(`SELECT object, sum(reads) AS reads, sum(writes) AS writes,
        sum(extends) AS extends, sum(fsyncs) AS fsyncs, sum(evictions) AS evictions,
        sum(COALESCE((to_jsonb(s)->>'write_bytes')::numeric, (to_jsonb(s)->>'op_bytes')::numeric*writes)) AS write_bytes,
        sum(COALESCE((to_jsonb(s)->>'extend_bytes')::numeric, (to_jsonb(s)->>'op_bytes')::numeric*extends)) AS extend_bytes
        FROM pg_stat_io s WHERE object IN ('relation','temp relation') GROUP BY object`)).rows;
    for (const { object, ...row } of rows) result[object] = row;
  }
  if ((await scalar("SELECT to_regclass('pg_catalog.pg_stat_wal') IS NOT NULL AS available")).available)
    result.wal = await scalar('SELECT wal_records,wal_fpi,wal_bytes,wal_buffers_full FROM pg_stat_wal');
  return result;
}
function delta(first, last) {
  return Object.fromEntries(Object.entries(last).map(([key,value])=>[key,Number(value)-Number(first[key])]));
}
const diff = async (a,b) => (await track.query('SELECT pg_wal_lsn_diff($1,$2)::float8 AS bytes',[b.lsn,a.lsn])).rows[0].bytes;
await track.connect();
try {
  const dbinfo = await scalar(`SELECT pg_backend_pid() AS pid, current_setting('server_version') AS version,
    current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit,
    current_setting('full_page_writes') AS full_page_writes,current_setting('shared_buffers') AS shared_buffers,
    current_setting('track_io_timing') AS track_io_timing,
    (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()) AS others`);
  assert.equal(dbinfo.others,0);
  for (const setting of ['fsync','synchronous_commit','full_page_writes']) assert.equal(dbinfo[setting],'on');
  const master=postmaster(dbinfo.pid);
  assert.equal(read('/proc/'+master+'/comm').trim(),'postgres');
  assert.ok((await scalar("SELECT to_regtype('public.vector') IS NOT NULL AND to_regprocedure('public.similarity(text,text)') IS NOT NULL AS ok")).ok);
  delete dbinfo.pid;
  const statements = values.diagnostic === 'statements' ? await import('./profile-import-statements.mjs') : undefined;
  let sqlBefore, sqlAfter, probeError;
  // Child output and the 200 ms timer may race. Serialize the observer's
  // own calls without backpressuring the child or adding another PG client.
  let observing = Promise.resolve();
  function observe(read) {
    observing = observing.then(read).catch(error => { probeError ??= error; });
    return observing;
  }
  const snapshot = () => statements && observe(() => statements.statementSnapshot(track));
  const beforeIo = await ioCounters();
  const before = await counters();
  const first = await wal();
  const child = spawn(run[0],run.slice(1),{env,stdio:['ignore','pipe','inherit']});
  const status = new Promise((done,fail)=>{child.on('error',fail);child.on('close',done);});
  const events=[],waits=[];
  let stopResources, resources;
  let started,finished,timer,walStart,walEnd,pending;
  function sample() {
    const at_ms=performance.now()-started;
    if (!pending) {
      pending=observe(() => scalar(`SELECT count(*)::int AS clients, count(*) FILTER(WHERE state='active')::int AS active,
        count(*) FILTER(WHERE wait_event_type='Lock')::int AS locks,
        count(*) FILTER(WHERE wait_event_type='LWLock')::int AS lwlocks,
        count(*) FILTER(WHERE wait_event_type='IO')::int AS io,
        max(extract(epoch FROM clock_timestamp()-xact_start)*1000)::float8 AS oldest_transaction_ms
        FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`)
        .then(w=>waits.push({at_ms,...w}))).finally(()=>{pending=undefined;});
    }
  }
  try {
    for await (const line of createInterface({input:child.stdout})) {
      if (!line.startsWith('{')) continue;
      const event = JSON.parse(line);
      events.push(event);
      if (event.event==='timing_started') {
        started=performance.now();
        walStart=observe(wal);
        sqlBefore=snapshot();
        stopResources=sampleResources(child.pid,master,env.FERAE_PROCESSING_WORKER);
        sample();
        timer=setInterval(sample,200);
      }
      if (event.event==='timing_finished') {
        clearInterval(timer);
        finished=performance.now();
        walEnd=observe(wal);
        sqlAfter=snapshot();
        resources=stopResources();
        stopResources=undefined;
        sample();
      }
      console.log(JSON.stringify(event));
    }
  } finally { clearInterval(timer); stopResources?.(); }
  assert.equal(await status,0);
  await observing;
  if (probeError) throw probeError;
  assert.ok(started && finished && walStart && walEnd && resources?.samples>1 && waits.length>0);
  const last = await wal();
  const after = await counters();
  const afterIo = await ioCounters();
  const io = Object.fromEntries(Object.entries(afterIo).map(([k,v])=>[k,delta(beforeIo[k],v)]));
  const report=JSON.parse(read(resolve(out,'import.json')));
  assert.equal(report.status,'passed');
  assert.equal(report.files,n);
  assert.equal(report.graceful_worker_restart,true);
  if (slots !== undefined) {
    assert.equal(report.scheduling.requested,slots);
    assert.ok(report.scheduling.peak_attempts <= report.scheduling.budget.batchSlots);
  } else assert.ok(report.max_observed.running_batch_jobs <= 1);
  const elapsed = finished-started;
  const metric = key=> {
    const values = waits.map(row=>row[key]).filter(Number.isFinite).sort((a,b)=>a-b);
    const p=q=>values[Math.ceil(q*values.length)-1] ?? null;
    return { n:values.length,p50:p(.50),p95:p(.95),p99:values.length>=100?p(.99):undefined,max:p(1),
      nonzero:values.filter(v=>v>0).length };
  };
  const {points, ...totals}=resources;
  write('samples.json',{samples:points,waits,events});
  if (statements) {
    const stats = statements.statementWindow(await sqlBefore, await sqlAfter);
    for (const group of ['claim','checkpoint','finish-attempt','publish-blocks','lexical']) {
      assert.ok(stats.groups[group]?.calls, 'Missing database diagnostic group ' + group);
    }
    write('statements.json',stats);
  }
  if (worker) assert.equal(hash(worker),workerHash, 'Worker changed during measurement');
  write('resources.json',{schema:1,sha:report.application_sha,artifact:hash(resolve(out,'import.json')),
    worker_sha256:workerHash,collector_sha256:hash(resolve(dirname(tool),'benchmark-processing-matrix.resources.mjs')),
    ...(values.diagnostic==='phases' && {instrumentation_sha256:hash(resolve(dirname(tool),'profile-import-stages.mjs'))}),
    ...(statements && {statements_sha256:hash(resolve(out,'statements.json')),
      instrumentation_sha256:hash(resolve(dirname(tool),'profile-import-statements.mjs')),
      categories_sha256:hash(resolve(dirname(tool),'profile-import-probes.mjs'))}),
    benchmark:hash(benchmark),observer:hash(tool),diagnostic:values.diagnostic,files:n,processors:values.processors,
    node:process.version,cpu_mask:values.cpus??'inherited',heap_mib:values.heap??'default',
    observer_cpu_mask:mask('self'),postgres_cpu_mask:mask(master),
    batch_slots:slots === 'auto' ? 'auto' : Number(slots ?? '1'),processing_slots:1,
    ...(slots !== undefined && {driver_sha256:hash(driver),scheduling:report.scheduling}),
    postgres:dbinfo,wall_ms:report.timings_ms.all_parse_structure_lexical_complete,
    observer_wall_ms:elapsed,sample_count:totals.samples,timed_process_trees:totals,
    wal_timed_bytes:await diff(await walStart,await walEnd),wal_including_setup_bytes:await diff(first,last),
    pg_io_including_setup:io, database_including_setup:delta(before,after),postgres_samples:Object.fromEntries(
      ['clients','active','locks','lwlocks','io','oldest_transaction_ms'].map(k=>[k,metric(k)])),
    notes:[
      'Run on a private local PostgreSQL instance. WAL is cluster-wide. Timed values are delimited by observed child events.',
      'The pg_stat_database deltas include setup, cleanup and probes. Statistics may lag. Advisory lock waits shorter than a sample may be missed.',
      'Kernel write_bytes is charged writeback, not bytes physically persisted. See wchar, cancelled_write_bytes, server I/O and WAL separately.',
      'RSS sums include shared pages. CPU and physical IO deltas use procfs every 50 ms, SQL snapshots every 200 ms. Logical bytes and syscall counts are separate.',
      'Exited descendants can be undersampled. Diagnostic runs include instrumentation overhead and are not release measurements.',
    ]});
  console.log('Wrote '+basename(out));
} finally { await track.end(); }
