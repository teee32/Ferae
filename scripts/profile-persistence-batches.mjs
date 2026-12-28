// Isolate the driver + PostgreSQL cost of one bounded staging batch. All
// variants compute the same tsvector with the same PostgreSQL configuration.
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { blockId, digest, normalizeSearch, tokenize } from '../server/research/text.ts';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE);
const { values } = parseArgs({ options: {
  rows: { type: 'string', default: '100' }, repeats: { type: 'string', default: '15' },
} });
const count = Number(values.rows), repeats = Number(values.repeats);
assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 200);
assert.ok(Number.isSafeInteger(repeats) && repeats >= 3 && repeats <= 100);
const rows = Array.from({ length: count }, (_, ordinal) => {
  const text = ('File 0000 block ' + String(ordinal).padStart(4, '0') + ' 中文😀 "a"\\\n' +
    'research blade cooling heat transfer evidence '.repeat(30)).slice(0, 1098);
  return { id: blockId('profile', ordinal, text), ordinal, text, normalized_text: normalizeSearch(text),
    tokenized_text: tokenize(text).join(' '), heading: 'Profile',
    locator: { type: 'markdown', path: 'source.md', start: ordinal * 1100, end: ordinal * 1100 + text.length, quote: text },
    content_hash: digest(text) };
});
const encode = () => '[' + rows.map(row => JSON.stringify(row)).join(',') + ']';
assert.ok(Buffer.byteLength(encode()) <= 1024 * 1024);
const keys = Object.keys(rows[0]);
const types = ['uuid', 'integer', 'text', 'text', 'text', 'text', 'jsonb', 'text'];
const names = keys.join(','), columns = keys.map((key, i) => key + ' ' + types[i]).join(',');
const insert = `INSERT INTO pg_temp.batch_profile
  SELECT id,ordinal,text,normalized_text,to_tsvector('simple',tokenized_text),heading,locator,content_hash FROM `;
const json = type => insert + type + '_to_recordset($1::' + type + ') AS batch(' + columns + ')';
const arrays = insert + 'unnest(' + types.map((type, i) => '$' + (i + 1) + '::' + type + '[]').join(',') + ') AS batch(' + names + ')';
let parameter = 0;
const tuples = insert + '(VALUES ' + rows.map(() => '(' + types.map(type => '$' + (++parameter) + '::' + type).join(',') + ')').join(',') + ') AS batch(' + names + ')';
const variants = [
  ['jsonb', json('jsonb'), () => [encode()]],
  ['json', json('json'), () => [encode()]],
  ['unnest', arrays, () => keys.map(k => rows.map(r => r[k]))],
  ['values', tuples, () => rows.flatMap(r => keys.map(k => r[k]))],
  ['jsonb_prepared', json('jsonb'), () => [encode()]],
];
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
const samples = Object.fromEntries(variants.map(([key]) => [key, []]));
let reference;
await client.connect();
try {
  await client.query(`CREATE TEMP TABLE batch_profile(id uuid, ordinal integer,text text,normalized_text text,
    terms tsvector,heading text,locator jsonb,content_hash text) ON COMMIT DELETE ROWS`);
  for (let round = -1; round < repeats; round++) {
    // One unreported warm-up, then rotate the starting variant each round.
    for (let i = 0; i < variants.length; i++) {
      const [key, text, params] = variants[(i + Math.max(0, round)) % variants.length];
      await client.query('BEGIN');
      const before = process.cpuUsage(), started = performance.now();
      const result = await client.query({ text, values: params(), name: key.endsWith('_prepared') ? key : undefined });
      const ms = performance.now() - started, cpu = process.cpuUsage(before);
      if (round >= 0) samples[key].push({ wall_ms: ms, app_cpu_ms: (cpu.user + cpu.system) / 1000 });
      assert.equal(result.rowCount, count);
      const actual = (await client.query(`SELECT encode(sha256(convert_to(jsonb_agg(b ORDER BY ordinal)::text,'UTF8')),'hex') AS checksum
        FROM pg_temp.batch_profile b`)).rows[0].checksum;
      reference ??= actual;
      assert.equal(actual, reference);
      await client.query('COMMIT');
    }
  }
} finally { await client.end(); }
const summary = {};
for (const [key, list] of Object.entries(samples)) {
  const sorted = list.map(item => item.wall_ms).sort((a, b) => a - b);
  const rank = p => sorted[Math.ceil(sorted.length * p) - 1];
  summary[key] = { n: sorted.length, p50_ms: rank(0.5), p95_ms: rank(0.95), p99_ms: rank(0.99) };
}
console.log(JSON.stringify({ count, repeats, input_sha256: digest(encode()), input_bytes: Buffer.byteLength(encode()),
  output_sha256: reference, summary, samples }, null, 2));
