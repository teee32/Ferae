// Profile the real keyword search plan in a dedicated copy of the mixed fixture.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const sql = new pg.Client({ connectionString: process.env.DATABASE_URL });
const schema = 'mixed_' + randomUUID().replaceAll('-', '');
const workspace = randomUUID(),
  user = randomUUID(),
  identity = { id: user, workspace_id: workspace, role: 'owner' };
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set('options', '-csearch_path=' + schema + ',public');
await mkdir('work', { recursive: true });
const dataDir = await mkdtemp(resolve('work', 'search-prof-'));
Object.assign(process.env, {
  DATABASE_URL: url.href,
  DATA_DIR: dataDir,
  FERAE_MIXED_SCHEMA: schema,
  FERAE_MIXED_USER: user,
  FERAE_MIXED_WORKSPACE: workspace,
  FERAE_MIXED_TOKEN: randomBytes(32).toString('hex'),
  MASTER_KEY: randomBytes(32).toString('base64'),
});
await sql.connect();
let created = false;
try {
  await sql.query('CREATE SCHEMA ' + schema);
  created = true;
  const child = fork('scripts/benchmark-mixed-worker.ts', ['--seed']);
  let seeded;
  child.on('message', (value) => {
    seeded = value;
  });
  assert.equal((await once(child, 'exit'))[0], 0);
  assert.equal(seeded?.kind, 'seeded');
  console.log(JSON.stringify({ corpus: seeded.corpus_sha256 }));
  const { db } = await import('../server/db.ts');
  try {
    const { search } = await import('../server/research/search.ts');
    const query = db.query.bind(db);
    let main, timing;
    db.query = async (sql, ...params) => {
      const t = performance.now();
      const result = await query(sql, ...params);
      const key = sql.includes('ts_rank_cd(b.search_vector')
        ? 'rank'
        : sql.includes('WITH ORDINALITY h(id,score,n)')
          ? 'page'
          : sql.includes('annotations')
            ? 'annotations'
            : 'scope';
      if (key === 'rank' || key === 'page') main = { sql, params, key };
      (timing[key] ??= []).push(+(performance.now() - t).toFixed(2));
      return result;
    };
    const qs = ['燃气轮机', 'blade cooling', 'research topic 12'];
    const specs = [];
    for (let n = 0; n < 6; n++)
      for (const [idx, q] of qs.entries()) {
        main = undefined;
        timing = {};
        const t = performance.now();
        const actual = await search(identity, { q, mode: 'fulltext', limit: 20 });
        assert.equal(actual.length, 20);
        assert.ok(main);
        console.log(JSON.stringify({ repeat: n, query: idx, elapsed: +(performance.now() - t).toFixed(2), ...timing }));
        specs[idx] = main;
      }
    function project(root) {
      const out = {};
      for (const key of [
        'Node Type',
        'Relation Name',
        'Index Name',
        'Actual Rows',
        'Actual Loops',
        'Actual Total Time',
        'Rows Removed by Filter',
        'Shared Hit Blocks',
        'Shared Read Blocks',
        'Temp Read Blocks',
        'Temp Written Blocks',
        'I/O Read Time',
        'Shared I/O Read Time',
      ])
        if (root[key] !== undefined) out[key] = root[key];
      if (root.Plans) out.plans = root.Plans.map(project);
      return out;
    }
    for (const [idx, spec] of specs.entries()) {
      const result = (await query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + spec.sql, ...spec.params)).rows[0][
        'QUERY PLAN'
      ][0];
      console.log(JSON.stringify({ query: idx, ms: result['Execution Time'], plan: project(result.Plan) }));
    }

    if (process.argv.includes('--stamps')) {
      // Time only the scope check, with identical joins and visible rows.
      // PostgreSQL's binary records include per-field types and lengths.
      const columns = 'd.id,d.current_revision_id,i.fingerprint,i.parser_version,i.indexed_at';
      const encodings = [
        ['json', `convert_to(jsonb_agg(jsonb_build_array(${columns}) ORDER BY d.id)::text,'UTF8')`],
        ['binary', `string_agg(record_send(ROW(${columns})),''::bytea ORDER BY d.id)`],
      ];
      const visible = specs[0].params[0][0];
      assert.equal(visible.length, 1000);
      for (let n = 0; n < 24; n++) {
        for (const [encoding, bytes] of n % 2 ? encodings.toReversed() : encodings) {
          const plan = (await query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
             SELECT CASE WHEN count(i.revision_id)=count(*) THEN encode(sha256(${bytes}),'hex') END
             FROM documents d LEFT JOIN document_indexes i ON i.revision_id=d.current_revision_id
             WHERE d.id=ANY($1::uuid[])`,
            [visible],
          )).rows[0]['QUERY PLAN'][0];
          console.log(JSON.stringify({
            encoding, repeat: n, ms: plan['Execution Time'],
            reads: plan.Plan['Shared Read Blocks'], hits: plan.Plan['Shared Hit Blocks'],
          }));
        }
      }
    }

    if (process.argv.includes('--pages')) {
      // Isolate the cost of computing the visibility/index stamp on a miss.
      // Pair real SQL for the same keyword in a single seeded database. A new
      // map forces a miss, a populated one must hydrate the same ranked IDs.
      for (let n = 0; n < 12; n++) {
        const q = 'section ' + (n + 20);
        const options = { q, mode: 'fulltext', limit: 20 };
        const entries = new Map();
        const cached = await search(identity, options, entries);
        assert.equal(cached.length, 20);
        const order = ['plain', 'miss', 'hit'];
        for (const mode of [...order.slice(n % 3), ...order.slice(0, n % 3)]) {
          main = undefined;
          timing = {};
          const cache = mode === 'plain' ? undefined : mode === 'hit' ? entries : new Map();
          const t = performance.now();
          const actual = await search(identity, options, cache);
          const elapsed = +(performance.now() - t).toFixed(2);
          assert.equal(actual.length, 20);
          assert.equal(main?.key, mode === 'hit' ? 'page' : 'rank');
          if (mode === 'hit') assert.deepEqual(actual, cached);
          if (mode === 'miss') assert.equal(cache.size, 1);
          const plan = (await query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + main.sql, ...main.params)).rows[0][
            'QUERY PLAN'
          ][0];
          console.log(JSON.stringify({
            mode, repeat: n, elapsed, ...timing, sql_ms: plan['Execution Time'],
            reads: plan.Plan['Shared Read Blocks'], hits: plan.Plan['Shared Hit Blocks'],
          }));
        }
      }
    }
  } finally {
    await db.end();
  }
} finally {
  if (created) await sql.query('DROP SCHEMA ' + schema + ' CASCADE');
  await sql.end();
  await rm(dataDir, { recursive: true, force: true });
}
