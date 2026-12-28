import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { client } from '../../scripts/work-client.mjs';

const program = fileURLToPath(new URL('../../scripts/work-client.mjs', import.meta.url));
const id = randomUUID();
const path = '/api/v1/runs/' + id + '/events';
const progress = { id, status: 'running', event_cursor: '9007199254740993' };
const terminal = { id, status: 'cancelled', event_cursor: '9007199254740994' };
const frame = row => 'id: ' + row.event_cursor + '\nevent: run\ndata: ' + JSON.stringify(row) + '\n\n';
const complete = 'event: complete\ndata: ' + JSON.stringify({ id, status: terminal.status }) + '\n\n';

async function fixture(t, reply) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers['last-event-id']]);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    reply(res, calls.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const token = randomUUID();
  const cli = (mode, cursor) => promisify(execFile)(process.execPath, [program, mode, id, cursor], {
    env: { FERAE_ORIGIN: origin, FERAE_SESSION: token }, timeout: 15_000,
  });
  return { api: client(origin, token), calls, cli };
}

test('CLI watch reports premature EOF but library watch remains a single connection', async t => {
  const { api, calls, cli } = await fixture(t, res => res.end(frame(progress)));
  assert.deepEqual(await Array.fromAsync(api.watch(id, '7')), [progress]);
  await assert.rejects(cli('watch', '7'), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stderr.trim(), 'stream_interrupted');
    assert.deepEqual(JSON.parse(error.stdout), progress);
    return true;
  });
  assert.deepEqual(calls, [['GET', path, '7'], ['GET', path, '7']]);
});

test('CLI follow resumes the same run at the latest string cursor and stops on cancellation', async t => {
  const { cli, calls } = await fixture(t, (res, n) => {
    if (n === 1) return res.end(': keep-alive\n\n' + frame(progress));
    res.end(frame(terminal) + complete);
  });
  const { stdout } = await cli('follow', '7');
  assert.deepEqual(stdout.trim().split('\n').map(line => JSON.parse(line)), [progress, terminal]);
  assert.deepEqual(calls, [['GET', path, '7'], ['GET', path, progress.event_cursor]]);
});

test('follow ignores a truncated frame and resumes from the last complete snapshot', async t => {
  const { api, calls } = await fixture(t, (res, n) => {
    if (n === 1) return res.end(frame(progress) + frame(terminal).slice(0, -5));
    res.end(frame(terminal).replaceAll('\n', '\r\n'));
  });
  assert.deepEqual(await Array.fromAsync(api.follow(id, '7', undefined, 1)), [progress, terminal]);
  assert.deepEqual(calls, [['GET', path, '7'], ['GET', path, progress.event_cursor]]);
});

test('follow never retries a denial, stream error or malformed snapshot', async t => {
  const cases = [
    ...[401, 403, 404].map(status => [res => res.writeHead(status).end(), { status }]),
    [res => res.end('event: error\ndata: {"code":"access_changed"}\n\n'), { code: 'access_changed' }],
    [res => res.end('event: error\ndata: {"code":"stream_failed"}\n\n'), { code: 'stream_failed' }],
    [res => res.end('event: run\ndata: {\n\n'), { code: 'invalid_run_event' }],
    [res => res.end(frame({ ...progress, id: randomUUID() })), { code: 'invalid_run_event' }],
    [res => res.end(frame({ ...progress, event_cursor: 7 })), { code: 'invalid_run_event' }],
    [res => res.end(frame(progress).replace('id: ' + progress.event_cursor, 'id: 8')), { code: 'invalid_run_event' }],
    [res => res.end(complete), { code: 'invalid_run_event' }],
    [res => res.writeHead(200, { 'content-type': 'text/html' }).end(), { code: 'invalid_run_event' }],
  ];
  const { api, calls } = await fixture(t, (res, n) => cases[n - 1][0](res));
  for (const [i, [, expected]] of cases.entries()) {
    await assert.rejects(Array.fromAsync(api.follow(id, '', undefined, 1)), expected);
    assert.equal(calls.length, i + 1);
  }
});

test('follow bounds reconnects even on empty responses and stops when aborted', async t => {
  const { api, calls } = await fixture(t, (res, n) => res.end(n <= 2 ? '' : frame(progress)));
  await assert.rejects(Array.fromAsync(api.follow(id, '4', undefined, 1)), { code: 'stream_interrupted' });
  assert.deepEqual(calls, [['GET', path, '4'], ['GET', path, '4']]);
  const controller = new AbortController();
  const stream = api.follow(id, '', controller.signal);
  assert.deepEqual((await stream.next()).value, progress);
  const next = stream.next();
  await setImmediate();
  controller.abort();
  await assert.rejects(next, { name: 'AbortError' });
  assert.equal(calls.length, 3);
});

test('follow retries a stopping server, then stops immediately if access was lost', async t => {
  const { api, calls } = await fixture(t, (res, n) => {
    if (n === 1) return res.writeHead(503).end();
    res.end('event: error\ndata: {"code":"access_changed"}\n\n');
  });
  await assert.rejects(Array.fromAsync(api.follow(id, '8')), { code: 'access_changed' });
  assert.deepEqual(calls, [['GET', path, '8'], ['GET', path, '8']]);
});

test('replayed success and failure are terminal even at an equal cursor', async t => {
  const success = { ...terminal, status: 'succeeded' };
  const failure = { ...terminal, status: 'failed', error_code: 'executor_failed' };
  const { api, cli, calls } = await fixture(t, (res, n) => res.end(frame(n === 1 ? success : failure)));
  assert.deepEqual(JSON.parse((await cli('watch', terminal.event_cursor)).stdout), success);
  assert.deepEqual(await Array.fromAsync(api.follow(id, terminal.event_cursor)), [failure]);
  assert.equal(calls.length, 2);
});
