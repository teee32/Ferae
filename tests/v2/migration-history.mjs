// Layouts of immutable, shipped files. Tests can exercise a historical
// database even in a shallow checkout without any old branch or Git client.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

const directory = new URL('../../server/migrations/', import.meta.url);
export const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
const base = names.filter(name => name < '042-');
const workbench = ['042-local-execution.sql', '043-index-publisher.sql', '044-run-environment.sql'];
const groups = names.filter(name => name >= '050-' && name < '056-');
const common = ['053-conversation-context.sql', '054-conversation-project-retention.sql'];

export const layouts = {
  split: names.filter(name => name < '020-'),
  main: names.filter(name => name < '022-'),
  performance: names.filter(name => name < '025-'),
  workbench: [...base, ...workbench],
  platform: [...base.filter(name => name < '025-' || name >= '036-'), ...groups],
  capabilities: names.filter(name => name < '069-' && !workbench.includes(name) &&
    (!groups.includes(name) || common.includes(name))),
};

// sha256sum *.sql | sha256sum in server/migrations at the named commit.
const originals = {
  split: ['3821362f7fea38ab05162e01d4478753781f3cce', 19, 'b035c255b1b11e20f51e699f5cbc12e21e0130dcfef06bb141f59a49ff60a366'],
  main: ['c1a9360752fca8a096d10a9dcf28b7240635b0e2', 21, 'a6409fc1f303fb4f4005a7c5ab4d612987b331dbc8546e6ab26777ebf99680e5'],
  performance: ['408a5f5103b77d07ec03244b0632b891d75af01a', 24, '488cf5dd3652f6e43e965b6616a24a4d6a493080851a06f1853ed3b2133e61c0'],
  workbench: ['31833182a68e2ae5123aac5ef394507264eea9f7', 34, '5cf9437cc5e1be92f1fb5985d5b2632fd674c5c1a0619735712e03bc54aaff66'],
  platform: ['079661574794a3fff9b2910374d75deadf1de40f', 32, 'c9150d21ec063874265967492bcd02f9f63442ab0627dfe5890c2ad95e534220'],
  capabilities: ['39d1c0478cd164578dd2791bb186ba55ded8218f', 50, '4b866f4f16b17b777377132b38278eadeacc9de53a0d484955980f76e020127e'],
};

const read = name => readFile(new URL(name, directory));
const hash = value => createHash('sha256').update(value).digest('hex');

export async function verifyHistory() {
  for (const [label, files] of Object.entries(layouts)) {
    const [sha, count, checksum] = originals[label];
    assert.equal(files.length, count, sha);
    const digests = await Promise.all(files.map(async name => hash(await read(name)) + '  ' + name + '\n'));
    assert.equal(hash(digests.join('')), checksum, 'Historical SQL drift at ' + sha);
  }
  assert.equal(hash(await read('compat/022-after-036.sql')), '7c9d88d8364463da6a325529b64cc994838ee08ac371cae94355e11a9dee05b0');
  assert.deepEqual([...new Set(Object.values(layouts).flat())].sort(), names.filter(name => name < '069-'));
  const duplicatePrefixes = names.filter((name, i) => i && names[i - 1].slice(0, 3) === name.slice(0, 3));
  assert.deepEqual(duplicatePrefixes.map(name => name.slice(0, 3)), ['042', '043', '044']);
}

// Called inside a disposable test transaction only. For a mixed history,
// apply the other release's missing files exactly once in its original order.
export async function installHistory(client, files) {
  await client.query('SELECT pg_advisory_xact_lock(7631001)');
  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const applied = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map(row => row.name));
  for (const name of files) {
    if (applied.has(name)) continue;
    await client.query((await read(name)).toString());
    await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
    applied.add(name);
  }
}

// 044 and 065 may append columns in either physical order. Compare all
// logical columns, defaults, constraints (including FKs), indexes and triggers.
export async function shape(db, includePosition = true) {
  const definitions = await db.query(`SELECT c.relname AS table_name,n.conname AS entity,pg_get_constraintdef(n.oid) AS definition
    FROM pg_constraint n JOIN pg_class c ON c.oid=n.conrelid WHERE c.relnamespace=current_schema()::regnamespace
    UNION ALL SELECT table_name,column_name,concat_ws('.',CASE WHEN $1 THEN ordinal_position END,data_type,udt_name,is_nullable,column_default)
      FROM information_schema.columns WHERE table_schema=current_schema()
    UNION ALL SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname=current_schema()
    UNION ALL SELECT c.relname,t.tgname,pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON t.tgrelid=c.oid
      WHERE c.relnamespace=current_schema()::regnamespace AND NOT t.tgisinternal
    ORDER BY 1,2,3`, [includePosition]);
  const schema = (await db.query('SELECT current_schema() AS name')).rows[0].name;
  return definitions.rows.map(row => ({ ...row, definition: row.definition.replaceAll(schema + '.', '') }));
}
