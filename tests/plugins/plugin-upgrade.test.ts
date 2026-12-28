import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('019 to 020 retains every historical job kind, row and processing plan', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async () => {
  requireDisposableDatabase();
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const schema = 'plugin_upgrade_' + randomUUID().replaceAll('-', '');
  const migrations = new URL('../../server/migrations/', import.meta.url);
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE SCHEMA ' + schema);
    await client.query('SET LOCAL search_path TO ' + schema + ',public');
    const apply = async (name: string) => client.query(await readFile(new URL(name, migrations), 'utf8'));
    for (const name of (await readdir(migrations)).filter(n => n.endsWith('.sql') && n < '020-').sort()) await apply(name);
    const workspace = randomUUID(), user = randomUUID();
    await client.query("INSERT INTO workspaces(id,name) VALUES($1,'Upgrade')", [workspace]);
    await client.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Reader','member')", [user, workspace]);
    const kinds = ['parse', 'compile', 'embed', 'thought_tree', 'summary', 'translation', 'concepts', 'vibe',
      'suggestions', 'dictionary', 'sentence_analysis', 'passage_explanation', 'reading_brief', 'reading_path', 'index_enrichment'];
    const insert = (kind: string) => client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,kind,payload)
      VALUES($1,$2,$3,$4,$5)`, [randomUUID(), user, workspace, kind, { original: kind }]);
    for (const kind of kinds) await insert(kind);
    const rows = async () => (await client.query('SELECT * FROM research_jobs ORDER BY kind')).rows;
    const snapshot = await rows();
    await apply('020-plugin-loading.sql');
    assert.deepEqual(await rows(), snapshot);
    await insert('research_task');
    assert.equal((await rows()).length, kinds.length + 1);
    await assert.rejects(insert('unrecognized'), { code: '23514', constraint: 'research_jobs_kind_check' });
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
