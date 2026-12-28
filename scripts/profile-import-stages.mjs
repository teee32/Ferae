// Optional Node 24 preload for the *diagnostic* round only. Instrument the
// benchmark child in memory. Neither its production builds nor its timing
// assertions use these hooks during the uninstrumented release measurements.
import assert from 'node:assert/strict';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { monitorEventLoopDelay, PerformanceObserver, performance } from 'node:perf_hooks';
import { channel } from 'node:diagnostics_channel';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { basename, relative, resolve } from 'node:path';
import nativeFs, { readFileSync, writeFileSync } from 'node:fs';
import { exclusiveCreation, importQuery, observeReturn, transportMode } from './profile-import-probes.mjs';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import ts from 'typescript';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.equal(process.env.NODE_ENV, 'test');
const complex = basename(process.argv[1]) === 'profile-import-complex.mjs';
if (!complex) assert.equal(basename(process.argv[1]), 'benchmark-import-scale.ts');
assert.ok(process.argv.includes('--child'));
const fileCount = complex ? 2 : Number(process.argv[process.argv.indexOf('--files') + 1]);
if (!complex) assert.ok(fileCount >= 10 && fileCount <= 200, 'Bound diagnostic volume. Run the published benchmark separately.');
const output = process.env.FERAE_PROFILE_OUTPUT;
assert.ok(output && output.endsWith('.json') && !process.env.DATABASE_URL_FILE);
const hash = file => crypto.createHash('sha256').update(readFileSync(file)).digest('hex');
function identity() {
  const rust = process.argv[process.argv.indexOf('--processors')+1] === 'rust';
  const checkout = cwd => {
    const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
    assert.equal(git('status','--porcelain','--untracked-files=no'),'','Use a clean application and diagnostic driver');
    return git('rev-parse','HEAD');
  };
  return {
    sha:checkout(process.cwd()), driver_sha:checkout(new URL('.',import.meta.url)),
    driver_sha256:hash(process.argv[1]), instrumentation_sha256:hash(fileURLToPath(import.meta.url)),
    helper_sha256:hash(new URL('./profile-import-probes.mjs',import.meta.url)),
    worker_sha256:rust ? hash(resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/release/ferae-processing-worker')) : undefined,
  };
}
const pinned = identity();
const pg = createRequire(resolve('package.json'))('pg');
const phases = new Map();
const observed = new Set();
let recording = false;
let started;
let finished;
let initialCpu;
let totalCpu;

function stats(samples) {
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  const rank = (q) => samples[Math.ceil(samples.length * q) - 1];
  return { n: samples.length, total: samples.reduce((a,b) => a + b, 0), p50: rank(0.5), p95: rank(0.95),
    ...(samples.length >= 100 ? { p99: rank(0.99) } : {}), max: samples.at(-1) };
}
function add(name, wallMs, cpuMs, bytes = 0, files = 0) {
  if (!Number.isFinite(wallMs) || wallMs < 0) return;
  if (!phases.has(name)) phases.set(name, { wall: [], cpu: [], bytes: 0, files: 0 });
  const v = phases.get(name);
  v.wall.push(wallMs);
  if (Number.isFinite(cpuMs)) v.cpu.push(cpuMs);
  v.bytes += bytes;
  v.files += files;
}
function begin(name) {
  if (!recording) return;
  const clock = performance.now();
  const cpu = process.cpuUsage();
  return (bytes = 0, files = 0, label = name) => {
    const use = process.cpuUsage(cpu);
    add(label, performance.now() - clock, (use.user + use.system) / 1000, bytes, files);
  };
}
const transport = channel('ferae.processing.transport');
transport.subscribe(event => {
  if (!recording) return;
  const { phase, operation, elapsedMs, cpuMs, bytes, files } = event;
  add('transport.' + operation + '.' + phase, elapsedMs, cpuMs, bytes, files);
  const mode = transportMode(phase,event);
  if (mode) add('mode.' + operation + '.' + phase + '.' + mode,elapsedMs,cpuMs,bytes,files);
});

// Wrap selected named function bodies after tsx has emitted JS. No argument,
// SQL value, file path, output content or environment secret is collected.
const trace = {
  'uploads/store': 'createUpload verifyChunk receiveChunk completeUpload claimUpload processNextUpload recoverAssembly promoteChunk syncAssets lockedTarget checkTarget',
  'imports/store': 'createBatch createImportBatch',
  'processing/files': 'assembleUpload',
  'processing/client': 'start runPrepared dispatch capabilities',
  'processing/structure': 'structureInput bindSourceStructure',
  'processing/artifacts': 'createUtf16Pool verifiedFile openUtf16Pool writeAll',
  'processing/text': 'splitSource',
  'research/sources': 'parseSource decodeSource',
  'research/structure': 'markdownStructure literalMarkdown bindStructure',
  'research/parsers': 'getRevision parseRevision',
  'research/worker': 'execute reconcileEnrichments',
  'research/indexer': 'saveBlocks runParse',
  'research/enrichment': 'lockPublishAccess enqueueEnrichments runEnrichment reconcileEnrichments',
  'research/jobs': 'claimJob renew assertJobAccess assertSourceJobActive checkpoint heartbeat finishJob',
  'research/publication-lease': 'assertPublishLease publishSourceIndex finishPublishedSource',
  'research/text': 'splitText tokenize prepareSearchText blockId',
  'db': 'transactionOn',
  'scheduling/budget': 'activeBudget lockBudget lockBatchBudget',
  'scheduling/external': 'reserveTool releaseTool',
  'access': 'getDocument getProject',
};
const hook = Symbol.for('ferae.disposable.import.trace');
globalThis[hook] = (name,call) => call ? observeReturn(begin(name),call) : begin(name);
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.startsWith('file:') || result.format !== 'module') return result;
    const key = relative(resolve('server'), fileURLToPath(url)).replaceAll('\\','/').replace(/\.[tj]s$/, '');
    if (!Object.hasOwn(trace, key)) return result;
    const names = new Set(trace[key].split(' '));
    const code = String(result.source);
    const tree = ts.createSourceFile('module.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const inserts = [];
    const record = 'globalThis[Symbol.for("ferae.disposable.import.trace")]';
    function visit(node) {
      if (key === 'research/structure' && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'parse' && /^(?:markdown|unified\()/.test(node.expression.expression.getText(tree))) {
        observed.add('research/structure.ast');
        inserts.push([node.getStart(tree),record + '("research/structure.ast",()=>']);
        inserts.push([node.end,')']);
      }
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
          !node.asteriskToken && node.body && node.name && names.has(node.name.getText(tree))) {
        // Both the pool and worker forward runPrepared synchronously. Keep
        // their elapsed spans separate and stop each when its Promise settles.
        const method = node.name.getText(tree);
        const forwarded = key === 'processing/client' && method === 'runPrepared';
        const worker = forwarded && node.body.getText(tree).includes('this.dispatch(');
        const name = key + '.' + (worker ? 'workerPrepared' : method);
        observed.add(name);
        const asyncFn = node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
        if (forwarded && !asyncFn) {
          inserts.push([node.body.getStart(tree)+1, 'return ' + record + '(' + JSON.stringify(name) + ',()=>{']);
          inserts.push([node.body.end-1,'});']);
          return;
        }
        const start = 'const __traceEnd=globalThis[Symbol.for("ferae.disposable.import.trace")](' + JSON.stringify(name) + ');try{';
        // Await returned promises here so the recorded duration includes the final I/O.
        inserts.push([node.body.getStart(tree)+1, start + (asyncFn ? 'return await(async()=>{' : '')]);
        inserts.push([node.body.end-1, (asyncFn ? '})();' : '') + '}finally{__traceEnd?.()}']);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    let instrumented = code;
    for (const [at, value] of inserts.sort((a,b) => b[0]-a[0])) {
      instrumented = instrumented.slice(0,at) + value + instrumented.slice(at);
    }
    return { ...result, source: instrumented };
  },
});

// SQL is classified locally into broad statement groups. Handles the callback
// path used by pg.Pool.query as well as client.query promises.
let queryCount = 0, writeStatements = 0, failedStatements = 0;
function trackPg(proto,key) {
  const previous = proto[key];
  proto[key] = function(...args) {
    if (!recording) return previous.apply(this,args);
    const query = key === 'query';
    const info = query && importQuery(args[0]?.text ?? args[0]);
    if (query) {
      queryCount++;
      if (info.write) writeStatements++;
    }
    const stop = begin(query ? 'sql.' + info.group : 'pool.acquire');
    const write = info?.write ? begin('database.write-statement') : undefined;
    const claim = info?.group === 'claim' ? begin('database.claim') : undefined;
    let settled = false;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      if (query && error) failedStatements++;
      stop();
      write?.();
      if (claim) claim(0,0,error ? 'database.claim.error' :
        result?.rows?.[0]?.id ? 'database.claim.granted' :
        result?.rows?.length ? 'database.claim.recheck' : 'database.claim.empty');
    }
    const cb = args.at(-1);
    if (typeof cb === 'function') args[args.length-1] = function(...result) {
      finish(...result);
      return cb.apply(this,result);
    };
    let outcome;
    try { outcome = previous.apply(this,args); }
    catch (error) { finish(error); throw error; }
    if (typeof cb !== 'function') {
      if (outcome?.then) outcome.then(value => finish(null,value),error => finish(error));
      else finish(null,outcome);
    }
    return outcome;
  };
}
trackPg(pg.Client.prototype,'query');
trackPg(pg.Pool.prototype,'connect');

const bytes = x => typeof x === 'string' ? Buffer.byteLength(x) : ArrayBuffer.isView(x) ? x.byteLength : 0;
const created = { temporary_directories:0, upload_parts:0, worker_scratch:0, other_exclusive:0 };
function countFile(file) {
  const path = String(file);
  if (path.endsWith('.part')) created.upload_parts++;
  else if (path.includes('/.processing-')) created.worker_scratch++;
  else created.other_exclusive++;
}
function trackStream(target,key) {
  const original = target[key];
  if (!original) return;
  target[key] = function(...args) {
    const stop = begin('fs.' + key);
    const stream = original.apply(this,args);
    if (stop) {
      const output = key === 'createWriteStream';
      let files = 0;
      if (output && exclusiveCreation(args[1]?.flags) && args[1]?.fd == null) {
        stream.once('open', () => { files++; countFile(args[0]); });
      }
      stream.once('close', () => stop((output ? stream.bytesWritten : stream.bytesRead) ?? 0,files));
    }
    return stream;
  };
}
for (const key of ['createWriteStream','createReadStream']) trackStream(nativeFs,key);
const fsync = nativeFs.fsync;
nativeFs.fsync = function(fd,cb) {
  const stop = begin('fs.callback-sync');
  if (!stop || typeof cb !== 'function') return fsync.call(this,fd,cb);
  return fsync.call(this,fd,function(...args) { stop(); return cb.apply(this,args); });
};
function trackIO(target,key) {
  const original = target[key];
  if (typeof original !== 'function') return;
  target[key] = async function(...args) {
    const stop = begin('fs.' + key);
    let result, files = 0, success = false;
    try {
      result = await original.apply(this,args);
      success = true;
      if (stop && key === 'mkdtemp') { files++; created.temporary_directories++; }
      const flags = key === 'open' ? args[1] : key === 'writeFile' && target === fs ? args[2]?.flag : undefined;
      if (stop && exclusiveCreation(flags)) { files++; countFile(args[0]); }
      if (key === 'open' && result) {
        trackStream(result,'createReadStream');
        for (const method of ['read','readFile','write','writeFile','sync','datasync','close']) trackIO(result,method);
      }
      return result;
    } finally {
      const n = result?.bytesRead ?? result?.bytesWritten ?? (key==='readFile' ? bytes(result) :
        key==='writeFile' ? bytes(args[target===fs ? 1 : 0]) : 0);
      stop?.(success ? n : 0, files);
    }
  };
}
for (const key of ['readFile','writeFile','open','mkdtemp','mkdir','rm','rename','readdir','stat']) trackIO(fs,key);
const createHash = crypto.createHash;
crypto.createHash = function(name,...args) {
  const hash = createHash.call(this,name,...args);
  if (recording && name==='sha256') {
    const update = hash.update;
    hash.update = function(data,...rest) {
      const end = begin('integrity.sha256-update');
      try { return update.call(this,data,...rest); }
      finally { end?.(bytes(data)); }
    };
  }
  return hash;
};
syncBuiltinESMExports();
// Count selected copy/encoding operations. These are logical bytes and may
// traverse several layers, never an estimate of disk or network traffic.
function wrapSync(target,key,select) {
  const original = target[key];
  target[key] = function(...args) {
    const label = recording && select(args);
    if (!label) return original.apply(this,args);
    const end = begin(label);
    let result;
    try { result = original.apply(this,args); return result; }
    finally { end(bytes(key === 'parse' ? args[0] : result)); }
  };
}
wrapSync(Buffer,'concat',()=>'copy.buffer-concat');
wrapSync(Buffer,'from',([value,encoding])=> typeof value==='string' && value.length>=128 &&
  (encoding==='utf16le' ? 'encoding.utf16le' : !encoding || encoding==='utf8' ? 'encoding.utf8' : null));
wrapSync(JSON,'stringify',([v])=> v && typeof v==='object' && 'encoding.serialize');
wrapSync(JSON,'parse',([v])=> v?.length>=128 && 'encoding.deserialize');

const loop = monitorEventLoopDelay({resolution: 10});
function collect(entries) {
  for (const e of entries) {
    if (started && e.startTime >= started && (!finished || e.startTime<=finished)) add('node.gc',e.duration);
  }
}
const observer = new PerformanceObserver(list => collect(list.getEntries()));
observer.observe({entryTypes:['gc']});
// Start a single post-window read in the exact disposable schema while
// the benchmark performs its normal, untimed integrity checks.
async function firstAttempts() {
  const url = new URL(process.env.DATABASE_URL);
  assert.match(url.searchParams.get('options'),/^-csearch_path=(?:import_scale_|import_complex_)[0-9a-f]{32},public$/);
  const client = new pg.Client({connectionString:url.href});
  try {
    await client.connect();
    const { rows } = await client.query("SELECT coalesce(j.payload->>'target',j.kind) AS stage," +
      " extract(epoch FROM a.started_at-j.created_at)::float8*1000 AS ms FROM research_job_attempts a" +
      " JOIN research_jobs j ON j.id=a.job_id WHERE j.queue='batch' AND a.attempt=1");
    const groups = Object.groupBy(rows,row => row.stage);
    return Object.fromEntries(['parse','structure','lexical'].map(stage => {
      assert.equal(groups[stage]?.length,fileCount);
      return [stage,stats(groups[stage].map(row => row.ms))];
    }));
  } finally { await client.end(); }
}
let initialQueue;
const write = process.stdout.write;
process.stdout.write = function(chunk,...args) {
  if (typeof chunk==='string' && chunk.startsWith('{"event":"timing_started"')) {
    assert.ok(!started);
    started=performance.now(); initialCpu=process.cpuUsage(); loop.enable(); recording=true;
  }
  if (typeof chunk==='string' && chunk.startsWith('{"event":"timing_finished"')) {
    recording=false; totalCpu=process.cpuUsage(initialCpu); finished=performance.now(); loop.disable();
    const pending = firstAttempts().then(data => { initialQueue = data; });
    globalThis[Symbol.for('ferae.disposable.import.queue')] = pending;
    void pending.catch(() => {
      process.stderr.write('Failed to read first attempts from the disposable import schema.\n');
      process.exitCode = 1;
    });
  }
  return write.call(this,chunk,...args);
};
process.once('exit', code => {
  if (code!==0) return;
  collect(observer.takeRecords());
  observer.disconnect();
  assert.ok(started && finished && !recording && queryCount>0);
  const data = Object.fromEntries([...phases].map(([key,row])=>[key,
    {elapsed_ms:stats(row.wall), process_cpu_ms:stats(row.cpu), bytes:row.bytes, files:row.files}]));
  for (const key of ['uploads/store.createUpload','research/jobs.claimJob','research/indexer.runParse',
    'research/structure.markdownStructure','research/enrichment.runEnrichment','sql.commit','pool.acquire']) {
    assert.ok(data[key]?.elapsed_ms.n, 'Missing import probe: '+key);
  }
  assert.ok(initialQueue, 'Missing first-attempt waits');
  assert.deepEqual(identity(),pinned,'The application, driver, instrumentation or worker changed');
  assert.equal(data['database.write-statement']?.elapsed_ms.n,writeStatements);
  assert.equal(Object.entries(data).filter(([key]) => key.startsWith('sql.'))
    .reduce((n,[,row]) => n + row.elapsed_ms.n,0),queryCount);
  if (complex) {
    assert.equal(data['research/structure.ast']?.elapsed_ms.n,1,'Exactly one full Markdown parse required');
    assert.equal(data['research/structure.literalMarkdown']?.elapsed_ms.n,fileCount);
    assert.equal(data['database.claim.granted']?.elapsed_ms.n,fileCount*3);
    assert.ok(data['sql.claim-budget-lock']?.elapsed_ms.n);
    assert.ok(created.upload_parts >= fileCount);
    assert.equal(data['sql.staging-ddl']?.elapsed_ms.n,1);
    assert.ok(data['sql.stage']?.elapsed_ms.n > 1, 'Multiple temporary inserts required');
    assert.equal(data['sql.publish-blocks'].elapsed_ms.n,fileCount);
    if (pinned.worker_sha256) {
      assert.equal(data['processing/client.runPrepared'].elapsed_ms.n,fileCount);
      assert.equal(data['processing/client.workerPrepared'].elapsed_ms.n,fileCount);
      assert.ok(data['mode.assemble.start.initial']);
      assert.ok(data['mode.assemble.start.reused']);
      for (const mode of ['inline','file']) assert.ok(data['mode.split_utf16_source_v1.ipc.' + mode]);
    }
  }
  const meta={schema:1,diagnostic:true,...pinned,fixture:complex ? 'complex' : 'scale',
    initial_queue_ms:initialQueue,exclusive_creations:created,
    files:fileCount,node:process.version,wall_ms:finished-started,process_cpu_ms:(totalCpu.user+totalCpu.system)/1000,
    sql:{statements:queryCount,write_statements:writeStatements,failed_statements:failedStatements},gc_events:data['node.gc']?.elapsed_ms.n??0,
    event_loop_ms:{n:loop.count,p50:loop.percentile(50)/1e6,p95:loop.percentile(95)/1e6,...(loop.count >= 100 && { p99:loop.percentile(99)/1e6 }),max:loop.max/1e6},
    caveats:['Inclusive spans overlap. Never add wall and CPU columns or nested totals.',
      'CPU is process-wide over the span, including concurrent JS, excluding PostgreSQL and child processes.',
      'Logical bytes are sampled at named copy and encoding boundaries. Measure filesystem calls separately.',
      'Mode, write and claim outcome distributions overlap primary spans. SQL durations include driver and server waits.',
      'Successful exclusive creations count Node operations only. Stream bytes cover observed stream lifetimes.',
      'First-attempt queue waits are read after timing. They include time before any interrupted first attempt.',
      'The recording window is the unmodified timing_started to timing_finished interval.'],
    hooks:[...observed].sort(),phases:data};
  writeFileSync(output,JSON.stringify(meta,null,2)+'\n',{mode:0o600,flag:'wx'});
});
