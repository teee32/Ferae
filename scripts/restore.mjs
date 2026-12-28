#!/usr/bin/env node
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import path from 'node:path';
import { copyColumn } from '../deploy/backup/lib.mjs';
import {
  databaseIdentity, compose, composeFromFile, composeFiles, workerRunning, deploymentIdentity, envDifferences, envPath,
  openBackup, requiredSecrets, secretsDir, sha256,
} from './deploy-common.mjs';

const args = process.argv.slice(2);
const flags = new Set(args.filter(arg => arg.startsWith('--')));
const inputs = args.filter(arg => !arg.startsWith('--'));
const checkOnly = flags.has('--check');
const known = ['--confirm-restore', '--allow-origin-change', '--check'];
if (inputs.length !== 1 || [...flags].some(flag => !known.includes(flag)) || (!checkOnly && !flags.has('--confirm-restore'))) {
  console.error('Usage: node scripts/restore.mjs <backup-directory | backup.tar> --confirm-restore [--allow-origin-change]');
  console.error('       node scripts/restore.mjs <backup-directory | backup.tar> --check');
  console.error('--confirm-restore replaces the selected Compose deployment database and files. Initialize the target first.');
  console.error('--check verifies the backup against this deployment and changes nothing.');
  process.exit(1);
}

const database = (...command) => compose(['exec', '-T', 'db', ...command]);
const run = ['run', '--rm', '--no-deps', '-T', '--entrypoint'];
const appNode = code => compose([...run, 'node', 'app', '-e', code]);
const secretNames = manifest => [...requiredSecrets,
  ...(Object.hasOwn(manifest.files, 'secrets/pdf_service_token') ? ['pdf_service_token'] : [])];

async function verify(source) {
  const file = name => {
    const target = path.join(source, name);
    if (!lstatSync(target).isFile()) throw new Error('Expected a regular backup file: ' + name);
    return target;
  };
  const manifest = JSON.parse(readFileSync(file('manifest.json'), 'utf8'));
  if (manifest.format !== 1 || !manifest.files || typeof manifest.files !== 'object') throw new Error('Unsupported backup format.');
  if (!lstatSync(path.join(source, 'secrets')).isDirectory()) throw new Error('Expected a private secrets directory.');
  const required = ['database.dump', 'files.tar.gz', 'deployment.env', ...secretNames(manifest).map(name => 'secrets/' + name)];
  for (const name of required) {
    if (manifest.files[name] !== await sha256(file(name))) throw new Error('Backup checksum mismatch: ' + name);
  }
  if (Buffer.from(readFileSync(file('secrets/master_key'), 'utf8').trim(), 'base64').length !== 32)
    throw new Error('Backup master key is not a 32-byte key.');

  const savedEnv = file('deployment.env');
  // Old manual manifests copied the raw right-hand side of PUBLIC_ORIGIN,
  // sometimes including dotenv quotes or an inline comment.
  const savedOrigin = typeof manifest.public_origin === 'string'
    ? parseEnv('PUBLIC_ORIGIN=' + manifest.public_origin).PUBLIC_ORIGIN : undefined;
  const prior = deploymentIdentity(savedEnv, {
    PUBLIC_ORIGIN: savedOrigin, WEBAUTHN_RP_ID: manifest.webauthn_rp_id,
  });
  const target = deploymentIdentity(envPath, process.env);
  const database = databaseIdentity();
  const originChanged = prior.public_origin !== target.public_origin;
  const identityChanged = originChanged || prior.webauthn_rp_id !== target.webauthn_rp_id;
  console.log(`Backup:  ${source}`);
  console.log(`         created ${manifest.created_at ?? 'at an unknown time'}${manifest.mode ? ' (' + manifest.mode + ')' : ''}, origin ${prior.public_origin ?? 'unknown'}`);
  for (const warning of Array.isArray(manifest.warnings) ? manifest.warnings : []) console.log(`         warning: ${warning}`);
  console.log(`Target:  ${composeFiles.join(' + ')}`);
  console.log(`         settings ${envPath}, secrets ${secretsDir}, origin ${target.public_origin ?? 'unknown'}`);
  const differing = envDifferences(readFileSync(savedEnv, 'utf8'), readFileSync(envPath, 'utf8'));
  if (differing.length) console.log(`Settings that differ from the backup's deployment.env (the target .env is kept): ${differing.join(', ')}`);
  const clients = Array.isArray(manifest.client_origins) ? manifest.client_origins : prior.client_origins;
  const defaultClient = manifest.default_client_origin ?? prior.default_client_origin;
  if (JSON.stringify([...clients].sort()) !== JSON.stringify([...target.client_origins].sort()) ||
      defaultClient !== target.default_client_origin) {
    console.log('Client settings differ. Review FERAE_CLIENT_ORIGINS and FERAE_DEFAULT_CLIENT_ORIGIN. The target keeps its own trust settings.');
  }
  if (identityChanged && !flags.has('--allow-origin-change')) {
    const name = originChanged ? 'PUBLIC_ORIGIN' : 'WEBAUTHN_RP_ID';
    const message = name + ' differs from the backup. Keep the original identity or explicitly use --allow-origin-change.';
    if (!checkOnly) throw new Error(message);
    console.log(`Note: ${message}`);
  }

  // Even a format-1 backup without a manifest ledger must fit the target
  // image. Read the ledger from the dump itself, preserving full filenames.
  const dump = file('database.dump');
  // Read-only tools can use the existing containers. Always inspect the
  // target application image itself for the list of supported migrations.
  const reader = (service, tool) => compose(['ps', '--status', 'running', '-q', service], { capture: true })
    ? ['exec', '-T', service, tool] : [...run, tool, service];
  const pgRestore = reader('db', 'pg_restore');
  const sql = composeFromFile([...pgRestore, '--data-only', '--table=schema_migrations', '--file=-'], dump, { capture: true });
  const actual = copyColumn(sql, 'schema_migrations', 'name').sort();
  const recorded = manifest.schema_migrations;
  if (recorded != null && (!Array.isArray(recorded) || JSON.stringify([...recorded].sort()) !== JSON.stringify(actual)))
    throw new Error('Migration ledger in database.dump differs from manifest.json.');
  const available = JSON.parse(compose([...run, 'node', 'app', '-e',
    "process.stdout.write(JSON.stringify(require('node:fs').readdirSync('/app/dist-server/migrations').filter(name=>name.endsWith('.sql'))))"], { capture: true }));
  const unknown = actual.filter(name => !available.includes(name));
  if (unknown.length) throw new Error(`The backup was made by a newer application (schema ${unknown.join(', ')}). Update the target image before restoring.`);
  // pg_restore --list reads just the table of contents. Stream the data too.
  composeFromFile([...pgRestore, '--file=/dev/null'], dump, { quiet: true });
  composeFromFile([...reader('app', 'tar'), '-tzf', '-'], file('files.tar.gz'), { quiet: true });
  return { manifest, identityChanged, database };
}

function stageSecrets(source, manifest, suffix, staged) {
  // The initialized cluster keeps its own password. Pre-PDF backups have no
  // PDF token, so retain the target's token or initialize it if necessary.
  for (const name of [...requiredSecrets, 'pdf_service_token']) {
    if (name === 'db_password') continue;
    const destination = path.join(secretsDir, name);
    const saved = secretNames(manifest).includes(name);
    if (!saved && existsSync(destination)) continue;
    const bytes = saved ? readFileSync(path.join(source, 'secrets', name)) : randomBytes(32).toString('base64url') + '\n';
    const temp = destination + '.' + suffix;
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
    staged.push([temp, destination]);
    chmodSync(temp, 0o444);
  }
}

function restore(source, { manifest, identityChanged, database: target }) {
  // Never remove a pre-existing database named vibe_restore. Only this
  // invocation owns the generated database and file staging directory.
  const suffix = randomBytes(12).toString('hex');
  const staging = 'ferae_restore_' + suffix, previous = 'ferae_previous_' + suffix;
  const directory = '/app/data/.' + staging;
  compose(['up', '-d', '--no-recreate', '--wait', 'db']);
  database('createdb', '-U', target.user, '-O', target.user, staging);
  const stagedSecrets = [];
  let replacing = false, promoted = false, stagedFiles = false;
  let services = [];
  try {
    composeFromFile(['exec', '-T', 'db', 'pg_restore', '-U', target.user, '-d', staging, '--no-owner', '--no-privileges', '--exit-on-error'],
      path.join(source, 'database.dump'));
    // A historical ledger may need forward migrations. Run only the target
    // release's database module, with no HTTP listener, worker or executor.
    compose(['run', '--rm', '--no-deps', '-T', '-e', 'DATABASE_URL=', '-e', 'DATABASE_URL_FILE=',
      '-e', 'DATABASE_NAME_FILE=', '-e', 'DATABASE_NAME=' + staging, '--entrypoint', 'node', 'app', '--input-type=module', '-e',
      `import { db, migrate, closeDb } from './dist-server/db.js';
       try {
         if ((await db.query('SELECT current_database() AS name')).rows[0].name !== '${staging}') throw new Error('Wrong staging database');
         await migrate();
       } finally { await closeDb(); }`]);
    stageSecrets(source, manifest, suffix, stagedSecrets);
    services = [['latex', 'compiler'], ['pdf', 'pdf'], ['backup', 'backup']].filter(([profile, service]) =>
      compose(['--profile', profile, 'ps', '--status', 'running', '-q', service], { capture: true }));
    // The worker also has the restored master key and file volume. Recreate
    // it after the sandbox services, with the replacement secret mounts.
    if (workerRunning()) services.push(['worker', 'worker']);
    replacing = true;
    compose(['stop', '--timeout', '30', 'app']);
    for (const [profile, service] of services.toReversed()) compose(['--profile', profile, 'stop', '--timeout', '30', service]);
    compose(['rm', '--force', 'app']);
    for (const [profile, service] of services) compose(['--profile', profile, 'rm', '--force', service]);

    // Require sufficient space for full extraction before replacing any
    // original data. A failed extraction leaves the original files intact.
    appNode(`require('node:fs').mkdirSync('${directory}',{mode:0o700})`);
    stagedFiles = true;
    composeFromFile([...run, 'tar', 'app', '-C', directory, '-xzf', '-', '--no-same-owner'], path.join(source, 'files.tar.gz'));
    database('psql', '-X', '-U', target.user, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qc',
      `BEGIN; ALTER DATABASE "${target.name}" RENAME TO ${previous}; ALTER DATABASE ${staging} RENAME TO "${target.name}"; COMMIT;`);
    promoted = true;
    appNode(`const fs=require('node:fs'), root='/app/data/', stage='${directory}/';
      for (const name of fs.readdirSync(root)) if (root+name+'/' !== stage) fs.rmSync(root+name,{recursive:true,force:true});
      for (const name of fs.readdirSync(stage)) fs.renameSync(stage+name,root+name);
      fs.rmdirSync(stage);`);
    for (const [temp, destination] of stagedSecrets) renameSync(temp, destination);
    // Recreate all secret bind mounts and clear old in-memory grants.
    compose(['up', '-d', '--force-recreate', '--wait', 'app']);
    for (const [profile, service] of services) compose(['--profile', profile, 'up', '-d', '--force-recreate', '--wait', service]);
  } catch (error) {
    if (!promoted) {
      database('dropdb', '-U', target.user, '--if-exists', staging);
      if (stagedFiles) appNode(`require('node:fs').rmSync('${directory}',{recursive:true,force:true})`);
    }
    if (!replacing) throw new Error(`The backup could not be loaded or migrated. The original deployment was not changed. ${error.message}`);
    if (promoted) {
      // A health check may fail with a partially running application. Keep it
      // from accepting writes until an operator has checked the deployment.
      for (const [profile, service] of [[null, 'app'], ...services]) {
        try { compose([...(profile ? ['--profile', profile] : []), 'stop', '--timeout', '30', service]); }
        catch { console.error(`Could not stop ${service}. Verify that writes are disabled.`); }
      }
      console.error(`Restore incomplete. The previous database remains as ${previous}. Keep writes paused and retry with the verified backup.`);
    } else console.error('Restore stopped before replacement. Original data retained. Recheck the target before restarting services.');
    throw error;
  } finally {
    for (const [temp] of stagedSecrets) rmSync(temp, { force: true });
  }
  try { database('dropdb', '-U', target.user, previous); }
  catch { throw new Error(`The restored application is running. Could not remove the previous database ${previous}. Verify the deployment and complete cleanup separately.`); }
  console.log('Restore complete. Verify login, source files, private annotations and authorized credentials.');
  if (identityChanged) console.log('The identity changed: existing passkeys are bound to the old RP ID. Recover the owner with a new passkey if needed (see docs/deployment.md).');
}

const backup = openBackup(inputs[0]);
try {
  const checked = await verify(backup.directory);
  if (checkOnly) console.log('Backup verified: checksums, schema compatibility, database dump and file archive are readable. Nothing was changed.');
  else restore(backup.directory, checked);
} finally { backup.cleanup(); }
