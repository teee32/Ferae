#!/usr/bin/env node
// Optional automatic backup service (Compose profile "backup").
// It has no Docker socket: it dumps PostgreSQL over the private network and
// reads the application data volume read-only, while the application keeps running.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, constants, copyFile, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { backupName, clientSettings, copyColumn, deploymentEnv, expiredBackups, isAutomaticBackup, isDue, isHealthy, missingFiles, nextRun, parseKeep, parseSchedule, PARTIAL_PREFIX } from './lib.mjs';

// Backups hold encryption keys: everything this process and its children create is owner-only.
process.umask(0o077);
const env = process.env;
const backupDir = env.BACKUP_OUTPUT_DIR || '/backups';
const dataDir = env.BACKUP_DATA_DIR || '/app/data';
const secretsDir = env.BACKUP_SECRETS_DIR || '/run/secrets';
const statusPath = path.join(backupDir, 'status.json');
const lockPath = path.join(backupDir, '.backup.lock');
const minimumFree = Number(env.BACKUP_MIN_FREE_BYTES || 2 * 1024 * 1024 * 1024);
const SECRETS = ['master_key', 'bootstrap_token', 'compiler_token', 'db_password'];
const OPTIONAL_SECRETS = ['pdf_service_token'];
// Caches, scratch space and unfinished upload chunks are rebuilt or re-sent; they are not part of a backup.
const EXCLUDED = ['./pdf-pages', './uploads', './tool-work'];
const RECORDED_ENV = ['PUBLIC_ORIGIN', 'WEBAUTHN_RP_ID', 'PUBLIC_HOSTNAME', 'FERAE_CLIENT_ORIGINS', 'FERAE_DEFAULT_CLIENT_ORIGIN', 'MODEL_ALLOWED_ORIGINS', 'DOCLING_SERVICE_URL', 'PDF_SERVICE_URL', 'BACKUP_SCHEDULE', 'BACKUP_KEEP', 'TZ'];
const children = new Set();
let stopping = false;

const log = (message) => console.log(`${new Date().toISOString()} ${message}`);

function run(command, args, { output, capture = false, allowed = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', output || capture ? 'pipe' : 'ignore', 'pipe'] });
    children.add(child);
    const chunks = []; let errors = '';
    if (output) child.stdout.pipe(output);
    else if (capture) child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); });
    child.once('error', error => { children.delete(child); reject(error); });
    child.once('close', (code, signal) => {
      children.delete(child);
      if (code === null || !allowed.includes(code)) reject(new Error(`${command} failed (${signal ?? `exit ${code}`}): ${errors.trim() || 'no output'}`));
      else resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr: errors });
    });
  });
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest('hex');
}

async function readStatus() {
  try { return JSON.parse(await readFile(statusPath, 'utf8')); } catch { return {}; }
}
async function writeStatus(change) {
  const next = { ...(await readStatus()), ...change, updated_at: new Date().toISOString() };
  const temporary = `${statusPath}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, statusPath);
  return next;
}

async function configure() {
  const schedule = parseSchedule(env.BACKUP_SCHEDULE || '03:30');
  const keep = parseKeep(env.BACKUP_KEEP ?? '7');
  if (!Number.isFinite(minimumFree) || minimumFree < 0) throw new Error('BACKUP_MIN_FREE_BYTES must be a number of bytes');
  try { await access(backupDir, constants.W_OK | constants.X_OK); }
  catch { throw new Error(`The backup directory is not writable by uid ${process.getuid?.()}. On the host run: sudo install -d -m 700 -o 1000 -g 1000 <BACKUP_DIR> (default deploy/backups/auto)`); }
  if (!env.PGPASSWORD) env.PGPASSWORD = (await readFile(env.DATABASE_PASSWORD_FILE || path.join(secretsDir, 'db_password'), 'utf8')).trim();
  return { schedule, keep };
}

async function acquireLock() {
  try { await mkdir(lockPath, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const age = Date.now() - (await stat(lockPath)).mtimeMs;
    // A lock left by a killed container is taken over; a live run refreshes nothing, so allow six hours.
    if (age < 6 * 60 * 60 * 1000) throw new Error('Another backup is running');
    await rm(lockPath, { recursive: true, force: true });
    await mkdir(lockPath, { mode: 0o700 });
  }
  return () => rm(lockPath, { recursive: true, force: true });
}

async function attempt(directory) {
  const dump = path.join(directory, 'database.dump');
  const archive = path.join(directory, 'files.tar.gz');
  await rm(dump, { force: true }); await rm(archive, { force: true });
  // The dump is one consistent snapshot. Files are archived after it: a revision's file is
  // written before its row commits, so every row in the dump already has its file on disk.
  await run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', dump]);
  const stream = createWriteStream(archive, { mode: 0o600 });
  const finished = new Promise((resolve, reject) => { stream.once('finish', resolve); stream.once('error', reject); });
  // GNU tar exits 1 when a file changed or vanished while it was read; the comparison below decides whether that matters.
  const [tar] = await Promise.all([run('tar', ['-C', dataDir, ...EXCLUDED.map(entry => `--exclude=${entry}`), '-czf', '-', '.'], { output: stream, allowed: [0, 1] }), finished]);
  const listing = (await run('tar', ['-tzf', archive], { capture: true })).stdout.split('\n').filter(Boolean);
  const revisions = (await run('pg_restore', ['--data-only', '--table=document_revisions', '--file=-', dump], { capture: true })).stdout;
  const migrations = (await run('pg_restore', ['--data-only', '--table=schema_migrations', '--file=-', dump], { capture: true })).stdout;
  return {
    missing: missingFiles(copyColumn(revisions, 'document_revisions', 'storage_path'), listing, dataDir),
    migrations: copyColumn(migrations, 'schema_migrations', 'name').sort(),
    changedWhileReading: tar.code === 1,
  };
}

export async function runBackup() {
  const { keep } = await configure();
  const release = await acquireLock();
  const started = new Date();
  const name = backupName(started);
  const partial = path.join(backupDir, PARTIAL_PREFIX + name.slice('auto-'.length));
  await writeStatus({ state: 'running', last_attempt_at: started.toISOString() });
  try {
    for (const entry of await readdir(backupDir)) if (entry.startsWith(PARTIAL_PREFIX)) await rm(path.join(backupDir, entry), { recursive: true, force: true });
    const space = await statfs(backupDir);
    const free = Number(space.bavail) * Number(space.bsize);
    if (free < minimumFree) throw new Error(`Only ${Math.floor(free / 1024 / 1024)} MiB free in the backup directory; BACKUP_MIN_FREE_BYTES requires ${Math.floor(minimumFree / 1024 / 1024)} MiB`);
    await mkdir(partial, { mode: 0o700 });
    let result;
    for (let round = 1; round <= 3; round++) {
      result = await attempt(partial);
      if (!result.missing.length) break;
      log(`Round ${round}: ${result.missing.length} stored file(s) were removed while the backup ran; ${round < 3 ? 'retrying' : 'recording a warning'}.`);
    }
    await mkdir(path.join(partial, 'secrets'), { mode: 0o700 });
    const files = ['database.dump', 'files.tar.gz', 'deployment.env'];
    for (const secret of [...SECRETS, ...OPTIONAL_SECRETS]) {
      try { await copyFile(path.join(secretsDir, secret), path.join(partial, 'secrets', secret)); }
      catch (error) { if (error.code === 'ENOENT' && OPTIONAL_SECRETS.includes(secret)) continue; throw error; }
      await chmod(path.join(partial, 'secrets', secret), 0o600);
      files.push(`secrets/${secret}`);
    }
    await writeFile(path.join(partial, 'deployment.env'), deploymentEnv(env, RECORDED_ENV), { mode: 0o600, flag: 'wx' });
    const checksums = {};
    for (const file of files) checksums[file] = await sha256(path.join(partial, file));
    const warnings = result.missing.length ? [`${result.missing.length} stored file(s) referenced by the database are absent from files.tar.gz because they were deleted during the backup`] : [];
    const manifest = {
      format: 1, product: 'Ferae', created_at: started.toISOString(), mode: 'online',
      public_origin: env.PUBLIC_ORIGIN || null, webauthn_rp_id: env.WEBAUTHN_RP_ID || null, ...clientSettings(env),
      application_image: null, schema_migrations: result.migrations, excluded: EXCLUDED, warnings, files: checksums,
    };
    await writeFile(path.join(partial, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(partial, path.join(backupDir, name));
    const removed = expiredBackups((await readdir(backupDir)).filter(isAutomaticBackup), keep);
    for (const old of removed) await rm(path.join(backupDir, old), { recursive: true, force: true });
    await writeStatus({ state: 'ok', last_success_at: new Date().toISOString(), last_success_name: name, last_error: null, warnings, retained: keep });
    log(`Backup complete: ${name}${warnings.length ? ` (${warnings.join('; ')})` : ''}${removed.length ? `; removed ${removed.length} expired backup(s)` : ''}.`);
    return name;
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => undefined);
    if (!stopping) await writeStatus({ state: 'failed', last_error: String(error.message ?? error).slice(0, 2000) }).catch(() => undefined);
    throw error;
  } finally { await release(); }
}

async function lastSuccess() {
  const names = (await readdir(backupDir)).filter(isAutomaticBackup).sort();
  const latest = names.at(-1);
  if (!latest) return null;
  try { return new Date(JSON.parse(await readFile(path.join(backupDir, latest, 'manifest.json'), 'utf8')).created_at); }
  catch { return null; }
}

async function serve() {
  const { schedule, keep } = await configure();
  log(`Automatic backups: daily at ${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')} (${env.TZ || 'UTC'}), keeping ${keep === 0 ? 'all' : `the newest ${keep}`}.`);
  await writeStatus({ state: 'starting', last_error: null });
  let retryAt = 0;
  while (!stopping) {
    const due = isDue(schedule, new Date(), await lastSuccess());
    if (due && Date.now() >= retryAt) {
      try { await runBackup(); retryAt = 0; }
      catch (error) {
        // A failed run is retried hourly rather than waiting a whole day.
        retryAt = Date.now() + 60 * 60 * 1000;
        if (!stopping) log(`Backup failed: ${error.message}`);
      }
      continue;
    }
    const next = due ? new Date(retryAt) : nextRun(schedule, new Date());
    await writeStatus({ next_run_at: next.toISOString() }).catch(() => undefined);
    // Bounded sleeps keep the schedule right across clock changes.
    const wait = Math.max(1000, Math.min(next.getTime() - Date.now(), 6 * 60 * 60 * 1000));
    await new Promise(resolve => { const timer = setTimeout(resolve, wait); stop.wake = () => { clearTimeout(timer); resolve(); }; });
  }
}

function stop() {
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  stop.wake?.();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  const mode = process.argv[2];
  try {
    if (mode === '--health') {
      // Daily schedule: two missed runs mean the service is not doing its job.
      process.exit(isHealthy(await readStatus(), new Date(), 50 * 60 * 60 * 1000) ? 0 : 1);
    } else if (mode === '--once') {
      await runBackup();
    } else if (mode) {
      console.error('Usage: service.mjs [--once | --health]'); process.exit(2);
    } else await serve();
  } catch (error) {
    console.error(`${new Date().toISOString()} ${error.message}`);
    process.exit(1);
  }
}
