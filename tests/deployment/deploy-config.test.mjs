import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../..', import.meta.url));

/** compose.yaml declares service networks as inline lists; that is all this reads. */
async function composeNetworks() {
  const text = await readFile(path.join(root, 'compose.yaml'), 'utf8');
  const services = text.slice(text.indexOf('\nservices:\n'), text.indexOf('\nsecrets:\n'));
  const result = {};
  for (const block of services.split(/\n(?= {2}[a-z_-]+:\n)/u).slice(1)) {
    const name = block.match(/^ {2}([a-z_-]+):/u)[1];
    const networks = block.match(/^ {4}networks: \[([^\]]*)\]/mu);
    assert.ok(networks, `${name} must declare its networks explicitly`);
    result[name] = networks[1].split(',').map(item => item.trim());
  }
  const internal = [...text.slice(text.lastIndexOf('\nnetworks:\n')).matchAll(/^ {2}([a-z_]+):\n {4}internal: true/gmu)].map(match => match[1]);
  return { services: result, internal, text };
}

test('sandboxes share no network with the database and cannot reach the internet', async () => {
  const { services, internal, text } = await composeNetworks();
  assert.deepEqual(services.db, ['backend']);
  for (const sandbox of ['compiler', 'pdf']) {
    assert.equal(services[sandbox].length, 1, `${sandbox} stays on one private network`);
    const [network] = services[sandbox];
    assert.ok(internal.includes(network), `${network} must be internal`);
    assert.ok(!services.db.includes(network), `${sandbox} must not share a network with the database`);
    assert.deepEqual(services.worker, services.app, 'the worker uses the same isolated sidecars as the app');
    assert.ok(services.app.includes(network), `the application must reach ${sandbox}`);
    assert.deepEqual(Object.entries(services).filter(([, networks]) => networks.includes(network)).map(([name]) => name).sort(), ['app', 'worker', sandbox].sort());
  }
  assert.ok(!/docker\.sock/u.test(text), 'no service receives the Docker socket');
});

test('init-deploy maps the origin port to the right listener', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ferae-init-'));
  try {
    const cases = [
      ['https://reading.example.org', { APP_PORT: '3000', HTTPS_PORT: '443', WEBAUTHN_RP_ID: 'reading.example.org' }],
      ['https://reading.example.org:8443', { APP_PORT: '3000', HTTPS_PORT: '8443', PUBLIC_ORIGIN: 'https://reading.example.org:8443' }],
      ['https://reading.example.org:3000', { APP_PORT: '3001', HTTPS_PORT: '3000', PUBLIC_ORIGIN: 'https://reading.example.org:3000' }],
      ['https://reading.example.org:80', { APP_PORT: '3000', HTTPS_PORT: undefined, PUBLIC_ORIGIN: 'https://reading.example.org:80' }],
      ['http://localhost:3000', { APP_PORT: '3000', HTTPS_PORT: undefined }],
      ['http://localhost:8080', { APP_PORT: '8080', HTTPS_PORT: undefined }],
      ['http://localhost', { APP_PORT: '80', HTTPS_PORT: undefined }],
    ];
    for (const [index, [origin, expected]] of cases.entries()) {
      const envFile = path.join(dir, `${index}.env`);
      const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'init-deploy.mjs'), '--origin', origin],
        { cwd: dir, env: { VIBE_ENV_FILE: envFile, VIBE_SECRETS_DIR: path.join(dir, 'secrets'), VIBE_BACKUP_DIR: path.join(dir, 'backups') }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      if (origin === 'https://reading.example.org:80') {
        assert.match(result.stdout, /external reverse proxy/);
        assert(!result.stdout.includes('--profile https'));
      }
      const values = Object.fromEntries((await readFile(envFile, 'utf8')).split('\n').filter(line => /^[A-Z_]+=/u.test(line)).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
      for (const [name, value] of Object.entries(expected)) assert.equal(values[name], value, `${origin}: ${name}`);
    }
    // The backup service runs as UID 1000 and cannot write a directory Docker created as root.
    const backups = await stat(path.join(dir, 'backups'));
    assert.ok(backups.isDirectory());
    if (backups.uid === 1000) assert.equal(backups.mode & 0o777, 0o700);
    const lan = spawnSync(process.execPath, [path.join(root, 'scripts', 'init-deploy.mjs'), '--origin', 'http://192.168.1.5:3000'],
      { cwd: dir, env: { VIBE_ENV_FILE: path.join(dir, 'lan.env'), VIBE_SECRETS_DIR: path.join(dir, 'secrets'), VIBE_BACKUP_DIR: path.join(dir, 'backups') }, encoding: 'utf8' });
    assert.notEqual(lan.status, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('init-deploy honors the active env mount paths without changing old keys', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ferae-init-'));
  try {
    const envFile = path.join(dir, 'custom.env'), keys = path.join(dir, 'private'), automatic = path.join(dir, 'automatic');
    const fixture = key => `PUBLIC_ORIGIN=https://ferae.example\n${key}=${keys}\nBACKUP_DIR=${automatic}\n`;
    const initialize = (extra = {}) => {
      const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'init-deploy.mjs'), '--origin', 'https://ferae.example'],
        { cwd: dir, env: { FERAE_ENV_FILE: envFile, ...extra }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    await writeFile(envFile, fixture('VIBE_SECRETS_DIR'));
    initialize();
    const prior = await readFile(path.join(keys, 'master_key'));
    assert.ok((await stat(automatic)).isDirectory());
    await writeFile(envFile, fixture('FERAE_SECRETS_DIR'));
    initialize();
    assert.deepEqual(await readFile(path.join(keys, 'master_key')), prior);
    assert.equal(await readFile(envFile, 'utf8'), fixture('FERAE_SECRETS_DIR'));
    const unexpected = path.join(dir, 'unexpected');
    initialize({ VIBE_SECRETS_DIR: unexpected });
    await assert.rejects(stat(unexpected), { code: 'ENOENT' });
    assert.deepEqual(await readFile(path.join(keys, 'master_key')), prior);
    await writeFile(envFile, fixture('VIBE_SECRETS_DIR') + `FERAE_SECRETS_DIR=${unexpected}\n`);
    initialize({ FERAE_SECRETS_DIR: '' });
    await assert.rejects(stat(unexpected), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the restore exercise rejects an existing project or volume before starting or deleting anything', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ferae-exercise-'));
  try {
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    await mkdir(path.join(dir, 'scripts'));
    await mkdir(path.join(dir, 'deploy', 'backup'), { recursive: true });
    for (const file of ['scripts/test-backup-restore.mjs', 'scripts/deploy-common.mjs', 'scripts/init-deploy.mjs', 'deploy/backup/lib.mjs']) {
      await copyFile(path.join(root, file), path.join(dir, file));
    }
    const log = path.join(dir, 'calls.jsonl');
    const selected = path.join(dir, 'existing');
    const docker = path.join(dir, 'docker');
    await writeFile(docker, `#!/usr/bin/env node
const fs = require('node:fs');
const { COMPOSE_PROJECT_NAME: name, FERAE_ENV_FILE: file, FERAE_COMPOSE_OVERRIDE_FILE: extra, VIBE_SECRETS_DIR: secrets } = process.env;
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, name, file, extra, secrets }) + '\\n');
if (args.includes('context')) console.log('unix:///var/run/docker.sock');
else if (args.includes('config')) console.log(JSON.stringify(JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'case'))}, 'utf8')) ?
  { name: 'vibe-reading' } : { name, volumes: { app_data: { name: 'vibe-reading_app_data' } } }));
else process.exit(3);
`, { mode: 0o755 });
    await chmod(docker, 0o755);
    for (const existingProject of [true, false]) {
      await writeFile(path.join(dir, 'case'), JSON.stringify(existingProject));
      const run = spawnSync(process.execPath, ['scripts/test-backup-restore.mjs', '--core-only'], {
        cwd: dir, encoding: 'utf8', env: {
          PATH: dir + path.delimiter + process.env.PATH, FERAE_ENV_FILE: selected, VIBE_ENV_FILE: selected,
          FERAE_SECRETS_DIR: selected, VIBE_SECRETS_DIR: selected, BACKUP_DIR: selected,
          FERAE_COMPOSE_OVERRIDE_FILE: selected, VIBE_COMPOSE_OVERRIDE_FILE: selected,
          COMPOSE_FILE: selected, COMPOSE_PROJECT_NAME: 'vibe-reading', COMPOSE_PROFILES: 'backup,https',
        },
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /AssertionError/u);
    }
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.filter(({ args }) => args.includes('config')).length, 2);
    assert.equal(new Set(calls.map(call => call.name)).size, 2);
    for (const { args, name, file, extra, secrets } of calls) {
      assert.match(name, /^ferae-backup-test-[0-9a-f-]{36}$/u);
      assert.ok(args.includes('config') || args.includes('context'));
      assert.ok(!args.includes(selected));
      assert.equal(extra, undefined);
      assert.equal(path.dirname(file), path.dirname(secrets));
      assert.ok(file.startsWith(path.join(dir, 'work', 'database-tests')));
    }
    await assert.rejects(stat(selected), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
