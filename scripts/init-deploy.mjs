#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, chmodSync, chownSync, statSync } from 'node:fs';
import path from 'node:path';
import { root, envPath, secretsDir, backupDir } from './deploy-common.mjs';

const args = process.argv.slice(2);
const value = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const originInput = value('--origin');
if (!originInput || args.includes('--help')) {
  console.log('Usage: node scripts/init-deploy.mjs --origin https://ferae.example.com');
  console.log('Local development: --origin http://localhost:3000');
  process.exit(originInput ? 0 : 1);
}
const url = new URL(originInput);
if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
  throw new Error('Origin must not contain a path, query, fragment or credentials.');
}
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) {
  throw new Error('Use HTTPS, or http://localhost for development. LAN HTTP does not support passkeys.');
}
if (url.port === '0') throw new Error('Origin requires a fixed nonzero port.');
const externalTLS = url.protocol === 'https:' && url.port === '80';
// Public proxy configuration contains no credentials. The Caddy container drops
// DAC_OVERRIDE and must be able to read bind-mounted files even under umask 077.
for (const name of ['Caddyfile', 'Caddyfile.internal', 'Caddyfile.client']) {
  const file = path.join(root, 'deploy', name);
  if (existsSync(file)) chmodSync(file, 0o644);
}
// A copied secret directory can belong to a pre-existing deployment with
// its own database and volumes. Never select new identities automatically.
const hasIdentity = ['db_password', 'master_key'].some(name => existsSync(path.join(secretsDir, name)));
mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
chmodSync(secretsDir, 0o700);
for (const [name, encoding] of [['db_password', 'base64url'], ['master_key', 'base64'], ['bootstrap_token', 'base64url'], ['compiler_token', 'base64url'], ['pdf_service_token', 'base64url']]) {
  const target = path.join(secretsDir, name);
  if (!existsSync(target)) {
    // The parent is private; read-only files are readable by the non-root container UID.
    writeFileSync(target, randomBytes(32).toString(encoding) + '\n', { flag: 'wx', mode: 0o444 });
  }
  // Creation modes are filtered by umask; Docker's non-root UID still needs read access.
  chmodSync(target, 0o444);
}
// The optional backup service runs as UID 1000 without capabilities, so Docker must not
// create its bind-mounted directory as root.
const BACKUP_UID = 1000;
mkdirSync(backupDir, { recursive: true, mode: 0o700 });
let backupDirReady = statSync(backupDir).uid === BACKUP_UID;
if (!backupDirReady && process.getuid?.() === 0) {
  chownSync(backupDir, BACKUP_UID, BACKUP_UID);
  backupDirReady = true;
}
if (backupDirReady) chmodSync(backupDir, 0o700);
if (existsSync(envPath)) {
  console.log('Existing .env and secret files were preserved. Set PUBLIC_ORIGIN and WEBAUTHN_RP_ID there if needed.');
} else {
  if (hasIdentity) console.warn('Found existing secrets. Check the original Compose project, database and volumes before starting.');
  writeFileSync(envPath, [
    ...(hasIdentity ? [] : [
      'COMPOSE_PROJECT_NAME=ferae',
      'FERAE_POSTGRES_DB=ferae',
      'FERAE_EXECUTION_DIR=/run/ferae-execution',
    ]),
    `PUBLIC_ORIGIN=${url.origin}`,
    `WEBAUTHN_RP_ID=${url.hostname}`,
    `PUBLIC_HOSTNAME=${url.hostname}`,
    // APP_PORT is the loopback port of the application container. With the bundled
    // HTTPS proxy the public port belongs to Caddy, so the origin's port goes to HTTPS_PORT.
    ...(url.protocol === 'https:' ? [`APP_PORT=${url.port === '3000' ? '3001' : '3000'}`,
      ...(externalTLS ? ['# External TLS required on port 80. Omit the https profile.'] : [`HTTPS_PORT=${url.port || '443'}`]),
    ] : [`APP_PORT=${url.port || '80'}`]),
    'CADDY_CONFIG=./deploy/Caddyfile',
    '# Enable with PDF_SERVICE_URL=http://pdf:8082 and the pdf Compose profile.',
    'PDF_SERVICE_URL=',
    '',
  ].join('\n'), { flag: 'wx', mode: 0o600 });
}
console.log('Ferae deployment files are ready.');
console.log('Use the private bootstrap_token file when registering the first owner.');
if (externalTLS) console.log('HTTPS on port 80 requires an external reverse proxy. Do not enable the bundled https profile.');
console.log(url.protocol === 'https:' && !externalTLS
  ? 'Start: docker compose --profile https --profile latex up -d --build'
  : 'Start: docker compose --profile latex up -d --build');
console.log('Large PDFs: set PDF_SERVICE_URL=http://pdf:8082 and add --profile pdf to the start command.');
console.log('Automatic backups: add --profile backup to the start command (BACKUP_* settings in .env.example).');
if (!backupDirReady) console.log(`Before enabling them, make the backup directory writable by the service: sudo chown ${BACKUP_UID}:${BACKUP_UID} ${backupDir}`);
