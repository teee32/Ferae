import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, chmod, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sha256 } from '../../scripts/deploy-common.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('backup checksum streams binary files and rejects missing files', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ferae-checksum-'));
  try {
    const file = path.join(dir, 'binary.dat');
    const data = Buffer.alloc(4 * 1024 * 1024 + 31, 0xa3);
    data[1024 * 1024] = 0;
    await writeFile(file, data);
    assert.equal(await sha256(file), createHash('sha256').update(data).digest('hex'));
    await assert.rejects(sha256(path.join(dir, 'missing')), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('deployment backups include the PDF token and restore legacy backups without it', async () => {
  const { dir, secrets, log, run, cleanup } = await deployment();
  try {
    await writeFile(path.join(secrets, 'unrelated'), 'not part of deployment state');
    const tokenPath = path.join(secrets, 'pdf_service_token');
    const token = await readFile(tokenPath, 'utf8');
    assert.ok(token.trim().length >= 32);
    run('init-deploy.mjs', ['--origin', 'http://localhost:3000']);
    assert.equal(await readFile(tokenPath, 'utf8'), token, 'initialization preserves existing keys');

    const backup = path.join(dir, 'backup');
    run('backup.mjs', [backup]);
    const manifestPath = path.join(backup, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest.product, 'Ferae');
    assert.equal(manifest.format, 1);
    assert.equal(manifest.webauthn_rp_id, 'localhost');
    assert.equal((await stat(path.join(backup, 'secrets/master_key'))).mode & 0o777, 0o600);
    assert.ok(!(await readdir(path.join(backup, 'secrets'))).includes('unrelated'));
    assert.equal(manifest.files['secrets/pdf_service_token'], await sha256(path.join(backup, 'secrets/pdf_service_token')));
    assert.equal(typeof manifest.files['files.tar.gz'], 'string');
    assert.equal(manifest.files['files.tar.gz'].length, 64, 'checksums are resolved strings, not Promises');
    const commands = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(commands.some(args => args.includes('--exclude=./pdf-pages')));

    await chmod(tokenPath, 0o600);
    await writeFile(tokenPath, 'replaced-fixture-key\n');
    run('restore.mjs', [backup, '--confirm-restore']);
    assert.equal(await readFile(tokenPath, 'utf8'), token);
    const restoredCommands = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(restoredCommands.some(args => args.includes('pdf') && args.includes('stop')), JSON.stringify(restoredCommands));
    assert.ok(restoredCommands.some(args => args.includes('pdf') && args.includes('--force-recreate')));

    delete manifest.product;
    delete manifest.client_origins;
    delete manifest.default_client_origin;
    delete manifest.schema_migrations;
    delete manifest.webauthn_rp_id;
    manifest.public_origin = '"http://localhost:3000" # legacy dotenv value';
    delete manifest.files['secrets/pdf_service_token'];
    await chmod(manifestPath, 0o600);
    await writeFile(manifestPath, JSON.stringify(manifest));
    await rm(path.join(backup, 'secrets/pdf_service_token'));
    await rm(tokenPath);
    run('restore.mjs', [backup, '--confirm-restore']);
    assert.ok((await readFile(tokenPath, 'utf8')).trim().length >= 32);
    assert.equal((await stat(tokenPath)).mode & 0o777, 0o444);
  } finally { await cleanup(); }
});

/** A deployment whose every Docker call is answered by a recording stand-in. */
async function deployment() {
  const dir = await mkdtemp(path.join(tmpdir(), 'ferae-deploy-fixture-'));
  const bin = path.join(dir, 'bin');
  const secrets = path.join(dir, 'secrets');
  const envFile = path.join(dir, 'deployment.env');
  const log = path.join(dir, 'docker-commands.jsonl');
  await mkdir(bin);
  await writeFile(path.join(bin, 'docker'), `#!/usr/bin/env node
import fs from 'node:fs';
import { parseEnv } from 'node:util';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FERAE_TEST_DOCKER_LOG, JSON.stringify(args) + '\\n');
if (process.env.FERAE_TEST_FAIL && args.includes(process.env.FERAE_TEST_FAIL)) { console.error('fixture failure'); process.exit(1); }
if (args.includes('config') && args.includes('json')) {
  const settings = parseEnv(fs.readFileSync(args[args.indexOf('--env-file') + 1], 'utf8'));
  const db = settings.FERAE_POSTGRES_DB || 'vibe';
  fs.writeSync(1, JSON.stringify({ services: {
    db: { environment: { POSTGRES_DB: db, POSTGRES_USER: db } },
    app: { environment: { DATABASE_NAME: process.env.FERAE_TEST_TARGET || db, DATABASE_USER: db } },
  } }));
}
else if (args.includes('ps')) fs.writeSync(1, args.includes('--services')
  ? (process.env.TEST_NO_WORKER ? 'app\\ndb\\n' : 'app\\ndb\\nworker\\n') : 'fixture-running\\n');
else if (args.includes('images')) fs.writeSync(1, 'fixture-image\\n');
else if (args.includes('pg_dump')) fs.writeSync(1, 'fixture-database');
else if (args.includes('-czf')) fs.writeSync(1, 'fixture-files');
else if (args.includes('--table=schema_migrations')) {
  const names = (process.env.FERAE_TEST_DUMP_MIGRATIONS ?? '001-core.sql,002-research.sql').split(',');
  fs.writeSync(1, ['COPY public.schema_migrations (name) FROM stdin;', ...names, '\\\\.', ''].join('\\n'));
}
else if (args.includes('psql') && args.some(arg => arg.includes('schema_migrations'))) fs.writeSync(1, '001-core.sql\\n002-research.sql\\n');
else if (args.some(arg => arg.includes('dist-server/migrations'))) fs.writeSync(1, JSON.stringify((process.env.FERAE_TEST_APP_MIGRATIONS ?? '001-core.sql,002-research.sql,003-later.sql').split(',')));
`);
  await chmod(path.join(bin, 'docker'), 0o755);
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`, FERAE_TEST_DOCKER_LOG: log,
    VIBE_ENV_FILE: envFile, VIBE_SECRETS_DIR: secrets, VIBE_BACKUP_DIR: path.join(dir, 'automatic'), VIBE_COMPOSE_FILE: path.join(dir, 'fixture-compose.yaml'),
  };
  const invoke = (script, args = [], extra = {}) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], { env: { ...env, ...extra }, cwd: dir, encoding: 'utf8' });
  const run = (script, args = [], extra = {}) => {
    const result = invoke(script, args, extra);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result;
  };
  const commands = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const destructive = list => list.filter(args => ['stop', 'rm', 'dropdb', '-xzf', '--force-recreate'].some(word => args.includes(word)) || args.some(arg => arg.includes('RENAME TO')));
  run('init-deploy.mjs', ['--origin', 'http://localhost:3000']);
  return { dir, secrets, envFile, log, invoke, run, commands, destructive, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('an explicit catalog overlay follows backup, verification and app recreation without changing the default deployment', async () => {
  const d = await deployment();
  try {
    const snapshot = path.join(d.dir, 'snapshot');
    const overlay = path.join(root, 'deploy', 'compose.plugin-catalog.yaml');
    const options = { VIBE_COMPOSE_OVERRIDE_FILE: overlay };
    const base = path.join(d.dir, 'fixture-compose.yaml');
    const fileArgs = args => args.flatMap((value, i) => value === '-f' ? [args[i + 1]] : []);
    const targetSettings = await readFile(d.envFile, 'utf8');
    await writeFile(d.envFile, targetSettings + '\nVIBE_COMPOSE_OVERRIDE_FILE=ignored-source-overlay.yaml\n');
    d.run('backup.mjs', [snapshot], options);
    await writeFile(d.envFile, targetSettings);
    d.run('restore.mjs', [snapshot, '--check'], options);
    const result = d.run('restore.mjs', [snapshot, '--confirm-restore'], options);
    const calls = await d.commands();
    assert.ok(calls.some(args => args.includes('pg_dump')));
    assert.ok(calls.some(args => args.includes('--force-recreate') && args.at(-1) === 'app'));
    for (const args of calls) assert.deepEqual(fileArgs(args), [base, overlay]);
    assert.ok(result.stdout.includes(overlay));
    // Even a deployment.env from an external backup cannot select a target
    // compose file. Only the operator's invocation may opt into the overlay.
    await writeFile(d.log, '');
    d.run('restore.mjs', [snapshot, '--check'], { VIBE_COMPOSE_OVERRIDE_FILE: '' });
    const plain = await d.commands();
    assert.ok(plain.length);
    for (const args of plain) assert.deepEqual(fileArgs(args), [base]);
  } finally { await d.cleanup(); }
});

test('a backup archive moves to another deployment; --check changes nothing', async () => {
  const d = await deployment();
  try {
    const backup = path.join(d.dir, 'export');
    const created = d.run('backup.mjs', [backup, '--archive']);
    const archive = `${backup}.tar`;
    assert.match(created.stdout, new RegExp(`Backup complete: ${archive.replaceAll('\\', '\\\\')}`, 'u'));
    assert.equal((await stat(archive)).mode & 0o777, 0o600);
    await assert.rejects(stat(backup), { code: 'ENOENT' }, 'only the single file remains');
    const second = d.invoke('backup.mjs', [backup, '--archive']);
    assert.notEqual(second.status, 0); assert.match(second.stderr, /Archive already exists/u);
    assert.equal(d.invoke('backup.mjs', [backup, '--compress']).status, 1, 'unknown options are refused');

    // The new host has its own keys and settings until the restore replaces the keys.
    const masterKey = path.join(d.secrets, 'master_key');
    const original = await readFile(masterKey, 'utf8');
    await chmod(masterKey, 0o600); await writeFile(masterKey, 'key-of-the-new-host\n'); await chmod(masterKey, 0o444);
    await writeFile(d.envFile, 'PUBLIC_ORIGIN=http://localhost:3000\nWEBAUTHN_RP_ID=localhost\nMODEL_ALLOWED_ORIGINS=https://gateway.example\n');
    await writeFile(d.log, '');

    const check = d.run('restore.mjs', [archive, '--check']);
    assert.match(check.stdout, /Backup verified.*Nothing was changed/su);
    assert.match(check.stdout, /Settings that differ.*MODEL_ALLOWED_ORIGINS/su);
    assert.ok(!check.stdout.includes('gateway.example'), 'setting values are not printed');
    assert.equal(await readFile(masterKey, 'utf8'), 'key-of-the-new-host\n');
    assert.deepEqual(d.destructive(await d.commands()), []);
    assert.deepEqual((await readdir(d.dir)).filter(entry => /^\.(?:ferae|vibe)-restore-/u.test(entry)), [], 'the unpacked copy is removed');

    await writeFile(d.log, '');
    const restored = d.run('restore.mjs', [archive, '--confirm-restore']);
    assert.match(restored.stdout, /Restore complete/u);
    assert.equal(await readFile(masterKey, 'utf8'), original);
    const commands = await d.commands();
    const position = predicate => commands.findIndex(predicate);
    const staging = commands.find(args => args.includes('createdb')).at(-1);
    assert.match(staging, /^ferae_restore_[0-9a-f]{24}$/u);
    const previous = staging.replace('restore', 'previous');
    const staged = position(args => args.includes('pg_restore') && args.includes(staging));
    const migrated = position(args => args.includes('DATABASE_NAME=' + staging) && args.some(arg => arg.includes('await migrate()')));
    const stopped = position(args => args.includes('stop') && args.includes('app'));
    const extracted = position(args => args.includes('-xzf'));
    const renamed = position(args => args.includes(`BEGIN; ALTER DATABASE "vibe" RENAME TO ${previous}; ALTER DATABASE ${staging} RENAME TO "vibe"; COMMIT;`));
    const restarted = position(args => args.includes('--force-recreate') && args.at(-1) === 'app');
    const dropped = position(args => args.includes('dropdb'));
    const workerStop = position(args => args.includes('stop') && args.at(-1) === 'worker');
    const workerRestart = position(args => args.includes('--force-recreate') && args.at(-1) === 'worker');
    assert.ok(stopped < workerStop && workerStop < extracted && restarted < workerRestart && workerRestart < dropped);
    assert.ok(staged >= 0 && staged < migrated && migrated < stopped && stopped < extracted &&
      extracted < renamed && renamed < restarted && restarted < dropped, JSON.stringify({ staged, migrated, stopped, extracted, renamed, restarted, dropped }));
    assert.deepEqual(commands.filter(args => args.includes('dropdb')).map(args => args.at(-1)), [previous]);
    assert.ok(commands.some(args => args.includes('backup') && args.includes('--force-recreate')), 'a running backup service is restarted on the restored data');
    assert.deepEqual((await readdir(d.dir)).filter(entry => /^\.(?:ferae|vibe)-restore-/u.test(entry)), []);

    await writeFile(path.join(d.dir, 'not-a-backup.tar'), 'plain text');
    assert.notEqual(d.invoke('restore.mjs', [path.join(d.dir, 'not-a-backup.tar'), '--check']).status, 0);
    assert.notEqual(d.invoke('restore.mjs', [path.join(d.dir, 'missing'), '--check']).status, 0);
  } finally { await d.cleanup(); }
});

test('a restore that cannot succeed stops before the deployment is touched', async () => {
  const d = await deployment();
  try {
    const backup = path.join(d.dir, 'snapshot');
    d.run('backup.mjs', [backup]);
    const manifest = JSON.parse(await readFile(path.join(backup, 'manifest.json'), 'utf8'));
    assert.equal(manifest.mode, 'offline');
    assert.deepEqual(manifest.schema_migrations, ['001-core.sql', '002-research.sql']);
    const masterKey = path.join(d.secrets, 'master_key');
    await chmod(masterKey, 0o600); await writeFile(masterKey, 'key-of-this-host\n'); await chmod(masterKey, 0o444);
    const untouched = async (result, pattern) => {
      assert.notEqual(result.status, 0); assert.match(result.stderr, pattern);
      assert.equal(await readFile(masterKey, 'utf8'), 'key-of-this-host\n');
      assert.deepEqual(d.destructive(await d.commands()).filter(args => !(args.includes('dropdb') && /^ferae_restore_[0-9a-f]{24}$/u.test(args.at(-1)))), [], 'only the staging database may be dropped');
      await writeFile(d.log, '');
    };
    await writeFile(d.log, '');

    await untouched(d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_SECRETS_DIR: d.envFile }), /ENOTDIR/u);
    // The application image is older than the schema in the backup.
    await untouched(d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_TEST_APP_MIGRATIONS: '001-core.sql' }), /newer application.*002-research\.sql/su);
    await untouched(d.invoke('restore.mjs', [backup, '--check'], { FERAE_TEST_DUMP_MIGRATIONS: '001-core.sql,999-new.sql' }), /ledger .* differs/u);
    await untouched(d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_TEST_FAIL: '--file=/dev/null' }), /Docker Compose exec failed/u);
    await untouched(d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_TEST_FAIL: '--input-type=module' }), /could not be loaded or migrated/u);
    // This server cannot load the dump: it only ever reaches the staging database.
    await untouched(d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_TEST_FAIL: 'createdb' }), /Docker Compose exec failed/u);
    const unloadable = d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_TEST_FAIL: '--exit-on-error' });
    assert.match(unloadable.stderr, /could not be loaded or migrated. The original deployment was not changed/u);
    assert.ok((await d.commands()).some(args => args.includes('dropdb') && /^ferae_restore_[0-9a-f]{24}$/u.test(args.at(-1))), 'the failed staging database is removed');
    await untouched(unloadable, /could not be loaded/u);
    // An unreadable file archive is found before anything is replaced.
    await untouched(d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_TEST_FAIL: '-tzf' }), /Docker Compose exec failed/u);
    await writeFile(d.envFile, 'PUBLIC_ORIGIN=http://localhost:3000\nWEBAUTHN_RP_ID=different.example.org\n');
    await untouched(d.invoke('restore.mjs', [backup, '--confirm-restore']), /WEBAUTHN_RP_ID differs/u);
    // A different origin needs an explicit decision; --check only reports it.
    await writeFile(d.envFile, 'PUBLIC_ORIGIN=https://new.example.org\nWEBAUTHN_RP_ID=new.example.org\n');
    await untouched(d.invoke('restore.mjs', [backup, '--confirm-restore']), /PUBLIC_ORIGIN differs/u);
    assert.match(d.run('restore.mjs', [backup, '--check']).stdout, /Note: PUBLIC_ORIGIN differs/u);
    await writeFile(d.log, '');
    assert.match(d.run('restore.mjs', [backup, '--confirm-restore', '--allow-origin-change']).stdout, /existing passkeys are bound to the old RP ID/u);
    assert.notEqual(await readFile(masterKey, 'utf8'), 'key-of-this-host\n');
    // A tampered backup, or a missing confirmation, never starts.
    await chmod(path.join(backup, 'database.dump'), 0o600); await writeFile(path.join(backup, 'database.dump'), 'tampered');
    assert.match(d.invoke('restore.mjs', [backup, '--check']).stderr, /checksum mismatch: database\.dump/u);
    assert.equal(d.invoke('restore.mjs', [backup]).status, 1);
    assert.equal(d.invoke('restore.mjs', [backup, '--confirm-restore', '--force']).status, 1);

    // A failed backup leaves no directory that could pass for one.
    const failed = d.invoke('backup.mjs', [path.join(d.dir, 'broken')], { FERAE_TEST_FAIL: 'pg_dump' });
    assert.notEqual(failed.status, 0);
    await assert.rejects(stat(path.join(d.dir, 'broken')), { code: 'ENOENT' });
    assert.ok((await d.commands()).some(args => args.includes('start') && args.includes('app')), 'the application is started again after a failed backup');
  } finally { await d.cleanup(); }
});

test('Ferae deployment arguments select the destination and take precedence over legacy names', async () => {
  const d = await deployment();
  try {
    const snapshot = path.join(d.dir, 'selected');
    const target = path.join(d.dir, 'target.env');
    const selected = path.join(d.dir, 'ferae.yaml');
    const options = {
      FERAE_ENV_FILE: target, FERAE_SECRETS_DIR: d.secrets, FERAE_COMPOSE_FILE: selected,
      FERAE_COMPOSE_OVERRIDE_FILE: selected + '.override', VIBE_COMPOSE_OVERRIDE_FILE: 'other.yaml',
      VIBE_SECRETS_DIR: path.join(d.dir, 'unused-directory'),
    };
    await writeFile(target, 'PUBLIC_ORIGIN="https://ferae.example"\nWEBAUTHN_RP_ID=ferae.example\n');
    const result = d.run('backup.mjs', [snapshot], options);
    assert.match(result.stderr, /FERAE_SECRETS_DIR overrides VIBE_SECRETS_DIR/u);
    assert.ok(!result.stderr.includes('unused-directory'));
    const manifest = JSON.parse(await readFile(path.join(snapshot, 'manifest.json'), 'utf8'));
    assert.equal(manifest.public_origin, 'https://ferae.example');
    assert.equal(manifest.webauthn_rp_id, 'ferae.example');
    d.run('restore.mjs', [snapshot, '--confirm-restore'], options);
    for (const args of await d.commands()) {
      assert.equal(args[args.indexOf('--env-file') + 1], target);
      assert.deepEqual(args.flatMap((arg, i) => arg === '-f' ? [args[i + 1]] : []), [selected, selected + '.override']);
    }
  } finally { await d.cleanup(); }
});

test('legacy snapshots without a manifest ledger still check the actual dump before touching services', async () => {
  const d = await deployment();
  try {
    const snapshot = path.join(d.dir, 'legacy');
    d.run('backup.mjs', [snapshot]);
    const file = path.join(snapshot, 'manifest.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    delete manifest.schema_migrations;
    delete manifest.product;
    delete manifest.client_origins;
    delete manifest.default_client_origin;
    delete manifest.webauthn_rp_id;
    await writeFile(file, JSON.stringify(manifest));
    await writeFile(d.log, '');
    const result = d.invoke('restore.mjs', [snapshot, '--confirm-restore'], { FERAE_TEST_DUMP_MIGRATIONS: '001-core.sql,042-another-line.sql' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /newer application.*042-another-line\.sql/u);
    assert.deepEqual(d.destructive(await d.commands()), []);
  } finally { await d.cleanup(); }
});

test('restore failures keep the original files before promotion and stop services after a failed restart', async () => {
  const d = await deployment();
  try {
    const backup = path.join(d.dir, 'recovery');
    d.run('backup.mjs', [backup]);
    const names = await readdir(d.secrets);
    const key = path.join(d.secrets, 'master_key');
    const original = await readFile(key, 'utf8');
    await chmod(key, 0o600);
    await writeFile(key, 'different-local-key\n');
    await writeFile(d.log, '');
    const unpack = d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_TEST_FAIL: '-xzf' });
    assert.notEqual(unpack.status, 0);
    assert.match(unpack.stderr, /Original data retained/u);
    assert.equal(await readFile(key, 'utf8'), 'different-local-key\n');
    assert.deepEqual(await readdir(d.secrets), names);
    const calls = await d.commands();
    assert.ok(!calls.some(args => args.some(arg => arg.includes('RENAME TO'))));
    assert.ok(calls.some(args => args.includes('dropdb') && /^ferae_restore_[0-9a-f]{24}$/u.test(args.at(-1))));
    assert.ok(calls.some(args => args.some(arg => arg.includes("rmSync('/app/data/.ferae_restore_"))));

    await writeFile(d.log, '');
    const restart = d.invoke('restore.mjs', [backup, '--confirm-restore'], { FERAE_TEST_FAIL: '--force-recreate' });
    assert.notEqual(restart.status, 0);
    assert.match(restart.stderr, /previous database remains as ferae_previous_[0-9a-f]{24}/u);
    assert.equal(await readFile(key, 'utf8'), original);
    assert.deepEqual(await readdir(d.secrets), names);
    const after = await d.commands();
    assert.ok(!after.some(args => args.includes('dropdb')));
    const failed = after.findIndex(args => args.includes('--force-recreate'));
    assert.ok(failed >= 0);
    for (const service of ['app', 'compiler', 'pdf', 'backup', 'worker']) {
      assert.ok(after.slice(failed + 1).some(args => args.includes('stop') && args.at(-1) === service));
    }
  } finally { await d.cleanup(); }
});

test('offline exports pause all writers, restore only active services even on error and support pre-worker projects', async () => {
  const d = await deployment();
  try {
    for (const [i, extra] of [{}, { TEST_NO_WORKER: '1' }, { FERAE_TEST_FAIL: 'pg_dump' }].entries()) {
      await writeFile(d.log, '');
      const result = d.invoke('backup.mjs', [path.join(d.dir, 'snapshot-' + i)], extra);
      assert.equal(result.status === 0, !extra.FERAE_TEST_FAIL, result.stderr);
      const commands = await d.commands();
      const index = (arg, service) => commands.findIndex(args => args.includes(arg) && (!service || args.at(-1) === service));
      const api = index('stop', 'app'), worker = index('stop', 'worker'), dump = index('pg_dump'), restart = index('start');
      assert.ok(api !== -1 && api < dump && dump < restart);
      if (extra.TEST_NO_WORKER) assert.equal(worker, -1);
      else assert.ok(api < worker && worker < dump);
      assert.deepEqual(commands[restart].slice(commands[restart].indexOf('start') + 1), extra.TEST_NO_WORKER ? ['app'] : ['app', 'worker']);
    }
  } finally { await d.cleanup(); }
});

test('the rendered database identity must match the app before stopping any writers', async () => {
  const d = await deployment();
  try {
    const backup = path.join(d.dir, 'backup');
    const settings = await readFile(d.envFile, 'utf8');
    assert.match(settings, /^COMPOSE_PROJECT_NAME=ferae$/mu);
    assert.match(settings, /^FERAE_POSTGRES_DB=ferae$/mu);
    assert.match(settings, /^FERAE_EXECUTION_DIR=\/run\/ferae-execution$/mu);
    const refused = d.invoke('backup.mjs', [backup], { FERAE_TEST_TARGET: 'unrelated' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /target Compose database/u);
    assert.deepEqual(d.destructive(await d.commands()), []);
    d.run('backup.mjs', [backup]);
    const dump = (await d.commands()).find(args => args.includes('pg_dump'));
    assert.deepEqual(dump.slice(dump.indexOf('-U'), dump.indexOf('-d') + 2), ['-U', 'ferae', '-d', 'ferae']);
    await writeFile(d.log, '');
    for (const name of ['template1', 'postgres', 'one;two']) {
      await writeFile(d.envFile, settings.replace('FERAE_POSTGRES_DB=ferae', 'FERAE_POSTGRES_DB=' + name));
      for (const action of ['--check', '--confirm-restore']) {
        const result = d.invoke('restore.mjs', [backup, action]);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /target Compose database/u);
      }
    }
    assert.deepEqual(d.destructive(await d.commands()), []);
    await rm(d.envFile);
    d.run('init-deploy.mjs', ['--origin', 'http://localhost:3000']);
    assert.doesNotMatch(await readFile(d.envFile, 'utf8'), /^(COMPOSE_PROJECT_NAME|FERAE_POSTGRES_DB|FERAE_EXECUTION_DIR)=/mu);
  } finally { await d.cleanup(); }
});
