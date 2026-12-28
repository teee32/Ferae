import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, lstatSync, createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { clientSettings } from '../deploy/backup/lib.mjs';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The operator's shell selects the deployment. Source archives never select
// a Compose file, secret mount or project. Keep older scripts and images usable.
function deploymentOption(name, env = process.env) {
  const current = env['FERAE_' + name], legacy = env['VIBE_' + name];
  if (current && legacy && current !== legacy) console.warn(`FERAE_${name} overrides VIBE_${name}.`);
  return current || legacy;
}

export const envPath = path.resolve(deploymentOption('ENV_FILE') || path.join(root, '.env'));
export const composePath = path.resolve(deploymentOption('COMPOSE_FILE') || path.join(root, 'compose.yaml'));
const overlay = deploymentOption('COMPOSE_OVERRIDE_FILE');
export const composeFiles = overlay ? [composePath, path.resolve(overlay)] : [composePath];
const settings = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
// Compose applies the operator's override per variable before evaluating
// the FERAE_SECRETS_DIR -> VIBE_SECRETS_DIR -> default fallback chain.
const mounts = { ...settings, ...process.env };
const secretPath = deploymentOption('SECRETS_DIR', mounts);
const secretFromShell = mounts.FERAE_SECRETS_DIR ? process.env.FERAE_SECRETS_DIR : process.env.VIBE_SECRETS_DIR;
export const secretsDir = secretFromShell ? path.resolve(secretFromShell)
  : path.resolve(root, secretPath || 'deploy/secrets');
const automatic = deploymentOption('BACKUP_DIR');
export const backupDir = automatic ? path.resolve(automatic)
  : path.resolve(root, mounts.BACKUP_DIR || 'deploy/backups/auto');
export const requiredSecrets = ['master_key', 'bootstrap_token', 'compiler_token', 'db_password'];

export function compose(args, options = {}) {
  const base = ['compose', '--project-directory', root, '--env-file', envPath, ...composeFiles.flatMap(file => ['-f', file])];
  const result = spawnSync('docker', [...base, ...args], {
    cwd: root,
    // Normalize the actual mount paths for both historical and current YAML.
    env: { ...process.env, FERAE_SECRETS_DIR: secretsDir, VIBE_SECRETS_DIR: secretsDir, BACKUP_DIR: backupDir },
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'inherit'] : ['inherit', 'inherit', 'inherit'],
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Docker Compose ${args[0]} failed (exit ${result.status}).`);
  return typeof result.stdout === 'string' ? result.stdout.trim() : '';
}

// Use the rendered target, including overrides. Never let a backup or an
// unquoted environment string select a database in an ALTER statement.
export function databaseIdentity() {
  const { services } = JSON.parse(compose(['config', '--format', 'json'], { capture: true }));
  const { POSTGRES_DB: name, POSTGRES_USER: user } = services.db.environment;
  if (![name, user].every(value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,62}$/u.test(value))
    || ['postgres', 'template0', 'template1'].includes(name)
    || services.app.environment.DATABASE_NAME !== name || services.app.environment.DATABASE_USER !== user)
    throw new Error('Check the target Compose database name and owner before backup or restore.');
  return { name, user };
}

// Query the project, not an explicit service name. A deployment from an
// earlier checkout may have neither the profile nor the worker service.
export function workerRunning() {
  return compose(['--profile', 'worker', 'ps', '--status', 'running', '--services'], { capture: true })
    .split(/\s+/u).includes('worker');
}

export function composeToFile(args, destination) {
  const fd = openSync(destination, 'wx', 0o600);
  try { compose(args, { stdio: ['ignore', fd, 'inherit'] }); }
  finally { closeSync(fd); }
}

export function composeFromFile(args, source, { quiet = false, capture = false } = {}) {
  const fd = openSync(source, 'r');
  try { return compose(args, { stdio: [fd, capture ? 'pipe' : quiet ? 'ignore' : 'inherit', 'inherit'] }); }
  finally { closeSync(fd); }
}

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest('hex');
}

export function deploymentIdentity(file, overrides = {}) {
  const values = parseEnv(readFileSync(file, 'utf8'));
  const origin = overrides.PUBLIC_ORIGIN || values.PUBLIC_ORIGIN;
  if (!origin) return { public_origin: null, webauthn_rp_id: null, ...clientSettings(values) };
  let parsed;
  try { parsed = new URL(origin); } catch { throw new Error('Invalid PUBLIC_ORIGIN in deployment settings.'); }
  if (parsed.username || parsed.password || !['https:', 'http:'].includes(parsed.protocol)) {
    throw new Error('Invalid PUBLIC_ORIGIN in deployment settings.');
  }
  return {
    public_origin: parsed.origin,
    webauthn_rp_id: overrides.WEBAUTHN_RP_ID || values.WEBAUTHN_RP_ID || parsed.hostname,
    ...clientSettings({ ...values, ...overrides, PUBLIC_ORIGIN: parsed.origin }),
  };
}

/** Setting names whose values differ between two .env texts; values are never returned. */
export function envDifferences(backupText, targetText) {
  const backup = parseEnv(backupText), target = parseEnv(targetText);
  return [...new Set([...Object.keys(backup), ...Object.keys(target)])].filter(name => backup[name] !== target[name]).sort();
}

export function hostTar(args, options = {}) {
  const result = spawnSync('tar', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.error) throw new Error(`tar is required on this host: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`tar failed (exit ${result.status}): ${result.stderr.trim()}`);
  return result.stdout;
}

/**
 * A backup is a directory, or the single-file archive written by `backup.mjs --archive`.
 * An archive is unpacked beside itself into a private temporary directory.
 */
export function openBackup(input) {
  const source = path.resolve(input);
  if (!existsSync(source)) throw new Error(`Backup not found: ${source}`);
  const type = lstatSync(source);
  if (type.isDirectory()) return { directory: source, cleanup: () => {} };
  if (!type.isFile()) throw new Error('Expected a backup directory or a regular tar file.');
  const entries = hostTar(['-tf', source]).split('\n').filter(Boolean);
  // Official format 1 exports contain only directories and ordinary files.
  const verbose = hostTar(['-tvf', source]).split('\n').filter(Boolean);
  if (verbose.some(line => !['d', '-'].includes(line[0]))) throw new Error('Backup contains a link or special file.');
  const top = new Set(entries.map(entry => entry.split('/')[0]));
  if (top.size !== 1 || entries.some(entry => entry.startsWith('/') || entry.split('/').includes('..'))) {
    throw new Error('A Ferae backup archive must contain one backup directory.');
  }
  const temporary = mkdtempSync(path.join(path.dirname(source), '.ferae-restore-'));
  try {
    hostTar(['-xf', source, '-C', temporary, '--no-same-owner']);
    const directory = path.join(temporary, readdirSync(temporary)[0]);
    return { directory, cleanup: () => rmSync(temporary, { recursive: true, force: true }) };
  } catch (error) { rmSync(temporary, { recursive: true, force: true }); throw error; }
}
