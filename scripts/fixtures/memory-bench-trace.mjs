import { existsSync, readFileSync } from 'node:fs';

// Additional diagnostics run separately from the main comparison. Install
// the optional PostgreSQL contrib extension only in the disposable cluster.
export async function attachTrace(lab, cleanup) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  cleanup.defer(() => client.end());
  await client.query('CREATE EXTENSION pgstattuple WITH SCHEMA public');
  lab.trace = { client };
  const { rows: [settings] } = await client.query(`SELECT current_setting('gin_pending_list_limit') AS gin_limit,
    current_setting('block_size')::int AS block_bytes`);
  return settings;
}

// Fixed names only. Neither the query texts nor connection data leave PG.
const stats = `WITH busy AS MATERIALIZED (
    SELECT query FROM pg_stat_activity WHERE pid<>pg_backend_pid()
      AND datname=current_database() AND state='active'
  )
  SELECT f.pending_pages AS ft_pages,f.pending_tuples::int AS ft_rows,
    t.pending_pages AS tri_pages,t.pending_tuples::int AS tri_rows,
    (SELECT count(*)::int FROM busy) AS active,
    EXISTS(SELECT FROM busy WHERE query LIKE '%WITH recent AS MATERIALIZED%') AS linking
  FROM pgstatginindex('memory_fts') f,pgstatginindex('memory_substring') t`;

export async function startTrace(trace) {
  const samples = [], slow = [];
  const path = '/sys/fs/cgroup/cpu.stat';
  const hasQuota = existsSync(path);
  const origin = trace.origin = performance.now();
  let pending, error;
  async function sample() {
    const start = performance.now();
    const { rows: [row] } = await trace.client.query(stats);
    const throttled = hasQuota ? readFileSync(path, 'utf8').match(/^nr_throttled (\d+)$/mu)?.[1] : undefined;
    samples.push({ start: Math.round(start - origin), end: Math.round(performance.now() - origin),
      ...row, throttled: throttled ? Number(throttled) : undefined });
  }
  await sample();
  const timer = setInterval(() => {
    if (!pending && !error) pending = sample().catch(e => { error = e; }).finally(() => { pending = undefined; });
  }, 100);
  return {
    request(start, duration, worker) {
      if (duration >= 250) slow.push({ start: Math.round(start - origin), ms: duration, worker });
    },
    async stop() {
      clearInterval(timer);
      await pending;
      if (error) throw error;
      await sample();
      return { samples, slow };
    },
  };
}
