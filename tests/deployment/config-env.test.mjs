import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = new URL('../..', import.meta.url);
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_ENV|PUBLIC_ORIGIN|MASTER_KEY|DATABASE_|WEBAUTHN_|VIBE_|DATA_DIR|HOST$|PORT$|BOOTSTRAP_)/u.test(name)));

function load(env) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "const { config } = await import('./server/config.ts'); console.log(JSON.stringify({ production: config.isProduction, origin: config.publicOrigin }));"],
  { cwd: root, env: { ...inherited, ...env }, encoding: 'utf8' });
  return { status: result.status, stderr: result.stderr, value: result.status === 0 ? JSON.parse(result.stdout.trim().split('\n').at(-1)) : undefined };
}

test('development defaults require an explicit NODE_ENV; anything else is held to production rules', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-config-'));
  const key = Buffer.alloc(32, 7).toString('base64');
  try {
    const bare = load({ DATA_DIR: directory });
    assert.notEqual(bare.status, 0);
    assert.match(bare.stderr, /PUBLIC_ORIGIN must be an exact origin.*NODE_ENV=development/u);

    for (const mode of [undefined, 'staging', 'prod', 'Production']) {
      const environment = { DATA_DIR: directory, PUBLIC_ORIGIN: 'https://reading.example', ...(mode ? { NODE_ENV: mode } : {}) };
      const missingKey = load(environment);
      assert.notEqual(missingKey.status, 0, `NODE_ENV=${mode} must not generate a master key`);
      assert.match(missingKey.stderr, /MASTER_KEY must contain/u);
      assert.equal(existsSync(join(directory, '.development-master-key')), false);
      const missingPassword = load({ ...environment, MASTER_KEY: key });
      assert.notEqual(missingPassword.status, 0, `NODE_ENV=${mode} must not assume the default database password`);
      assert.match(missingPassword.stderr, /DATABASE_PASSWORD or DATABASE_URL is required/u);
      assert.deepEqual(load({ ...environment, MASTER_KEY: key, DATABASE_PASSWORD: 'configured' }).value, { production: true, origin: 'https://reading.example' });
    }

    for (const mode of ['development', 'test']) {
      assert.deepEqual(load({ NODE_ENV: mode, DATA_DIR: directory }).value, { production: false, origin: 'http://localhost:5173' });
    }
    assert.equal(existsSync(join(directory, '.development-master-key')), true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the request rate limit is configurable and rejects values that would disable it', () => {
  const limit = (value) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "const { config } = await import('./server/config.ts'); console.log(config.requestsPerMinute);"],
    { cwd: root, env: { ...inherited, NODE_ENV: 'test', ...(value === undefined ? {} : { RATE_LIMIT_PER_MINUTE: value }) }, encoding: 'utf8' });
    return result.status === 0 ? Number(result.stdout.trim().split('\n').at(-1)) : result.stderr;
  };
  assert.equal(limit(undefined), 600);
  assert.equal(limit('1200'), 1200);
  for (const invalid of ['0', '-5', '1.5', 'unlimited']) assert.match(String(limit(invalid)), /RATE_LIMIT_PER_MINUTE must be a positive integer/u);
});
