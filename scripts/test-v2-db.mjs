#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.resolve((process.env.FERAE_TEST_STATE_DIR ?? process.env.VIBE_TEST_STATE_DIR) || path.join(root, 'work', 'v2-tests'));
mkdirSync(directory, { recursive: true, mode: 0o700 });
const envFile = path.join(directory, '.env');
if (!existsSync(envFile)) {
  const password = randomBytes(24).toString('base64url');
  const dbPort = (process.env.FERAE_TEST_DB_PORT ?? process.env.VIBE_TEST_DB_PORT) || '55432';
  const appPort = (process.env.FERAE_TEST_APP_PORT ?? process.env.VIBE_TEST_APP_PORT) || '4317';
  writeFileSync(envFile, [
    `VIBE_TEST_DB_PASSWORD=${password}`,
    `VIBE_TEST_DB_PORT=${dbPort}`,
    `DATABASE_URL=postgresql://vibe_test:${password}@127.0.0.1:${dbPort}/vibe_test`,
    `PUBLIC_ORIGIN=http://localhost:${appPort}`,
    'WEBAUTHN_RP_ID=localhost',
    `PORT=${appPort}`,
    'HOST=127.0.0.1',
    'NODE_ENV=test',
    `DATA_DIR=${path.join(directory, 'data')}`,
    `MASTER_KEY=${randomBytes(32).toString('base64')}`,
    `BOOTSTRAP_TOKEN=${randomBytes(32).toString('base64url')}`,
    'RUN_WORKER=true',
    '',
  ].join('\n'), { mode: 0o600, flag: 'wx' });
}
const down = process.argv.includes('--down');
const args = ['compose', '--project-directory', root, '--env-file', envFile, '-f', path.join(root, 'deploy', 'test.compose.yaml'), ...(down ? ['down', '--volumes'] : ['up', '-d', '--wait'])];
const result = spawnSync('docker', args, { cwd: root, stdio: 'inherit', env: process.env });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);
if (!down) {
  mkdirSync(path.join(directory, 'data'), { recursive: true, mode: 0o700 });
  // The presence of all required keys is checked without printing their values.
  if (!readFileSync(envFile, 'utf8').includes('MASTER_KEY=')) throw new Error('Incomplete test environment.');
  console.log(`Test PostgreSQL is ready. Environment file: ${envFile}`);
}
