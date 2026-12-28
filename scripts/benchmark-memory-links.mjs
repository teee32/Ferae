#!/usr/bin/env node
// Linux, Node 24, PostgreSQL 17 and pgvector. Only a temporary cluster.
// Compare the actual bounded link statements in alternate order on the same
// rows. Inspect foreground pressure separately with benchmark-memory.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { disposable } from './fixtures/memory-bench-cluster.mjs';

const file = 'server/memory/organize.ts';
const previous = readFileSync(new URL('./fixtures/memory-links-reference.sql', import.meta.url),'utf8').trimEnd();
const baseline = '4fe9fdaad27b44c7149e72efb341790f49dab0486710e9977617b5021a5cbe17';
assert.equal(createHash('sha256').update(previous).digest('hex'), baseline);
function query(source) {
  const sql = source.split('query<Related>(`')[1]?.split('`,')[0];
  assert.ok(sql?.startsWith('WITH recent AS MATERIALIZED') && sql.endsWith('AND m.workspace_id=$2'));
  assert.doesNotMatch(sql, /;|\$\{/u);
  return sql;
}
const variants = { before: previous, after: query(readFileSync(file, 'utf8')) };
const digest = sql => createHash('sha256').update(sql).digest('hex');
const report = (event, data) => console.log(JSON.stringify({ event, ...data }));
const median = list => {
  const sorted = [...list].sort((a, b) => a - b);
  return (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
};

async function compare(client, args, ids, content, size) {
  const input = [...args, ids.slice(0, size)];
  const timings = { before: [], after: [] };
  let expected;
  for (let sample = 0; sample < 16; sample++) {
    const order = Object.entries(variants);
    if (sample % 2) order.reverse();
    for (const [name, sql] of order) {
      const { rows } = await client.query(sql, input);
      const sorted = rows.map(row => JSON.stringify(row)).sort();
      expected ??= sorted;
      assert.deepEqual(sorted, expected);
      const plan = await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, input);
      if (sample >= 2) timings[name].push(plan.rows[0]['QUERY PLAN'][0]['Execution Time']);
    }
  }
  report('comparison', { content, size, edges: expected.length, timings,
    before_ms: median(timings.before), after_ms: median(timings.after) });
}

async function run(cluster) {
  await using cleanup = new AsyncDisposableStack();
  const { corpus, populate } = await import('./fixtures/memory-bench-corpus.mjs');
  const lab = Object.assign(await corpus(cleanup, 'team', 'worker'), cluster);
  const { db, workspace, cases } = lab;
  const { actor, scope } = cases[0];
  const args = [actor.user.id, workspace, scope.project_id ?? null, scope.agent_id ?? null];
  const size = 100_000;
  lab.size = size;
  const { rows: [versions] } = await db.query(`SELECT current_setting('server_version') AS postgres,
    (SELECT extversion FROM pg_extension WHERE extname='pg_trgm') AS trgm`);
  report('environment', { node: process.version, ...versions, cpus: availableParallelism(), baseline,
    before: digest(variants.before), after: digest(variants.after) });
  report('population', { size, ...await populate(lab, size, lab.disk) });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT id FROM memory_items WHERE user_id=$1 AND workspace_id=$2
      AND project_id IS NOT DISTINCT FROM $3 AND agent_id IS NOT DISTINCT FROM $4 ORDER BY updated_at,id LIMIT 32`, args);
    assert.equal(rows.length, 32);
    const ids = rows.map(r => r.id);
    for (const n of [1, 8, 32]) await compare(client, args, ids, 'standard', n);
    // Stress just the projection read by the two SELECTs, in a transaction
    // rolled back before any worker or user-facing path can see it.
    await client.query(`UPDATE memory_items
      SET normalized_text=repeat('longer realistic paragraph about cooling and evaluation. ',12)||normalized_text
      WHERE id=ANY($1) OR id IN (SELECT id FROM memory_items WHERE user_id=$2 AND project_id IS NOT DISTINCT FROM $3
        AND agent_id IS NOT DISTINCT FROM $4 ORDER BY updated_at DESC,id LIMIT 65)`, [ids, args[0], args[2], args[3]]);
    for (const n of [8, 32]) await compare(client, args, ids, 'long', n);
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
  report('complete', { pairs: 80, equal: true });
}

assert.equal(process.argv.length, 2, 'No arguments accepted');
await disposable(run);
