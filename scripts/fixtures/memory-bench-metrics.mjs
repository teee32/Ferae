import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism, cpus, release } from 'node:os';
import { startTrace } from './memory-bench-trace.mjs';

export const round = n => Math.round(n * 1000) / 1000;
export const report = (event, data) => console.log(JSON.stringify({ event, ...data }));

export async function environment(lab, fields) {
  const { rows: [database] } = await lab.db.query(`SELECT current_setting('server_version') AS postgres,
    (SELECT extversion FROM pg_extension WHERE extname='vector') AS pgvector,
    current_setting('shared_buffers') AS buffers, current_setting('work_mem') AS work_mem,
    current_setting('max_parallel_workers_per_gather')::int AS per_gather,
    current_setting('max_parallel_workers')::int AS max_parallel_workers`);
  report('environment', { ...fields, node: process.version, linux: release(), cpu: cpus()[0].model,
    logical_cpus: availableParallelism(),
    affinity: readFileSync('/proc/self/status', 'utf8').match(/Cpus_allowed_list:\s*([^\s]+)/u)?.[1], ...database });
}

function percentiles(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const p = q => round(sorted[Math.ceil(sorted.length * q) - 1]);
  return { p50: p(0.5), p95: p(0.95), max: p(1) };
}

const ticks = Number(execFileSync('getconf', ['CLK_TCK']));
const page = Number(execFileSync('getconf', ['PAGESIZE']));
// Only sample the dedicated postmaster and its own backends. Walking the
// entire host /proc from the request event loop would distort short windows.
async function observer(monitor, postgres, linkTable) {
  let peak = 0, peakPg = 0, workerPeak = 0, leaderPeak = 0, parallelSamples = 0, samples = 0;
  const waits = { any_samples: 0, item_read_samples: 0, link_writer_samples: 0, max_sampled_ms: 0 };
  // Only the dedicated worker probe inspects waits. SQL text stays inside
  // PostgreSQL. The monitor obtains flags and durations, never statements.
  const locks = linkTable ? `,
    wait_event_type='Lock' AS waiting,
    wait_event_type='Lock' AND position('FROM memory_items m' in query)>0
      AND position('FOR SHARE OF m' in query)>0 AS item_read,
    CASE WHEN wait_event_type='Lock' THEN EXISTS (
      SELECT FROM pg_locks held WHERE held.pid=ANY(pg_blocking_pids(a.pid))
        AND held.granted AND held.relation=$1::oid AND held.mode='RowExclusiveLock'
    ) END AS link_writer,
    CASE WHEN wait_event_type='Lock' THEN (
      SELECT (1000*extract(epoch FROM clock_timestamp()-min(waitstart)))::float8
      FROM pg_locks WHERE pid=a.pid AND NOT granted
    ) END AS waited_ms` : '';
  async function snapshot() {
    const { rows } = await monitor.query(`SELECT pid,leader_pid,backend_type='parallel worker' AS parallel
      ${locks} FROM pg_stat_activity a`, linkTable ? [linkTable] : []);
    if (linkTable) {
      if (rows.some(r => r.waiting)) waits.any_samples++;
      const reads = rows.filter(r => r.item_read);
      if (reads.length) waits.item_read_samples++;
      if (reads.some(r => r.link_writer)) waits.link_writer_samples++;
      for (const r of reads) waits.max_sampled_ms = Math.max(waits.max_sampled_ms, round(r.waited_ms ?? 0));
    }
    const workers = rows.filter(row => row.parallel);
    const leaders = new Set(workers.map(row => row.leader_pid).filter(Boolean));
    samples++;
    if (workers.length) parallelSamples++;
    workerPeak = Math.max(workerPeak, workers.length);
    leaderPeak = Math.max(leaderPeak, leaders.size);
    let cpu = 0, rss = 0;
    for (const pid of [postgres, ...rows.map(row => row.pid)]) {
      try {
        const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ').map(Number);
        if (pid !== postgres && fields[1] !== postgres) continue;
        cpu += fields[11] + fields[12]; // utime + stime
        if (pid === postgres) cpu += fields[13] + fields[14]; // reaped backends
        rss += fields[21] * page;
      } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
    }
    peak = Math.max(peak, process.memoryUsage.rss());
    peakPg = Math.max(peakPg, rss);
    return cpu;
  }
  let pending, problem;
  const start = await snapshot(), node = process.cpuUsage();
  const timer = setInterval(() => {
    if (!pending && !problem) pending = snapshot().catch(error => { problem = error; })
      .finally(() => { pending = undefined; });
  }, 100);
  return async () => {
    clearInterval(timer);
    const { user, system } = process.cpuUsage(node);
    await pending;
    if (problem) throw problem;
    const end = await snapshot();
    assert.ok(end >= start && peakPg > 0);
    return { node_cpu_ms: round((user + system) / 1000), pg_cpu_ms: round((end - start) * 1000 / ticks),
      node_peak_rss: peak, pg_sum_peak_rss: peakPg, pg_parallel_peak: workerPeak,
      pg_leaders_peak: leaderPeak, parallel_samples: parallelSamples, samples, waits: linkTable ? waits : undefined };
  };
}

export async function measure(lab, name, concurrency, count, run, warm = true) {
  assert.ok(count >= concurrency && count % concurrency === 0);
  const { model: { state }, postgres, size } = lab;
  if (warm) await Promise.all(Array.from({ length: concurrency }, (_, i) => run(i)));
  const { chatCalls, embeddingCalls } = state;
  const stop = await observer(lab.monitor, postgres, lab.linkTable);
  const latency = [], tokens = [];
  let resources, ms, trace;
  try {
    if (lab.trace) trace = await startTrace(lab.trace);
    const start = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
      for (let i = worker; i < count; i += concurrency) {
        const before = performance.now();
        const cost = await run(i);
        latency.push(round(performance.now() - before));
        trace?.request(before, latency.at(-1), worker);
        if (typeof cost === 'number') tokens.push(cost);
      }
    }));
    ms = performance.now() - start;
  } finally {
    try { resources = await stop(); }
    finally { if (trace) report('trace', { name, ...await trace.stop() }); }
  }
  const result = { name, size, concurrency, count, ms: round(ms), rps: round(count * 1000 / ms),
    latency_ms: percentiles(latency), tokens: tokens.length ? percentiles(tokens) : undefined,
    chat: state.chatCalls - chatCalls, embeddings: state.embeddingCalls - embeddingCalls,
    ...resources, latency };
  report('measure', result);
  return result;
}

export async function spaceUsed(lab, label) {
  const { rows } = await lab.db.query(`SELECT relname,pg_total_relation_size(oid)::float8 AS bytes,
      pg_indexes_size(oid)::float8 AS indexes FROM pg_class
    WHERE relkind='r' AND relnamespace=current_schema()::regnamespace AND left(relname,7)='memory_'
    ORDER BY relname`);
  const { rows: [totals] } = await lab.db.query(`SELECT pg_database_size(current_database())::float8 AS db,
    pg_current_wal_insert_lsn() AS lsn, (SELECT count(*)::int FROM memory_uses) AS uses,
    (SELECT count(*)::int FROM memory_items) AS items,
    (SELECT count(*)::int FROM memory_versions) AS versions,
    (SELECT count(*)::int FROM model_usage) AS model_usage`);
  report('storage', { label, size: lab.size, disk: lab.disk(), ...totals, bytes: rows.reduce((n, r) => n + r.bytes, 0), rows });
}

// Use the actual production SQL and bindings. Do not log plans, parameters,
// bodies, IDs or URLs. Only aggregate the candidate and source prefilter scans.
export async function explain(lab, mode, q) {
  const { candidates } = await import('../../server/memory/query.ts');
  const { limitVectorWorkers } = await import('../../server/memory/vectors.ts');
  const { actor: { user, settings }, scope } = lab.cases[0];
  const plans = [];
  const client = await lab.db.connect();
  const probe = {
    async query(sql, values) {
      assert.match(sql.trim(), /^\(*\s*(SELECT|WITH)\s/u);
      const { rows } = await client.query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + sql, values);
      const [{ Plan: plan, 'Execution Time': ms }] = rows[0]['QUERY PLAN'];
      const scans = [], parallel = [];
      function visit(node) {
        if (node['Workers Planned']) parallel.push({ planned: node['Workers Planned'], launched: node['Workers Launched'] });
        if (node['Relation Name'] || node['Index Name']) scans.push({
          type: node['Node Type'], relation: node['Relation Name'], index: node['Index Name'],
          rows: node['Actual Rows'], removed: node['Rows Removed by Filter'], loops: node['Actual Loops'],
        });
        node.Plans?.forEach(visit);
      }
      visit(plan);
      plans.push({ ms, hits: plan['Shared Hit Blocks'], reads: plan['Shared Read Blocks'],
        temp: plan['Temp Written Blocks'], parallel, scans });
      return { rows: [] };
    },
  };
  try {
    await client.query('BEGIN READ ONLY');
    // The historical pre-tuning snapshot has no transaction-local limit.
    if (mode !== 'fulltext' && limitVectorWorkers) await limitVectorWorkers(client);
    const { rows: [{ per_gather }] } = await client.query(
      "SELECT current_setting('max_parallel_workers_per_gather')::int AS per_gather");
    await candidates(probe, user, {
      projectId: scope.project_id, agentId: scope.agent_id, mode, q, settings,
      vector: mode === 'fulltext' ? undefined : { revision: lab.embedding.id, space: lab.space,
        vector: Array.from({ length: lab.model.state.dimensions }, (_, i) => Number(i === 1)) },
    });
    report('explain', { size: lab.size, mode, q, per_gather, plans });
  } finally {
    try { await client.query('ROLLBACK'); }
    finally { client.release(); }
  }
}
