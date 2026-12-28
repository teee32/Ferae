#!/usr/bin/env node
// Exercise actual terminal shutdown in a process group created by this test.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sandboxOptions } from './local-sandbox.mjs';

const { ports } = sandboxOptions();
const child = spawn(process.execPath, ['scripts/local-sandbox.mjs', ...process.argv.slice(2)], {
  stdio: ['ignore', 'pipe', 'inherit'], detached: true,
});
let output = '';
let directory;
const closed = once(child, 'close');
const deadline = setTimeout(() => child.kill('SIGTERM'), 180_000);
try {
  await new Promise((resolve, reject) => {
    child.stdout.on('data', data => {
      output += String(data);
      if (output.includes('Press Ctrl+C')) resolve();
    });
    child.once('exit', () => reject(new Error('Sandbox exited before ready')));
  });
  const path = /registration file (.+)\n/.exec(output)[1];
  directory = dirname(path);
  assert.equal(statSync(directory).mode & 0o077, 0);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!output.includes(readFileSync(path, 'utf8')));
  assert.equal(existsSync(join(directory, 'fixture_key')), false);
  const origin = 'http://localhost:' + ports.example;
  const response = await fetch('http://localhost:' + ports.api + '/api/v1/system/capabilities', {
    headers: { Origin: origin }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  const info = await response.json();
  assert.equal(info.scope, 'anonymous');
  assert.ok(!info.account);
  assert.equal(info.product, 'Ferae');
  const api = 'http://localhost:' + ports.api;
  const health = await fetch(api + '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  for (const path of ['/', '/index.html', '/api/v1/unknown', '/unavailable/page']) {
    const res = await fetch(api + path, { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 404);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal((await res.json()).error.code, 'NOT_FOUND');
  }
  console.log('API only', info.version, info.api_versions);
} finally {
  if (child.pid && child.exitCode === null && !child.signalCode) process.kill(-child.pid, 'SIGINT');
  const [code, signal] = await closed;
  clearTimeout(deadline);
  assert.equal(code, 0, signal || 'clean shutdown');
  assert.match(output, /Cleaned disposable resources/);
  if (directory) assert.equal(existsSync(directory), false);
  const label = /Cleaned disposable resources for (.+)/.exec(output)[1].trim();
  const containers = execFileSync('docker', [
    'ps', '-aq', '--filter', 'label=com.docker.compose.project=' + label,
  ], { encoding: 'utf8' });
  assert.equal(containers.trim(), '');
  console.log('Process group interrupt removed private sandbox files and containers.');
}
