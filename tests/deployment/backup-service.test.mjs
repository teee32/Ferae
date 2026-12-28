import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupName, copyColumn, deploymentEnv, expiredBackups, isAutomaticBackup, isDue, isHealthy, missingFiles, nextRun, parseKeep, parseSchedule } from '../../deploy/backup/lib.mjs';
import { sha256 } from '../../scripts/deploy-common.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const service = path.join(root, 'deploy', 'backup', 'service.mjs');

test('schedule, retention and health rules of the automatic backup service', () => {
  assert.deepEqual(parseSchedule('03:30'), { hour: 3, minute: 30 });
  assert.deepEqual(parseSchedule(' 23:59 '), { hour: 23, minute: 59 });
  for (const value of ['', '3:30', '24:00', '12:60', 'daily', '0330', undefined]) assert.throws(() => parseSchedule(value), /HH:MM/u);
  assert.equal(parseKeep('0'), 0); assert.equal(parseKeep('14'), 14);
  for (const value of ['-1', '1.5', 'all', '']) assert.throws(() => parseKeep(value), /BACKUP_KEEP/u);

  // Local wall-clock arithmetic: the same assertions hold in any process time zone.
  const morning = new Date(2026, 10, 15, 2, 0, 0);
  const sameDay = nextRun({ hour: 3, minute: 30 }, morning);
  assert.deepEqual([sameDay.getDate(), sameDay.getHours(), sameDay.getMinutes(), sameDay.getSeconds()], [15, 3, 30, 0]);
  const exact = nextRun({ hour: 3, minute: 30 }, sameDay);
  assert.deepEqual([exact.getDate(), exact.getHours()], [16, 3], 'the scheduled instant itself moves to the next day');
  const monthEnd = nextRun({ hour: 0, minute: 5 }, new Date(2026, 10, 30, 12, 0, 0));
  assert.deepEqual([monthEnd.getMonth(), monthEnd.getDate()], [11, 1]);

  const schedule = { hour: 3, minute: 30 };
  const now = new Date(2026, 10, 15, 9, 0, 0);
  assert.equal(isDue(schedule, now, null), true, 'the first backup runs at once');
  assert.equal(isDue(schedule, now, new Date(2026, 10, 15, 3, 30, 5)), false);
  assert.equal(isDue(schedule, now, new Date(2026, 10, 14, 3, 30, 5)), true, 'a run missed while the service was down is caught up');
  assert.equal(isDue(schedule, new Date(2026, 10, 15, 3, 29, 0), new Date(2026, 10, 14, 3, 30, 5)), false);

  const stamp = new Date(Date.UTC(2026, 10, 15, 3, 30, 7, 123));
  assert.equal(backupName(stamp), 'auto-20261115T033007Z');
  assert.equal(isAutomaticBackup('auto-20261115T033007Z'), true);
  for (const name of ['2026-11-15T03-30-07-123Z', 'auto-latest', '.partial-auto-20261115T033007Z', 'auto-20261115T033007Z.tar', 'status.json']) assert.equal(isAutomaticBackup(name), false);
  const names = ['auto-20261113T033000Z', 'manual-before-upgrade', 'auto-20261115T033000Z', 'auto-20261114T033000Z', '2026-11-01T00-00-00-000Z'];
  assert.deepEqual(expiredBackups(names, 2), ['auto-20261113T033000Z']);
  assert.deepEqual(expiredBackups(names, 5), []);
  assert.deepEqual(expiredBackups(names, 0), [], '0 keeps everything');

  const day = 24 * 60 * 60 * 1000;
  assert.equal(isHealthy({ state: 'starting' }, now, 2 * day), true);
  assert.equal(isHealthy({ state: 'ok', last_success_at: new Date(now - day).toISOString(), last_error: null }, now, 2 * day), true);
  assert.equal(isHealthy({ state: 'ok', last_success_at: new Date(now - 3 * day).toISOString() }, now, 2 * day), false);
  assert.equal(isHealthy({ state: 'failed', last_success_at: new Date(now - 1000).toISOString(), last_error: 'disk full' }, now, 2 * day), false);
  assert.equal(isHealthy({}, now, 2 * day), false);
  assert.equal(isHealthy(null, now, 2 * day), false);
});

test('the schedule follows the container time zone', () => {
  const script = "import { nextRun } from './deploy/backup/lib.mjs'; process.stdout.write(nextRun({ hour: 3, minute: 30 }, new Date('2026-11-15T12:00:00Z')).toISOString());";
  const at = zone => spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env: { ...process.env, TZ: zone }, encoding: 'utf8' }).stdout;
  assert.equal(at('UTC'), '2026-11-16T03:30:00.000Z');
  assert.equal(at('Asia/Singapore'), '2026-11-15T19:30:00.000Z');
});

test('stored file paths are read from the dump and compared with the file archive', () => {
  const sql = [
    '--', '-- PostgreSQL database dump', '--', 'SET statement_timeout = 0;', '',
    'COPY public.document_revisions (id, document_id, hash, filename, mime, storage_path, byte_size, parse_status, error, created_at) FROM stdin;',
    '1\td\th\tA\\tB.pdf\tapplication/pdf\t/app/data/assets/one.pdf\t10\tready\t\\N\t2026-01-01',
    '2\td\th\tnote.md\ttext/markdown\t/app/data/assets/back\\\\slash.md\t10\tready\t\\N\t2026-01-01',
    '3\td\th\tgone.pdf\tapplication/pdf\t/app/data/assets/gone.pdf\t10\tready\tboom\t2026-01-01',
    '4\td\th\tnull.pdf\tapplication/pdf\t\\N\t10\tready\t\\N\t2026-01-01',
    '\\.', '', '-- PostgreSQL database dump complete', '',
  ].join('\n');
  const paths = copyColumn(sql, 'document_revisions', 'storage_path');
  assert.deepEqual(paths, ['/app/data/assets/one.pdf', '/app/data/assets/back\\slash.md', '/app/data/assets/gone.pdf']);
  assert.deepEqual(copyColumn(sql, 'document_revisions', 'filename').slice(0, 1), ['A\tB.pdf']);
  assert.throws(() => copyColumn(sql, 'document_revisions', 'absent'), /no document_revisions\.absent/u);
  assert.throws(() => copyColumn(sql, 'schema_migrations', 'name'), /no data section/u);
  assert.deepEqual(copyColumn('COPY public.schema_migrations (name, applied_at) FROM stdin;\n\\.\n', 'schema_migrations', 'name'), []);

  const archive = ['./', './assets/', './assets/one.pdf', './assets/back\\slash.md', './local-model-origins.json'];
  assert.deepEqual(missingFiles(paths, archive), ['/app/data/assets/gone.pdf']);
  assert.deepEqual(missingFiles(['/elsewhere/one.pdf', '/app/database/assets/one.pdf'], archive), ['/elsewhere/one.pdf', '/app/database/assets/one.pdf'], 'files outside the data volume cannot be in the archive');
  assert.deepEqual(missingFiles(['/srv/data/assets/one.pdf'], archive, '/srv/data/'), []);

  const recorded = deploymentEnv({ PUBLIC_ORIGIN: 'https://reading.example.org', TZ: 'UTC', MASTER_KEY: 'never recorded', PDF_SERVICE_URL: '' }, ['PUBLIC_ORIGIN', 'PDF_SERVICE_URL', 'TZ']);
  assert.match(recorded, /^PUBLIC_ORIGIN=https:\/\/reading\.example\.org$/mu);
  assert.ok(!recorded.includes('never recorded') && !recorded.includes('PDF_SERVICE_URL'));
});

/** Runs the real service with stand-ins for the PostgreSQL client tools; tar and the file handling are real. */
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'ferae-backup-service-'));
  const bin = path.join(dir, 'bin'), data = path.join(dir, 'data'), secrets = path.join(dir, 'secrets'), backups = path.join(dir, 'backups');
  for (const entry of [bin, path.join(data, 'assets'), path.join(data, 'pdf-pages'), path.join(data, 'uploads', 'session'), path.join(data, 'tool-work'), secrets, backups]) await mkdir(entry, { recursive: true });
  await writeFile(path.join(data, 'assets', 'one.pdf'), '%PDF-1.7 fixture');
  await writeFile(path.join(data, 'local-model-origins.json'), '[]');
  await writeFile(path.join(data, 'pdf-pages', 'cache.png'), 'cache');
  await writeFile(path.join(data, 'uploads', 'session', 'chunk-0'), 'partial upload');
  await writeFile(path.join(data, 'tool-work', 'scratch'), 'scratch');
  await writeFile(path.join(secrets, 'master_key'), Buffer.alloc(32, 5).toString('base64') + '\n');
  for (const name of ['bootstrap_token', 'compiler_token', 'db_password']) await writeFile(path.join(secrets, name), `${name}-fixture\n`);
  await writeFile(path.join(dir, 'revisions.json'), JSON.stringify([path.join(data, 'assets', 'one.pdf')]));
  // Extensionless Node fixtures inherit the nearest package type. Keep the
  // simulated tools CommonJS if TMPDIR is inside this ESM checkout.
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  await writeFile(path.join(bin, 'pg_dump'), `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.STUB_LOG, 'pg_dump ' + (process.env.PGPASSWORD === 'db_password-fixture' ? 'authenticated' : 'no-password') + '\\n');
if (process.env.STUB_FAIL_DUMP === '1') { console.error('connection to server failed'); process.exit(1); }
fs.writeFileSync(process.argv[process.argv.indexOf('--file') + 1], 'PGDMP fixture dump');
`);
  await writeFile(path.join(bin, 'pg_restore'), `#!/usr/bin/env node
const fs = require('node:fs');
const table = process.argv.find(arg => arg.startsWith('--table=')).slice(8);
if (table === 'schema_migrations') process.stdout.write('COPY public.schema_migrations (name, applied_at) FROM stdin;\\n002-research.sql\\t2026-01-01\\n001-core.sql\\t2026-01-01\\n\\\\.\\n');
else process.stdout.write('COPY public.document_revisions (id, storage_path) FROM stdin;\\n' + JSON.parse(fs.readFileSync(process.env.STUB_REVISIONS, 'utf8')).map((file, index) => index + '\\t' + file).join('\\n') + '\\n\\\\.\\n');
`);
  await chmod(path.join(bin, 'pg_dump'), 0o755); await chmod(path.join(bin, 'pg_restore'), 0o755);
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`, STUB_LOG: path.join(dir, 'stub.log'), STUB_REVISIONS: path.join(dir, 'revisions.json'),
    BACKUP_OUTPUT_DIR: backups, BACKUP_DATA_DIR: data, BACKUP_SECRETS_DIR: secrets, BACKUP_MIN_FREE_BYTES: '0', BACKUP_KEEP: '7', BACKUP_SCHEDULE: '03:30',
    PUBLIC_ORIGIN: 'http://localhost:3000', WEBAUTHN_RP_ID: 'localhost', TZ: 'UTC',
    FERAE_CLIENT_ORIGINS: 'http://localhost:6100,http://localhost:3000', FERAE_DEFAULT_CLIENT_ORIGIN: 'http://localhost:6100',
  };
  delete env.PGPASSWORD; delete env.DATABASE_PASSWORD_FILE;
  const run = (mode, extra = {}) => spawnSync(process.execPath, [service, mode], { env: { ...env, ...extra }, encoding: 'utf8' });
  const automatic = async () => (await readdir(backups)).filter(isAutomaticBackup).sort();
  const status = async () => JSON.parse(await readFile(path.join(backups, 'status.json'), 'utf8'));
  return { dir, data, secrets, backups, env, run, automatic, status, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('one automatic backup: consistent manifest, exclusions, private modes and a restorable layout', async () => {
  const f = await fixture();
  try {
    const result = f.run('--once');
    assert.equal(result.status, 0, result.stderr);
    const [name] = await f.automatic();
    assert.ok(name, 'the backup is published under its final name');
    const backup = path.join(f.backups, name);
    const manifest = JSON.parse(await readFile(path.join(backup, 'manifest.json'), 'utf8'));
    assert.equal(manifest.format, 1); assert.equal(manifest.mode, 'online'); assert.equal(manifest.public_origin, 'http://localhost:3000');
    assert.equal(manifest.product, 'Ferae');
    assert.equal(manifest.webauthn_rp_id, 'localhost');
    assert.deepEqual(manifest.client_origins, ['http://localhost:3000', 'http://localhost:6100']);
    assert.equal(manifest.default_client_origin, 'http://localhost:6100');
    const settings = await readFile(path.join(backup, 'deployment.env'), 'utf8');
    assert.match(settings, /^FERAE_DEFAULT_CLIENT_ORIGIN=http:\/\/localhost:6100$/mu);
    assert.ok(!settings.includes('db_password-fixture'));
    assert.deepEqual(manifest.schema_migrations, ['001-core.sql', '002-research.sql']);
    assert.deepEqual(manifest.warnings, []);
    assert.deepEqual(Object.keys(manifest.files).sort(), ['database.dump', 'deployment.env', 'files.tar.gz', 'secrets/bootstrap_token', 'secrets/compiler_token', 'secrets/db_password', 'secrets/master_key']);
    for (const [file, checksum] of Object.entries(manifest.files)) assert.equal(checksum, await sha256(path.join(backup, file)), file);
    assert.deepEqual(await readFile(path.join(backup, 'secrets', 'master_key')), await readFile(path.join(f.secrets, 'master_key')));
    assert.equal((await stat(path.join(backup, 'secrets', 'master_key'))).mode & 0o777, 0o600);
    const listing = spawnSync('tar', ['-tzf', path.join(backup, 'files.tar.gz')], { encoding: 'utf8' }).stdout.split('\n');
    assert.ok(listing.includes('./assets/one.pdf') && listing.includes('./local-model-origins.json'));
    assert.ok(!listing.some(entry => /pdf-pages|uploads|tool-work/u.test(entry)), 'caches and unfinished uploads are not archived');
    for (const entry of [backup, path.join(backup, 'secrets')]) assert.equal((await stat(entry)).mode & 0o077, 0, `${entry} is private`);
    for (const file of ['database.dump', 'files.tar.gz', 'manifest.json', 'deployment.env']) assert.equal((await stat(path.join(backup, file))).mode & 0o077, 0, `${file} is private`);
    assert.match(await readFile(f.env.STUB_LOG, 'utf8'), /^pg_dump authenticated\n$/u, 'the database password comes from the secret file');
    const status = await f.status();
    assert.equal(status.state, 'ok'); assert.equal(status.last_success_name, name); assert.equal(status.last_error, null);
    assert.deepEqual((await readdir(f.backups)).filter(entry => entry.startsWith('.')), [], 'no partial directory or lock is left behind');
    assert.equal(f.run('--health').status, 0);

    // The manual restore command accepts an automatic backup unchanged.
    const bin = path.join(f.dir, 'docker-bin'); await mkdir(bin);
    await writeFile(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs'); const args = process.argv.slice(2);
fs.appendFileSync(process.env.FERAE_TEST_DOCKER_LOG, JSON.stringify(args) + '\\n');
if (args.includes('config') && args.includes('json')) fs.writeSync(1, JSON.stringify({ services: {
  db: { environment: { POSTGRES_DB: 'vibe', POSTGRES_USER: 'vibe' } },
  app: { environment: { DATABASE_NAME: 'vibe', DATABASE_USER: 'vibe' } },
} }));
if (args.includes('--table=schema_migrations')) fs.writeSync(1, 'COPY public.schema_migrations (name) FROM stdin;\\n002-research.sql\\n001-core.sql\\n\\\\.\\n');
if (args.some(arg => arg.includes('dist-server/migrations'))) fs.writeSync(1, JSON.stringify(['001-core.sql', '002-research.sql', '003-later.sql']));
`);
    await chmod(path.join(bin, 'docker'), 0o755);
    const envFile = path.join(f.dir, 'target.env'); await writeFile(envFile, 'PUBLIC_ORIGIN=http://localhost:3000\nWEBAUTHN_RP_ID=localhost\n');
    const log = path.join(f.dir, 'docker.jsonl');
    const check = spawnSync(process.execPath, [path.join(root, 'scripts', 'restore.mjs'), backup, '--check'],
      { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, FERAE_TEST_DOCKER_LOG: log, FERAE_ENV_FILE: envFile, FERAE_SECRETS_DIR: f.secrets, FERAE_COMPOSE_FILE: path.join(f.dir, 'compose.yaml') }, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /Backup verified/u);
    assert.match(check.stdout, /Client settings differ.*FERAE_CLIENT_ORIGINS/u);
    assert.ok(!check.stdout.includes('localhost:6100'));
  } finally { await f.cleanup(); }
});

test('files deleted during a backup are retried, then recorded as a warning', async () => {
  const f = await fixture();
  try {
    await writeFile(f.env.STUB_REVISIONS, JSON.stringify([path.join(f.data, 'assets', 'one.pdf'), path.join(f.data, 'assets', 'deleted-meanwhile.pdf')]));
    const result = f.run('--once');
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await readFile(f.env.STUB_LOG, 'utf8')).match(/pg_dump/gu).length, 3, 'the dump and the file archive are taken again together');
    const [name] = await f.automatic();
    const manifest = JSON.parse(await readFile(path.join(f.backups, name, 'manifest.json'), 'utf8'));
    assert.equal(manifest.warnings.length, 1); assert.match(manifest.warnings[0], /1 stored file/u);
    assert.deepEqual((await f.status()).warnings, manifest.warnings);
    assert.equal(manifest.files['database.dump'], await sha256(path.join(f.backups, name, 'database.dump')));
  } finally { await f.cleanup(); }
});

test('retention removes only expired automatic backups; failures leave nothing behind and are reported', async () => {
  const f = await fixture();
  try {
    for (const old of ['auto-20200101T000000Z', 'auto-20200102T000000Z', 'auto-20200103T000000Z', 'manual-before-upgrade', '2020-01-01T00-00-00-000Z']) {
      await mkdir(path.join(f.backups, old)); await writeFile(path.join(f.backups, old, 'manifest.json'), '{"format":1,"created_at":"2020-01-01T00:00:00Z"}');
    }
    await mkdir(path.join(f.backups, '.partial-auto-20200104T000000Z'));

    const failed = f.run('--once', { STUB_FAIL_DUMP: '1', BACKUP_KEEP: '2' });
    assert.equal(failed.status, 1); assert.match(failed.stderr, /pg_dump failed.*connection to server failed/su);
    assert.equal((await f.automatic()).length, 3, 'a failed run removes no older backup');
    assert.deepEqual((await readdir(f.backups)).filter(entry => entry.startsWith('.')), []);
    const failure = await f.status();
    assert.equal(failure.state, 'failed'); assert.match(failure.last_error, /pg_dump failed/u);
    assert.equal(f.run('--health').status, 1);

    assert.equal(f.run('--once', { BACKUP_KEEP: '2' }).status, 0);
    const kept = await f.automatic();
    assert.equal(kept.length, 2); assert.equal(kept[0], 'auto-20200103T000000Z');
    assert.deepEqual((await readdir(f.backups)).filter(entry => !isAutomaticBackup(entry)).sort(), ['2020-01-01T00-00-00-000Z', 'manual-before-upgrade', 'status.json']);
    assert.equal((await f.status()).last_error, null);
    assert.equal(f.run('--health').status, 0);
  } finally { await f.cleanup(); }
});

test('the service refuses bad settings, low disk space, a running backup and an unwritable directory', async () => {
  const f = await fixture();
  try {
    assert.match(f.run('--once', { BACKUP_SCHEDULE: '25:00' }).stderr, /BACKUP_SCHEDULE/u);
    assert.match(f.run('--once', { BACKUP_KEEP: 'many' }).stderr, /BACKUP_KEEP/u);
    const full = f.run('--once', { BACKUP_MIN_FREE_BYTES: String(2 ** 60) });
    assert.equal(full.status, 1); assert.match(full.stderr, /MiB free/u);
    assert.deepEqual(await f.automatic(), []);

    const lock = path.join(f.backups, '.backup.lock'); await mkdir(lock);
    const busy = f.run('--once');
    assert.equal(busy.status, 1); assert.match(busy.stderr, /Another backup is running/u);
    const stale = new Date(Date.now() - 7 * 60 * 60 * 1000); await utimes(lock, stale, stale);
    assert.equal(f.run('--once').status, 0, 'a lock left by a killed run is taken over');
    assert.equal((await f.automatic()).length, 1);

    if (process.getuid?.() !== 0) {
      await chmod(f.backups, 0o500);
      try {
        const denied = f.run('--once');
        assert.equal(denied.status, 1); assert.match(denied.stderr, /not writable by uid.*chown|not writable by uid.*install -d/su);
      } finally { await chmod(f.backups, 0o700); }
    }
    assert.equal(f.run('--unknown').status, 2);
  } finally { await f.cleanup(); }
});
