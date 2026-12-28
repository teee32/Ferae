import assert from 'node:assert/strict';
import test from 'node:test';
import { createFeraeClient } from '../src/index.js';

const id = '6495d972-38ec-46e7-9c5d-61afb7472410';
const type = { 'content-type': 'text/event-stream; charset=utf-8' };
const asStream = (value: string) => new Response(value, { headers: type });
const withStream = async (respond: (request: Request) => Response) => {
  const client = createFeraeClient({
    baseUrl: 'https://example.org',
    fetch: async request => request.url.endsWith('/auth/me')
      ? Response.json({ user: { id }, csrf_token: 'session' }) : respond(request),
  });
  await client.auth.me();
  return client;
};

test('SSE handles arbitrary UTF-8 and CRLF splits, comments, multiline data and exact 64-bit cursors', async t => {
  const source = ': keep alive\r\n\r\nid: 9007199254740993\r\nevent: job\r\ndata: {"id":"' + id +
    '","event_cursor":"9007199254740993",\r\ndata: "status":"succeeded","message":"书📖"}\r\n\r\n' +
    'event: complete\ndata: {"id":"' + id + '","status":"succeeded"}\n\n';
  const client = await withStream(request => {
    assert.equal(request.headers.get('last-event-id'), '9007199254740992');
    assert.equal(request.headers.get('accept'), 'text/event-stream');
    assert.equal(request.headers.get('x-csrf-token'), 'session');
    const bytes = new TextEncoder().encode(source);
    return new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers: type });
  });
  t.after(client.close);
  const snapshots = [];
  for await (const job of client.jobEvents(id, { cursor: '9007199254740992' })) snapshots.push(job);
  assert.deepEqual(snapshots, [
    { id, status: 'succeeded', message: '书📖', event_cursor: '9007199254740993' },
  ]);
});

test('stream interruption and errors are not completion and never replay a conversation mutation', async t => {
  const replies = [
    asStream('event: progress\ndata: {"stage":"retrieval"}\n\nevent: complete\ndata: {"id":'),
    asStream('event: error\ndata: {"code":"access_changed"}\n\n'),
    asStream('event: job\ndata: {"id":"another-job","status":"succeeded"}\n\n'),
    asStream('event: job\ndata: invalid\n\n'),
    Response.json({}),
  ];
  const calls: string[] = [];
  const client = await withStream(request => {
    calls.push(request.method);
    return replies.shift()!;
  });
  t.after(client.close);
  const answer = client.conversation({ question: 'why' });
  assert.deepEqual((await answer.next()).value, { type: 'progress', data: { stage: 'retrieval' } });
  await assert.rejects(answer.next(), { code: 'stream_interrupted' });
  await assert.rejects(client.runEvents(id).next(), { status: 403, code: 'access_changed' });
  await assert.rejects(client.jobEvents(id).next(), { code: 'invalid_snapshot' });
  await assert.rejects(client.jobEvents(id).next(), { code: 'invalid_event' });
  await assert.rejects(client.jobEvents(id).next(), { code: 'invalid_stream' });
  assert.deepEqual(calls, ['POST', 'GET', 'GET', 'GET', 'GET']);
});

test('waiting for a grant or cancelling a subscription closes the reader without cancelling the job', async t => {
  let opens = 0, closes = 0;
  const client = await withStream(request => {
    assert.equal(request.method, 'GET');
    opens++;
    return new Response(new ReadableStream({
      start(controller) {
        if (opens === 1) controller.enqueue(new TextEncoder().encode(
          'event: job\ndata: {"id":"' + id + '","status":"waiting_authorization"}\n\n',
        ));
      },
      cancel() { closes++; },
    }), { headers: type });
  });
  t.after(client.close);
  assert.equal((await client.waitForJob(id)).status, 'waiting_authorization');
  const abort = new AbortController();
  const pending = client.jobEvents(id, { signal: abort.signal }).next();
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual([opens, closes], [2, 2]);
});

test('a cancellation receipt can be running and a later subscription confirms the actual outcome', async t => {
  const client = await withStream(request => {
    if (request.method === 'POST') {
      assert.ok(request.url.endsWith('/jobs/' + id + '/cancel'));
      return Response.json({ id, status: 'running' });
    }
    return asStream('event: job\ndata: {"id":"' + id + '","status":"cancelled"}\n\n');
  });
  t.after(client.close);
  assert.equal((await client.cancelJob(id)).status, 'running');
  assert.equal((await client.waitForJob(id)).status, 'cancelled');
});

test('project Agent and Workflow streams use the same session, interruption and cursor checks', async t => {
  const groupId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const cursor = '9007199254740994';
  const event = { cursor, task_key: 'stats', kind: 'running', stage: null, created_at: new Date().toISOString() };
  const job = { id: jobId, project_id: id, kind: 'workflow', event_cursor: cursor, status: 'running' };
  let denied = false;
  const client = await withStream(request => {
    assert.equal(request.headers.get('x-csrf-token'), 'session');
    const { pathname } = new URL(request.url);
    if (pathname.endsWith('/agent-groups/' + groupId)) return Response.json({ id: groupId, project_id: id });
    if (pathname.endsWith('/jobs/' + jobId + '/visual-workflow')) return Response.json({ job });
    assert.equal(request.headers.get('accept'), 'text/event-stream');
    assert.equal(request.headers.get('last-event-id'), '9007199254740993');
    if (denied) return asStream('event: error\ndata: {"code":"session_expired"}\n\n');
    if (pathname.endsWith('/agent-groups/' + groupId + '/events')) {
      return asStream('id: ' + cursor + '\r\nevent: agent\r\ndata: ' + JSON.stringify(event) + '\r\n\r\n');
    }
    assert.ok(pathname.endsWith('/jobs/' + jobId + '/events'));
    return asStream('id: 9900\nevent: job\ndata: ' + JSON.stringify(job) + '\n\n');
  });
  t.after(client.close);
  const project = client.project(id);
  const stream = project.agents.watch(groupId, '9007199254740993');
  assert.deepEqual((await stream.next()).value, event);
  await assert.rejects(stream.next(), { code: 'stream_interrupted' });
  await assert.rejects(project.workflows.subscribe(jobId, '9007199254740993').next(), { code: 'invalid_snapshot' });
  denied = true;
  await assert.rejects(project.agents.watch(groupId, '9007199254740993').next(), { code: 'session_expired', status: 401 });
  assert.throws(() => client.bindSession(), { code: 'AUTH_REQUIRED' });
  await assert.rejects(project.agents.show(groupId), { name: 'AbortError' });
});

test('a malformed completion cannot be presented as an answer or a cancelled job', async t => {
  const client = await withStream(request => request.url.endsWith('/cancel')
    ? Response.json({ id: 'other', status: 'cancelled' })
    : asStream('event: complete\ndata: {"id":"missing-answer"}\n\n'));
  t.after(client.close);
  await assert.rejects(client.cancelJob(id), { code: 'job_receipt_mismatch' });
  await assert.rejects(client.conversation({ question: 'why' }).next(), { code: 'invalid_conversation_result' });
});
