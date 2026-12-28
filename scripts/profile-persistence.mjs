// Diagnostic only. Exercise production scheduling and publication on real stored
// revisions. The upload/restart acceptance benchmark remains a separate run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const { values } = parseArgs({ options: {
  files: { type: 'string', default: '24' }, blocks: { type: 'string', default: '100' },
  projects: { type: 'string', default: '0' }, shared: { type: 'boolean', default: false }, plain: { type: 'boolean', default: false },
} });
const files = Number(values.files), blocks = Number(values.blocks), projects = Number(values.projects);
assert.ok(Number.isSafeInteger(files) && files > 0 && files <= 1000);
assert.ok(Number.isSafeInteger(blocks) && blocks > 0 && blocks <= 4096 && files * blocks <= 100000);
assert.ok(Number.isSafeInteger(projects) && projects >= 0 && projects <= 10000);

function stats(list) {
  if (!list.length) return { n: 0 };
  list.sort((a, b) => a - b);
  const rank = p => +list[Math.ceil(p * list.length) - 1].toFixed(3);
  return { n: list.length, sum: +list.reduce((a, b) => a + b, 0).toFixed(3),
    p50: rank(0.5), p95: rank(0.95), p99: rank(0.99), max: rank(1) };
}

// A local postmaster owns its backend and auxiliary processes directly.
// Sampling is opt-in and must match this database's actual backend.
async function clusterSampler(observer) {
  if (!process.env.FERAE_BENCH_POSTGRES_PID) return;
  const root = Number(process.env.FERAE_BENCH_POSTGRES_PID);
  assert.ok(Number.isSafeInteger(root) && root > 1 && process.platform === 'linux');
  const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
  const fieldsOf = stat => stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const parent = fieldsOf(await readFile('/proc/' + observer.processID + '/stat', 'utf8'))[1];
  assert.equal(Number(parent), root, 'Postmaster must own this observer connection');
  // Restricted kernels can omit /proc/PID/task/PID/children. The server
  // still knows its own backend and auxiliary process IDs.
  const children = async () => (await observer.query('SELECT pid FROM pg_stat_activity')).rows.map(row => row.pid);
  let hasIo = true;
  const readIo = async path => {
    if (!hasIo) return '';
    try { return await readFile(path + '/io', 'utf8'); }
    catch (error) {
      if (!['EACCES','EPERM'].includes(error.code)) throw error;
      hasIo = false;
      return '';
    }
  };
  const first = new Map(), last = new Map();
  let samples = 0, peak = 0;
  async function capture() {
    let rss = 0;
    await Promise.all([root, ...await children()].map(async pid => {
      const path = '/proc/' + pid;
      try {
        const [stat, status, io] = await Promise.all([readFile(path + '/stat', 'utf8'), readFile(path + '/status', 'utf8'), readIo(path)]);
        const fields = fieldsOf(stat);
        if (pid !== root && Number(fields[1]) !== root) return;
        const key = pid + ':' + fields[19];
        const counters = {
          cpu_ms: (Number(fields[11]) + Number(fields[12])) * 1000 / hz,
          read_bytes: Number(io.match(/^read_bytes:\s+(\d+)/m)?.[1]), write_bytes: Number(io.match(/^write_bytes:\s+(\d+)/m)?.[1]),
        };
        if (!samples) first.set(key, counters);
        last.set(key, counters);
        rss += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024;
      } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
    }));
    peak = Math.max(peak, rss);
    samples++;
  }
  await capture();
  return { capture, async finish() {
    await capture();
    const totals = { cpu_ms: 0, read_bytes: 0, write_bytes: 0 };
    for (const [id, row] of last) for (const key of Object.keys(totals)) totals[key] += row[key] - (first.get(id)?.[key] ?? 0);
    if (!hasIo) { totals.read_bytes = null; totals.write_bytes = null; }
    return { samples, observed_processes: last.size, peak_sum_rss_bytes: peak, ...totals };
  } };
}

const categories = [
  ['reconcile', /FOR SHARE OF d,r,i SKIP LOCKED/], ['source_active', /AS due,u.role,d.owner_id/],
  ['claim', /queue_turns/], ['finish', /UPDATE research_job_attempts a SET status/],
  ['checkpoint', /SET progress=\$3/], ['renew', /SET lease_until=/],
  ['stage_ddl', /CREATE TEMP TABLE/], ['publish_blocks', /^INSERT INTO source_blocks/],
  ['stage', /processing_source_blocks/], ['lexical', /INSERT INTO source_lexical_indexes/],
  ['enrichment_marker', /INSERT INTO document_enrichments/], ['read_blocks', /FROM source_blocks/],
  ['queue_enrichment', /INSERT INTO research_jobs|UPDATE research_jobs SET status='cancelled'/],
  ['lock_projects', /FROM projects .*FOR SHARE/], ['lock_members', /FROM project_members .*FOR SHARE/],
  ['lock_access', /FROM (users|documents|project_documents) .*FOR SHARE/],
  ['access', /can_reparse|FROM users|FROM projects|FROM project_members/],
  ['lease', /lease_until>clock_timestamp/], ['revision', /document_revisions|document_indexes/],
  ['begin', /^BEGIN/], ['commit', /^COMMIT/], ['rollback', /^ROLLBACK/],
];

// pg.Pool.query uses callbacks. Explicitly checked out clients use promises.
// Instrument each client once and never emit SQL text, parameters or data.
function observe(pool) {
  const groups = new Map(), checkout = [], transactions = [];
  const connect = pool.connect.bind(pool);
  let active = false, peakWaiting = 0, projectPlan;
  pool.connect = callback => {
    if (!active) return connect(callback);
    const start = performance.now();
    const record = () => checkout.push(performance.now() - start);
    const result = callback ? connect((...args) => { record(); callback(...args); })
      : connect().then(client => { record(); return client; });
    peakWaiting = Math.max(peakWaiting, pool.waitingCount);
    return result;
  };
  pool.on('connect', client => {
    const query = client.query.bind(client);
    let began;
    client.query = (...args) => {
      if (!active) return query(...args);
      const sql = (args[0].text ?? args[0]).trim().replace(/\s+/g, ' ');
      const key = categories.find(([, pattern]) => pattern.test(sql))?.[0] ?? 'other';
      if (key === 'lock_projects' && !projectPlan && !/\b(UPDATE|DELETE|INSERT)\b/i.test(sql)) {
        projectPlan = { sql, params: args[0].values ?? args[1] };
      }
      if (!groups.has(key)) groups.set(key, { ms: [], rows: 0, sent: 0, received: 0, errors: 0 });
      const group = groups.get(key);
      const socket = client.connection.stream;
      const sent = socket.bytesWritten, received = socket.bytesRead;
      const start = performance.now();
      if (key === 'begin') began = start;
      const record = (error, result) => {
        const now = performance.now();
        group.ms.push(now - start);
        if (error) group.errors++;
        group.rows += result?.rowCount ?? 0;
        group.sent += socket.bytesWritten - sent;
        group.received += socket.bytesRead - received;
        if (began && ['commit', 'rollback'].includes(key)) { transactions.push(now - began); began = undefined; }
      };
      if (typeof args.at(-1) === 'function') {
        const done = args.pop();
        return query(...args, (error, result) => { record(error, result); done(error, result); });
      }
      return query(...args).then(result => { record(null, result); return result; }, error => { record(error); throw error; });
    };
  });
  return {
    start() { active = true; },
    async finish() {
      active = false;
      let explain;
      if (projectPlan) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + projectPlan.sql, projectPlan.params);
          const { Plan: plan, 'Execution Time': execution_ms } = result.rows[0]['QUERY PLAN'][0];
          explain = { execution_ms, rows: plan['Actual Rows'], hits: plan['Shared Hit Blocks'], reads: plan['Shared Read Blocks'] };
        } finally { await client.query('ROLLBACK'); client.release(); }
      }
      return {
        queries: [...groups.values()].reduce((n, item) => n + item.ms.length, 0),
        checkout_ms: stats(checkout), transaction_ms: stats(transactions), peak_waiting: peakWaiting,
        by_sql: Object.fromEntries([...groups].map(([key, { ms, ...rest }]) => [key, { ms: stats(ms), ...rest }])),
        project_lock_explain_after_run: explain,
      };
    },
  };
}

const schema = 'persistence_' + randomUUID().replaceAll('-', '');
const observer = new pg.Client({ connectionString: process.env.DATABASE_URL });
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set('options', '-csearch_path=' + schema + ',public');
url.searchParams.set('application_name', schema);
const directory = await mkdtemp(join(tmpdir(), 'ferae-persistence-'));
Object.assign(process.env, { DATABASE_URL: url.href, DATA_DIR: directory, INDEX_ENRICHMENT_ENABLED: 'true' });
for (const module of ['TEXT', 'STRUCTURE', 'FILE', 'EPUB', 'PDF_TEXT']) process.env['FERAE_' + module + '_PROCESSOR'] = 'legacy';
let connected = false, created = false, stop, pool;
try {
  await observer.connect(); connected = true;
  await observer.query('CREATE SCHEMA ' + schema); created = true;
  await observer.query('SET search_path=' + schema + ',public');
  await observer.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  const { db, migrate } = await import('../server/db.ts'); pool = db;
  const monitor = values.plain ? null : observe(db);
  const { enqueueParse } = await import('../server/research/enqueue.ts');
  const { startResearchWorker } = await import('../server/research/worker.ts');
  const { digest, blockId } = await import('../server/research/text.ts');
  const { parseSource } = await import('../server/research/sources.ts');
  await migrate();
  const workspace = randomUUID(), user = randomUUID(), owner = values.shared ? randomUUID() : user, project = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Profile')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Profile','member')", [user, workspace]);
  if (values.shared) {
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Author','member')", [owner, workspace]);
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Linked')", [project, workspace, owner]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, user]);
  }
  if (projects) await db.query(`INSERT INTO projects(id,workspace_id,owner_id,title)
    SELECT gen_random_uuid(),$1,$2,'Unrelated' FROM generate_series(1,$3)`, [workspace, user, projects]);
  const inputs = [];
  for (let i = 0; i < files; i++) {
    const id = randomUUID(), revision = randomUUID(), filename = 'scale-' + String(i).padStart(4, '0') + '.md';
    const path = join(directory, filename);
    const text = Array.from({ length: blocks }, (_, k) => {
      const prefix = 'File ' + String(i).padStart(4, '0') + ' block ' + String(k).padStart(4, '0') + ' 中文😀 ';
      return (prefix + 'research blade cooling heat transfer evidence '.repeat(30)).slice(0, 1098) + '\n\n';
    }).join('');
    const hash = digest(text);
    await writeFile(path, text);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,$4,'markdown')", [id, workspace, owner, filename]);
    if (values.shared) await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, id]);
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
      VALUES($1,$2,$3,$4,'text/markdown',$5,$6)`, [revision, id, hash, filename, path, Buffer.byteLength(text)]);
    await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, id]);
    inputs.push({ id, revision, hash, filename, path });
  }
  const before = (await observer.query(`SELECT pg_current_wal_insert_lsn() AS lsn, current_setting('server_version') AS postgres,
    current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit`)).rows[0];
  const polls = [];
  const cluster = values.plain ? undefined : await clusterSampler(observer);
  let lastCapture = performance.now(), peakRss = 0;
  monitor?.start();
  const cpu = process.cpuUsage(), start = performance.now();
  for (const { id, revision } of inputs) await enqueueParse(id, revision, user);
  const queued = performance.now();
  stop = await startResearchWorker();
  for (;;) {
    const state = (await observer.query(`SELECT count(*) FILTER (WHERE status='succeeded')::int AS done,
      count(*) FILTER (WHERE status NOT IN ('succeeded','running','queued'))::int AS failed,
      (SELECT count(*)::int FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock') AS blocked
      FROM research_jobs`, [schema])).rows[0];
    polls.push(state.blocked);
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
    if (cluster && performance.now() - lastCapture >= 100) {
      await cluster.capture();
      lastCapture = performance.now();
    }
    assert.equal(state.failed, 0);
    if (state.done === files * 3) break;
    assert.ok(performance.now() - start < 30 * 60_000, 'Durable queue timeout');
    await delay(20);
  }
  await stop(); stop = undefined;
  const duration = performance.now() - start, cpuDelta = process.cpuUsage(cpu);
  const wal = Number((await observer.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1) AS bytes', [before.lsn])).rows[0].bytes);
  const cluster_resources = await cluster?.finish();
  const diagnostics = await monitor?.finish();
  // Flush each application backend's local counters without resetting global
  // statistics. The schema is unique, so all research_jobs writes are ours.
  const clients = await Promise.all(Array.from({ length: db.totalCount }, () => db.connect()));
  try { await Promise.all(clients.map(client => client.query('SELECT pg_stat_force_next_flush()'))); }
  finally { for (const client of clients) client.release(); }
  const writes = (await observer.query(`SELECT relname, n_tup_ins::int AS inserted,n_tup_upd::int AS updated,n_tup_del::int AS deleted
    FROM pg_stat_user_tables WHERE schemaname=$1 AND relname IN ('research_jobs','source_blocks','source_lexical_indexes','document_enrichments')
    ORDER BY relname`, [schema])).rows;
  const latency = {};
  const attempts = (await observer.query(`SELECT coalesce(j.payload->>'target','parse') AS target,
    extract(epoch FROM (a.finished_at-a.started_at))*1000 AS ms, extract(epoch FROM (a.started_at-j.created_at))*1000 AS wait
    FROM research_job_attempts a JOIN research_jobs j ON a.job_id=j.id WHERE a.status='succeeded'`)).rows;
  assert.equal(attempts.length, files * 3);
  for (const target of ['parse', 'structure', 'lexical']) {
    const jobs = attempts.filter(j => j.target === target);
    assert.equal(jobs.length, files);
    latency[target] = { run_ms: stats(jobs.map(j => Number(j.ms))), wait_ms: stats(jobs.map(j => Number(j.wait))) };
  }
  for (const item of inputs) {
    const text = await readFile(item.path, 'utf8');
    assert.equal(digest(text), item.hash);
    const parsed = parseSource(text, item.filename, 'markdown').map(b => ({ ...b, locator: { ...b.locator, revision_id: item.revision } }));
    assert.equal(parsed.length, blocks);
    const check = (await observer.query(`SELECT i.fingerprint,
      (SELECT count(*)::int FROM document_enrichments e WHERE e.revision_id=i.revision_id AND e.source_fingerprint=i.fingerprint AND e.block_count=$2) AS markers,
      (SELECT array_agg(b.id ORDER BY b.ordinal) FROM source_blocks b JOIN source_lexical_indexes l ON l.block_id=b.id AND b.content_hash=l.content_hash WHERE b.revision_id=i.revision_id) AS ids
      FROM document_indexes i WHERE i.revision_id=$1`, [item.revision, blocks])).rows[0];
    assert.equal(check.fingerprint, digest(JSON.stringify(parsed))); assert.equal(check.markers, 2);
    assert.deepEqual(check.ids, parsed.map((b, i) => blockId(item.revision, i, b.text)));
  }
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  console.log(JSON.stringify({
    git_sha: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain', '--untracked-files=no')),
    node: process.version, postgres: before.postgres, fsync: before.fsync, synchronous_commit: before.synchronous_commit,
    files, blocks_per_file: blocks, unrelated_projects: projects, shared: values.shared, pool_max: db.options.max, jobs: attempts.length,
    corpus_sha256: digest(inputs.map(i => i.hash).join('\n')), wall_ms: duration, enqueue_ms: queued - start,
    app_peak_rss_bytes: peakRss, cluster_resources, app_cpu_ms: (cpuDelta.user + cpuDelta.system) / 1000, cluster_wal_bytes: wal, lock_polls: stats(polls), latency, writes, diagnostics,
  }, null, 2));
} finally {
  await stop?.();
  await pool?.end();
  if (created) await observer.query('DROP SCHEMA ' + schema + ' CASCADE');
  if (connected) await observer.end();
  await rm(directory, { recursive: true, force: true });
}
