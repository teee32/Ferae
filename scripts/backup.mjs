#!/usr/bin/env node
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { databaseIdentity, compose, composeToFile, workerRunning, root, envPath, secretsDir, deploymentIdentity, requiredSecrets, hostTar, sha256 } from './deploy-common.mjs';

const args = process.argv.slice(2);
const flags = args.filter(arg => arg.startsWith('--'));
if (flags.some(flag => flag !== '--archive') || args.length - flags.length > 1) {
  console.error('Usage: node scripts/backup.mjs [destination-directory] [--archive]');
  console.error('--archive  packs the backup into one <destination>.tar file, for moving to another host.');
  process.exit(1);
}
const archive = flags.includes('--archive');
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const destination = path.resolve(args.find(arg => !arg.startsWith('--')) || path.join(root, 'deploy', 'backups', timestamp));
const archivePath = `${destination}.tar`;
if (archive && existsSync(archivePath)) throw new Error(`Archive already exists: ${archivePath}`);
mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
mkdirSync(destination, { recursive: false, mode: 0o700 });
const stopped = [];
let createdArchive = false;
try {
  const database = databaseIdentity();
  const identity = deploymentIdentity(envPath, process.env);
  const running = !!compose(['ps', '--status', 'running', '-q', 'app'], { capture: true });
  const worker = workerRunning();
  // Stop ingress before jobs. Record each successful stop separately to
  // restart exactly those services, including on failure of a later step.
  for (const service of [...(running ? ['app'] : []), ...(worker ? ['worker'] : [])]) {
    compose(['--profile', 'worker', 'stop', '--timeout', '30', service]);
    stopped.push(service);
  }
  composeToFile(['exec', '-T', 'db', 'pg_dump', '-U', database.user, '-d', database.name, '--format=custom', '--no-owner', '--no-privileges'], path.join(destination, 'database.dump'));
  // Recorded so a restore can refuse a target whose application is older than this schema.
  const migrations = compose(['exec', '-T', 'db', 'psql', '-U', database.user, '-d', database.name, '-At', '-c', 'SELECT name FROM schema_migrations ORDER BY name'], { capture: true }).split('\n').filter(Boolean);
  composeToFile(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'tar', 'app', '-C', '/app/data', '--exclude=./pdf-pages', '-czf', '-', '.'], path.join(destination, 'files.tar.gz'));
  writeFileSync(path.join(destination, 'deployment.env'), readFileSync(envPath), { mode: 0o600, flag: 'wx' });
  const files = ['database.dump', 'files.tar.gz', 'deployment.env'];
  mkdirSync(path.join(destination, 'secrets'), { mode: 0o700 });
  // Export only managed files. Earlier installations may predate the PDF service.
  for (const name of [...requiredSecrets, 'pdf_service_token']) {
    const from = path.join(secretsDir, name), to = path.join(destination, 'secrets', name);
    if (name === 'pdf_service_token' && !existsSync(from)) continue;
    copyFileSync(from, to);
    chmodSync(to, 0o600);
    files.push('secrets/' + name);
  }
  const checksums = {};
  for (const file of files) checksums[file] = await sha256(path.join(destination, file));
  const manifest = {
    format: 1,
    created_at: new Date().toISOString(),
    mode: 'offline',
    product: 'Ferae',
    ...identity,
    application_image: compose(['images', '-q', 'app'], { capture: true }),
    schema_migrations: migrations,
    files: checksums,
  };
  writeFileSync(path.join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  if (archive) {
    // Everything inside is already compressed; the archive only makes it one file to copy.
    writeFileSync(archivePath, '', { mode: 0o600, flag: 'wx' });
    createdArchive = true;
    hostTar(['-cf', archivePath, '-C', path.dirname(destination), '--', path.basename(destination)]);
    chmodSync(archivePath, 0o600);
    rmSync(destination, { recursive: true, force: true });
  }
  console.log(`Backup complete: ${archive ? archivePath : destination}`);
  console.log(`The backup contains encryption keys. Protect the entire ${archive ? 'file' : 'directory'} before copying it off host.`);
} catch (error) {
  // A failed run leaves nothing that could be mistaken for a usable backup.
  rmSync(destination, { recursive: true, force: true });
  if (createdArchive) rmSync(archivePath, { force: true });
  throw error;
} finally {
  if (stopped.length) compose(['--profile', 'worker', 'start', ...stopped]);
}
