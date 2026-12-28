#!/usr/bin/env node
// Linux, Node 24, npm ci, Git history, PostgreSQL 17 + vector and pg_trgm.
// Run as an ordinary user with the PostgreSQL bin directory on PATH:
//   node scripts/verify-memory-upgrade.mjs
// No deployment arguments, external servers, inherited DB, data or key settings.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { previousRelease as baseline } from './fixtures/previous-release.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
assert.ok(process.platform === 'linux' && process.getuid() !== 0, 'Use an ordinary Linux account.');
assert.equal(process.argv.length, 2, 'This test does not accept arguments.');
process.umask(0o077);
const scratch = mkdtempSync('/tmp/ferae-memory-test-');
const pg = join(scratch, 'pg');
const legacy = join(scratch, 'previous');
const data = join(scratch, 'files');
const master = join(scratch, 'master');
const env = {
  PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
  HOME: scratch, TMPDIR: scratch, LANG: 'C.UTF-8', TZ: 'UTC', GIT_NO_LAZY_FETCH: '1',
};
const run = (command, args, settings = env) =>
  execFileSync(command, args, { env: settings, cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const connection = { ...env, PGUSER: 'ferae_test', PGHOST: scratch, PGPORT: '5432', PGPASSWORD: randomBytes(32).toString('hex') };
const sqlTool = (command, args) => run(command, args, connection);
const stop = () => run('pg_ctl', ['-D', pg, '-m', 'fast', '-w', 'stop']);
const start = () => run('pg_ctl', ['-D', pg, '-l', join(scratch, 'postgres.log'), '-w', '-o',
  `-c listen_addresses= -k ${scratch} -c shared_buffers=32MB -c work_mem=2MB -c maintenance_work_mem=32MB -c max_connections=24`, 'start']);

function prepareBaseline() {
  const tar = join(scratch, 'previous.tar');
  mkdirSync(legacy);
  run('git', ['--no-replace-objects', 'archive', '--output', tar, baseline, 'server', 'package.json', 'package-lock.json']);
  run('tar', ['-xf', tar, '-C', legacy]);
  const dependencies = dir => {
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    delete lock.version;
    delete lock.packages[''].version;
    return lock;
  };
  assert.deepEqual(dependencies(legacy), dependencies(root),
    'Review the dependencies of the archived server before sharing node_modules.');
  symlinkSync(join(root, 'node_modules'), join(legacy, 'node_modules'), 'dir');
  const migrations = dir => join(dir, 'server', 'migrations');
  for (const file of readdirSync(migrations(legacy), { recursive: true }).filter(f => f.endsWith('.sql'))) {
    assert.ok(readFileSync(join(migrations(legacy), file)).equals(readFileSync(join(migrations(root), file))),
      'Published migration changed: ' + file);
  }
  const names = dir => readdirSync(migrations(dir)).filter(f => f.endsWith('.sql')).sort();
  const old = names(legacy), current = names(root);
  assert.equal(old.at(-1), '070-executor-revocation-due.sql');
  assert.deepEqual(current.slice(0, old.length), old);
  assert.equal(current[old.length], '071-memory.sql');
  assert.equal(current[old.length + 1], '072-memory-maintenance.sql');
  console.log(`Previous revision ${baseline}, ${old.length} migrations. New migrations: ${current.slice(old.length).join(', ')}`);
  return { old, current };
}

// Each launch gets a fresh module graph, pool and process-local credential store.
// Only anonymous IPC carries synthetic sessions between launches.
const bootstrap = randomBytes(32).toString('base64url');
let active, migrations, interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  interrupted = true;
  active?.kill('SIGTERM');
});
async function launch(phase, database, previous) {
  assert.ok(!interrupted, 'Interrupted');
  assert.match(database, /^[a-z_]+_test$/u);
  const cwd = phase === 'previous' || phase === 'rollback' ? legacy : root;
  const child = fork(new URL('./fixtures/memory-upgrade-server.mjs', import.meta.url), [], {
    cwd, execArgv: ['--import', 'tsx'], timeout: 90_000,
    env: {
      ...connection, NODE_ENV: 'test', DATA_DIR: data, MASTER_KEY_FILE: master, BOOTSTRAP_TOKEN: bootstrap,
      PUBLIC_ORIGIN: 'http://localhost', WEBAUTHN_RP_ID: 'localhost', MODEL_ALLOWED_ORIGINS: 'https://fixture.invalid',
      DATABASE_URL: `postgresql://ferae_test@localhost/${database}?host=${encodeURIComponent(scratch)}`,
      DATABASE_POOL_SIZE: '6', FERAE_AGENT_CONCURRENCY: '1', FERAE_PROCESSING_SLOTS: '1', FERAE_BATCH_SLOTS: '1',
    },
  });
  active = child;
  let result;
  child.once('message', message => { result = message; });
  child.send({ phase, database, previous, expected: cwd === legacy ? migrations.old : migrations.current });
  const [code] = await once(child, 'exit');
  active = undefined;
  assert.ok(code === 0 && result, 'Failed phase: ' + phase);
  return result;
}

// Exercise the intermediate schema as well, even though the previous
// published baseline has no personal memory. Work only on a disposable copy.
function verifyCursorMigration() {
  const database = 'cursor_upgrade_test';
  sqlTool('createdb', [database]);
  sqlTool('pg_restore', ['--exit-on-error', '--single-transaction', '-d', database, join(scratch, 'legacy_restore.dump')]);
  const file = n => join(root, 'server', 'migrations', migrations.current.find(name => name.startsWith(n + '-')));
  const input = `INSERT INTO memory_items
    (user_id,workspace_id,category,origin,status,policy,content,content_hash,normalized_text,search_vector,
      source,importance,confidence,version,organized_version)
    SELECT u.id,u.workspace_id,'method','manual',s,'auto',c,c,c,to_tsvector('simple',c),
      '{"kind":"manual"}',3,100,v,p
    FROM (SELECT id,workspace_id FROM users ORDER BY id LIMIT 1) u
    CROSS JOIN (VALUES ('done','confirmed',2,2),('queued','pending',1,0),('revised','confirmed',4,3),
      ('retired','superseded',2,1)) t(c,s,v,p)`;
  const check = `SELECT count(*) AS bodies,count(c.item_id) AS dirty,
    string_agg(m.content || '/' || m.version,',' ORDER BY m.content) FILTER (WHERE c.item_id IS NOT NULL)
    FROM memory_items m LEFT JOIN memory_changes c
    ON m.id=c.item_id AND m.user_id=c.user_id AND m.version=c.version AND m.updated_at=c.updated_at`;
  const result = sqlTool('psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-1', '-d', database,
    ...['071','072','073','074'].flatMap(n => ['-f',file(n)]), '-c',input, '-f',file('075'), '-f',file('076'), '-c',check]);
  assert.equal(result.trim(), '4|2|queued/1,revised/4');
  console.log('Intermediate cursor migration preserved four bodies and only the two outstanding generations');
}

function backup(name, database = 'upgrade_test') {
  // Quiescent snapshot. A PostgreSQL dump alone cannot restore source bytes
  // or make the original Full grants usable.
  sqlTool('pg_dump', ['-Fc', '-f', join(scratch, name + '.dump'), database]);
  run('tar', ['-czf', join(scratch, name + '.tgz'), '-C', scratch, 'files', 'master']);
}
async function recover(name, state, phase = name) {
  const database = phase + '_test';
  sqlTool('createdb', [database]);
  sqlTool('pg_restore', ['--exit-on-error', '--single-transaction', '-d', database, join(scratch, name + '.dump')]);
  renameSync(data, join(scratch, phase + '-prior-files'));
  renameSync(master, join(scratch, phase + '-prior-master'));
  run('tar', ['-xzf', join(scratch, name + '.tgz'), '-C', scratch]);
  return launch(phase, database, state);
}

try {
  migrations = prepareBaseline();
  mkdirSync(data);
  writeFileSync(master, randomBytes(32).toString('base64'));
  const password = join(scratch, 'password');
  writeFileSync(password, connection.PGPASSWORD + '\n');
  run('initdb', ['-D', pg, '-U', connection.PGUSER, '-A', 'scram-sha-256', '--pwfile=' + password, '--encoding=UTF8']);
  start();
  sqlTool('createdb', ['upgrade_test']);
  const original = await launch('previous', 'upgrade_test');
  backup('legacy_restore');
  verifyCursorMigration();
  const upgraded = await launch('upgrade', 'upgrade_test', original);
  backup('memory_restore');
  stop();
  start();
  await launch('restart', 'upgrade_test', upgraded);
  const deferred = await recover('memory_restore', upgraded);
  backup('deferred_restore', 'memory_restore_test');
  await recover('deferred_restore', deferred);
  await recover('legacy_restore', original);
  // Rollback requires both the original snapshot and the original application.
  await recover('legacy_restore', original, 'rollback');
  sqlTool('createdb', ['fresh_test']);
  await launch('fresh', 'fresh_test');
} finally {
  if (existsSync(join(pg, 'postmaster.pid'))) stop();
  rmSync(scratch, { recursive: true, force: true });
}
console.log('PASS: in-place memory upgrade, restart, three backup points, rollback, clean installation.');
