#!/usr/bin/env node
// Run from the repository root, after installing dependencies. The child
// executes the normal entrypoint. The parent owns both disposable endpoints.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { previousReader } from './fixtures/previous-client.mjs';
import { disposable } from './fixtures/memory-bench-cluster.mjs';
import { createModelFixture } from '../tests/support/model-fixture.mjs';
import { until, enroll, prepareCrash, checkRecovery } from './fixtures/memory-acceptance-lab.mjs';
import { isolation, conversations, experience } from './fixtures/memory-acceptance-scenarios.mjs';

const host = '127.0.0.1';
async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}
async function start(lab, release) {
  const args = release ? ['dist-server/index.js'] : ['--import', 'tsx', 'server/index.ts'];
  const child = spawn(process.execPath, args, { stdio: 'ignore' });
  const exit = once(child, 'exit');
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
  process.once('exit', kill);
  const stop = async crash => {
    if (crash) kill();
    else if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const force = setTimeout(kill, 15_000);
    try {
      const [code, signal] = await exit;
      assert.deepEqual([code, signal], crash ? [null, 'SIGKILL'] : [0, null]);
    } finally { clearTimeout(force); process.off('exit', kill); }
  };
  lab.cleanup.defer(async () => { if (child.exitCode === null && child.signalCode === null) await stop(false); });
  await until(async () => {
    assert.equal(child.exitCode, null, 'Server stopped before readiness');
    assert.equal(child.signalCode, null);
    try {
      const response = await fetch('http://' + host + ':' + lab.port + '/health', { signal: AbortSignal.timeout(1000) });
      return response.ok && (await response.json()).status === 'ok';
    } catch { return false; }
  });
  return stop;
}

async function verify({ disk, lockErrors }, prior) {
  await using cleanup = new AsyncDisposableStack();
  const release = process.argv[2] === '--release';
  const calls = [];
  const key = randomBytes(24).toString('hex');
  const fixture = createModelFixture({ key, onInput: body => calls.push(body) });
  const origin = 'http://' + host + ':' + await listen(fixture);
  cleanup.defer(() => new Promise(resolve => fixture.close(resolve)));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  Object.assign(process.env, {
    HOST: host, PORT: String(port), BOOTSTRAP_TOKEN: randomBytes(32).toString('hex'),
    MASTER_KEY: randomBytes(32).toString('base64'), PUBLIC_ORIGIN: 'http://localhost:' + port,
    WEBAUTHN_RP_ID: 'localhost', MODEL_ALLOWED_ORIGINS: origin, DATABASE_POOL_SIZE: '8',
    RUN_WORKER: 'true', FERAE_AGENT_CONCURRENCY: '1', FERAE_PROCESSING_SLOTS: '1', FERAE_BATCH_SLOTS: '1',
  });
  const { default: driver } = await import('pg');
  const db = new driver.Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 10_000 });
  await db.connect();
  cleanup.defer(() => db.end());
  const lab = { calls, port, db, origin, cleanup, prior };
  const stop = await start(lab, release);
  const { rows: [versions] } = await db.query(`SELECT current_setting('server_version') AS postgres,
    (SELECT extversion FROM pg_extension WHERE extname='vector') AS vector,
    (SELECT max(name) FROM schema_migrations) AS migration`);
  console.log('Fresh installation', release ? 'built' : 'source', process.version, versions);
  await enroll(lab, key);
  await prepareCrash(lab, stop);
  const restart = performance.now();
  await start(lab, release);
  console.log('Cold restart to /health (ms)', Math.round(performance.now() - restart));
  await isolation(lab);
  await conversations(lab);
  await checkRecovery(lab);
  await experience(lab);
  const charges = await db.query(`SELECT status,model,grant_id,revision_id,user_id,project_id FROM model_usage`);
  assert.equal(charges.rowCount, calls.length);
  for (const provider of [lab.chat, lab.other, lab.failure, lab.embed]) {
    const receipts = charges.rows.filter(row => row.revision_id === provider.revision_id);
    const sent = calls.filter(c => c.model === provider.model);
    assert.equal(receipts.length, sent.length);
    for (const entry of receipts) {
      assert.equal(entry.model, provider.model);
      assert.ok([lab.a.id, lab.b.id].includes(entry.user_id));
      assert.equal(entry.grant_id, provider.grant.id);
      assert.equal(entry.project_id, lab.project_id);
      assert.equal(entry.status === 'success', provider !== lab.failure);
    }
  }
  assert.equal(charges.rows.filter(r => r.status !== 'success').length, 1);
  assert.equal(lockErrors().deadlocks, 0);
  console.log('Verified provider requests and grants', { calls: calls.length,
    embeddings: calls.filter(row => row.input).length, database_and_files_bytes: disk() });
}

try {
  assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--release'));
  const prior = process.argv[2] === '--release' ? await previousReader() : undefined;
  await disposable(cluster => verify(cluster, prior), true);
  console.log('PASS — isolated HTTP, WebAuthn, PostgreSQL and recovery. Model responses are protocol fixtures.');
} catch (error) {
  // Do not print request data, credentials, assertion values or raw driver errors.
  const frames = Array.from(error.stack?.matchAll(/([a-z-]*memory-(?:acceptance|upgrade)[a-z-]*\.mjs:\d+:\d+)/gu) ?? [], m => m[1]);
  const http = error.message?.match(/returned \d{3} [A-Za-z0-9_]+$/u)?.[0];
  console.error('Memory acceptance failed', error.name, error.code, http ?? '', frames);
  process.exitCode = 1;
}
