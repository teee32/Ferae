// Optional diagnostic for a private benchmark cluster only. SQL text stays
// in the observer. Archive fixed categories and additive counters, never
// parameter values, user IDs, query IDs, statements or example rows.
import assert from 'node:assert/strict';
import { importQuery } from './profile-import-probes.mjs';

const metrics = ['plans','calls','total_plan_time','total_exec_time','rows',
  'shared_blks_hit','shared_blks_read','shared_blks_dirtied','shared_blks_written',
  'local_blks_hit','local_blks_read','local_blks_dirtied','local_blks_written',
  'temp_blks_read','temp_blks_written','wal_records','wal_fpi','wal_bytes'];
const sql = `SELECT s.queryid::text, s.query, ${metrics.map(k => 's.'+k).join(',')},
  i.stats_reset::text AS reset, i.dealloc, statement_timestamp()::text AS sampled_at,
  current_setting('pg_stat_statements.track_planning') AS planning
  FROM public.pg_stat_statements_info i CROSS JOIN public.pg_stat_statements s
  WHERE s.toplevel AND s.dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
  AND s.userid=(SELECT oid FROM pg_roles WHERE rolname=current_user)`;

function category(statement) {
  assert.ok(typeof statement === 'string' && statement.length > 0, 'Missing query text');
  const q = statement.trim().toLowerCase().replace(/\s+/g, ' ');
  if (/\bpg_stat_\w+|pg_current_wal_insert_lsn\(/.test(q)) return 'observation';
  if (q.includes('pg_advisory_xact_lock(') && q.includes('as deep')) return 'claim-budget-lock';
  if (q.startsWith('select ') && q.includes('lease_until') && q.includes(' as due') &&
      q.includes('from research_jobs')) return q.includes('join users') ? 'source-access' : 'lease-read';
  return importQuery(q).group;
}

export async function statementSnapshot(client) {
  const started = performance.now();
  const { rows } = await client.query(sql);
  const fetched = performance.now();
  assert.ok(rows.length, 'pg_stat_statements must be active on the disposable database');
  const { reset, dealloc, planning, sampled_at } = rows[0];
  assert.equal(planning, 'on', 'Enable planning statistics in the disposable cluster');
  assert.equal(String(dealloc),'0','Statement tracking capacity exceeded');
  const entries = new Map();
  for (const row of rows) {
    assert.ok(row.queryid && !entries.has(row.queryid), 'Missing or duplicate statement identifier');
    const counters = {};
    for (const key of metrics) {
      const value = row[key];
      assert.ok(value != null && Number.isFinite(+value) && +value >= 0, 'Invalid pg_stat_statements counter');
      counters[key] = +value;
    }
    entries.set(row.queryid,{ group:category(row.query), counters });
  }
  return { reset, entries, sampled_at, fetch_ms:fetched-started, classify_ms:performance.now()-fetched };
}

export function statementWindow(before, after) {
  assert.equal(after.reset,before.reset,'Statements were reset');
  for (const id of before.entries.keys()) assert.ok(after.entries.has(id),'Missing statement after measurement');
  const groups = {};
  for (const [id,{ group, counters }] of after.entries) {
    const previous = before.entries.get(id);
    if (previous) assert.equal(previous.group,group,'Statement category changed');
    const delta = {};
    for (const key of metrics) {
      delta[key] = counters[key] - (previous?.counters[key] ?? 0);
      assert.ok(delta[key] >= 0,'Statement counter decreased');
    }
    if (Object.values(delta).every(n => n === 0)) continue;
    const total = groups[group] ??= {};
    for (const key of metrics) total[key] = (total[key] ?? 0) + delta[key];
  }
  const info = ({ sampled_at, fetch_ms, classify_ms }) => ({ sampled_at, fetch_ms, classify_ms });
  return { schema:1, start:info(before), end:info(after), groups, notes:[
    'Top-level statements for this database and role. Concurrent execution and lock waits overlap.',
    'Deltas of completed statements between observer queries near the two child events. Edges may include adjacent work.',
    'Categories describe SQL shapes. Calls are not committed writes. WAL per statement excludes e.g. commit records.',
  ] };
}
