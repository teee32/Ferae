import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createFeraeClient, DomainError, type ClientOptions } from '../src/index.js';

const baseUrl = 'https://sdk.example';
const file = '/api/v1/documents/doc-1/file?revision_id=revision-1';
const projectId = 'bdcfe7d7-ec97-4cbc-8c08-b5d9206d7994';
const me = (token: string | null) => Response.json({ user: token ? { id: 'u1' } : null, csrf_token: token });

test('only fixed document requests get file headers, and replacing a session discards late bytes', async t => {
  let token = 'document-reader';
  const release = Promise.withResolvers<Response>();
  const recorded: Request[] = [];
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me(token);
    recorded.push(request);
    return release.promise;
  } });
  t.after(client.close);
  await client.auth.me();
  for (const path of [file, '/api/v1/documents/doc-1/pdf/pages/1/image?revision_id=r_1']) {
    assert.equal(client.fileHeaders(path)['x-csrf-token'], 'document-reader');
  }
  for (const path of ['https://other.invalid' + file, '//other.invalid' + file,
    '/api/v1/documents/a/file', file + '&url=https://other.invalid', file.replace('doc-1', '..')]) {
    assert.throws(() => client.fileHeaders(path));
  }
  const pending = client.request(file, { signal: new AbortController().signal });
  assert.equal(recorded.length, 1);
  const [request] = recorded;
  assert.equal(request?.mode, 'same-origin');
  assert.equal(request?.redirect, 'error');
  assert.equal(request?.headers.get('X-CSRF-Token'), 'document-reader');
  token = 'new-reader';
  await assert.rejects(client.auth.me(), { code: 'SESSION_CHANGED' });
  await client.auth.me();
  release.resolve(new Response('retired'));
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(client.fileHeaders(file)['x-csrf-token'], token);
});

test('an expired stream cannot retire a replacement session, even for the same account', async t => {
  let expired = 0;
  let token = 'first';
  const codes = ['session_expired', 'AUTH_REQUIRED', 'SESSION_CHANGED'];
  const releases = codes.map(() => Promise.withResolvers<Response>());
  const error = (code: string) => new Response('event: error\ndata: ' + JSON.stringify({ code }) + '\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
  let started = 0;
  let liveCode = 'access_changed';
  const client = createFeraeClient({
    baseUrl, onSessionExpired: () => { expired++; },
    fetch: async request => {
      if (request.url.endsWith('/auth/me')) return me(token);
      if (request.headers.get('x-csrf-token') === 'first') return releases[started++]!.promise;
      return error(liveCode);
    },
  });
  t.after(client.close);
  await client.auth.me();
  const streams = codes.map(() =>
    client.conversation({ question: 'hello' }).next());
  token = 'second';
  await assert.rejects(client.auth.me(), { code: 'SESSION_CHANGED' });
  assert.equal(expired, 1);
  await client.auth.me();
  assert.equal(started, codes.length);
  codes.forEach((code, index) => releases[index]!.resolve(error(code)));
  for (const stream of streams) await assert.rejects(stream, { name: 'AbortError' });
  assert.equal(expired, 1);
  assert.equal(client.fileHeaders(file)['x-csrf-token'], 'second');
  await assert.rejects(client.conversation({ question: 'hello' }).next(), { status: 403, code: 'access_changed' });
  assert.equal(expired, 1);
  liveCode = 'session_expired';
  await assert.rejects(client.conversation({ question: 'hello' }).next(), { status: 401, code: 'session_expired' });
  assert.equal(expired, 2);
  assert.throws(() => client.fileHeaders(file), { code: 'AUTH_REQUIRED' });
});

test('typed and raw requests share a per-client origin and session, with no fallback to redirect or unbound cookies', async t => {
  const calls: Request[] = [];
  const owner = (token: string, options: Partial<ClientOptions> = {}) => createFeraeClient({
    baseUrl, ...options,
    fetch: async request => {
      calls.push(request);
      if (request.url.endsWith('/auth/me')) return me(token);
      if (request.url.endsWith('/system/status')) return Response.json({ initialized: true });
      assert.equal(request.headers.get('X-CSRF-Token'), token);
      return Response.json({ items: [], total: 0 });
    },
  });
  const a = owner('a');
  const b = owner('b', { credentials: 'include' });
  t.after(() => { a.close(); b.close(); });
  await a.api.GET('/api/v1/system/status');
  await assert.rejects(a.api.GET('/api/v1/projects'), { code: 'AUTH_REQUIRED' });
  await assert.rejects(a.request('/api/v1/system/capabilities?project_id=' + projectId), { code: 'AUTH_REQUIRED' });
  await a.auth.me();
  await b.auth.me();
  const result = await a.api.GET('/api/v1/projects', { headers: { 'X-CSRF-Token': 'stale' } });
  assert.equal(result.data?.total, 0);
  await b.request('/api/v1/projects', { headers: { 'X-CSRF-Token': 'stale' }, redirect: 'follow' });
  assert.equal(calls.at(-1)?.mode, 'cors');
  assert.equal(calls.at(-1)?.credentials, 'include');
  assert.ok(calls.every(r => r.redirect === 'error'));
  await assert.rejects(a.api.GET('/api/v1/projects', { baseUrl: 'https://other.invalid' }), TypeError);
  for (const path of ['//example.org', 'file:///foo', '/api/v1/../../other', 'https://other.invalid/api/v1/projects']) {
    await assert.rejects(a.request(path), TypeError);
  }
  assert.ok(calls.every(r => new URL(r.url).origin === baseUrl));
  for (const address of ['https://user:password@example.org', 'file:///tmp/site', baseUrl + '/api/v1', baseUrl + '?token=oops']) {
    assert.throws(() => createFeraeClient({ baseUrl: address }), TypeError);
  }
});

test('structured API errors preserve status, code and retry delay and never auto-resubmit a write', async t => {
  let writes = 0;
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me('session');
    writes++;
    assert.equal(request.method, 'POST');
    return Response.json({ error: { code: 'busy', message: 'Back off' }, unrelated: 'omitted' },
      { status: 429, headers: { 'retry-after': '2' } });
  } });
  t.after(client.close);
  await client.auth.me();
  await assert.rejects(client.api.POST('/api/v1/projects', { body: { title: 'Study' } }), error => {
    assert.ok(error instanceof ApiError && error instanceof DomainError);
    assert.deepEqual([error.status, error.code, error.message, error.retryAfterMs], [429, 'busy', 'Back off', 2000]);
    assert.doesNotMatch(JSON.stringify(error), /omitted|session/);
    return true;
  });
  assert.equal(writes, 1);
});

test('scoped projects and plugin admin clients do not migrate to another logged-in account', async t => {
  const calls: string[] = [];
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me('one');
    calls.push(request.url);
    assert.equal(request.headers.get('x-csrf-token'), 'one');
    return Response.json({ id: projectId });
  } });
  t.after(client.close);
  await client.auth.me();
  const a = client.project(projectId);
  const p = client.pluginAdmin();
  await a.project();
  await p.capabilities();
  await client.auth.logout();
  await client.auth.me();
  await assert.rejects(a.project(), { name: 'AbortError' });
  await assert.rejects(p.capabilities(), { name: 'AbortError' });
  assert.equal(calls.length, 3);
});

test('abort cancels fetch and server errors do not silently identify a different user', async () => {
  const lifecycle = new AbortController();
  const client = createFeraeClient({ baseUrl, signal: lifecycle.signal, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me('test');
    return new Promise((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
  } });
  await client.auth.me();
  const call = client.api.GET('/api/v1/projects');
  lifecycle.abort();
  await assert.rejects(call, { name: 'AbortError' });
  await assert.rejects(client.auth.me(), { name: 'AbortError' });
});

test('generated and raw auth calls bind the same session and retire it on logout', async t => {
  let token = 'alice';
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me(token);
    assert.equal(request.headers.get('x-csrf-token'), token);
    if (request.url.endsWith('/auth/logout')) return Response.json({ logged_out: true });
    throw new Error('Unexpected request');
  } });
  t.after(client.close);
  assert.equal((await client.api.GET('/api/v1/auth/me')).data?.csrf_token, token);
  assert.equal(client.fileHeaders(file)['x-csrf-token'], token);
  token = 'bob';
  await assert.rejects(client.request('/api/v1/auth/me'), { code: 'SESSION_CHANGED' });
  const identity = await (await client.request('/api/v1/auth/me')).json();
  assert.equal(identity.csrf_token, token);
  assert.equal((await client.api.POST('/api/v1/auth/logout', { body: {} })).data?.logged_out, true);
  assert.throws(() => client.fileHeaders(file), { code: 'AUTH_REQUIRED' });
});

test('project operations preserve the exact agent tool identity, approval id and separate node confirmation', async t => {
  const versionId = crypto.randomUUID();
  const approvalId = crypto.randomUUID();
  const group = crypto.randomUUID();
  const key = crypto.randomUUID();
  const candidate = {
    tool: 'csv.stats', version: '1', environment: 'local', kind: 'json',
    agent: { kind: 'builtin' as const }, input_version_ids: [versionId],
  };
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me('session');
    assert.equal(request.headers.get('x-csrf-token'), 'session');
    const body = await request.json();
    if (request.url.endsWith('/projects/' + projectId + '/run-approvals')) {
      assert.deepEqual(body, candidate);
      return Response.json({ id: approvalId, status: 'pending' });
    }
    assert.ok(request.url.endsWith('/projects/' + projectId + '/agent-groups'));
    assert.equal(request.headers.get('idempotency-key'), key);
    assert.deepEqual(body.tasks, [{
      key: 'stats', kind: 'tool', goal: 'Statistics', tool: candidate.tool, input_version_ids: [versionId],
      approval: true, approval_id: approvalId,
    }]);
    return Response.json({ id: group, project_id: projectId, status: 'queued' }, { status: 202 });
  } });
  t.after(client.close);
  await client.auth.me();
  const project = client.project(projectId);
  const approval = await project.approvals.request(candidate);
  assert.equal(approval.id, approvalId);
  const accepted = await project.agents.start({ goal: 'Statistics', tasks: [{
    key: 'stats', kind: 'tool', goal: 'Statistics', tool: candidate.tool, input_version_ids: [versionId],
    approval: true, approval_id: approval.id,
  }] }, key);
  assert.equal(accepted.id, group);
});

test('capabilities distinguish a public service from authenticated project discovery', async t => {
  const calls: Request[] = [];
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me('session');
    calls.push(request);
    return Response.json({ product: 'Ferae', version: '1.0.0', api_versions: ['v1'],
      scope: new URL(request.url).searchParams.has('project_id') ? 'project' : 'anonymous' });
  } });
  t.after(client.close);
  assert.equal((await client.capabilities()).scope, 'anonymous');
  assert.equal(calls[0]?.headers.get('x-csrf-token'), null);
  await assert.rejects(client.capabilities({ projectId }), { code: 'AUTH_REQUIRED' });
  await client.auth.me();
  assert.equal((await client.capabilities({ projectId })).scope, 'project');
  assert.equal(calls[1]?.headers.get('x-csrf-token'), 'session');
  assert.equal(calls[1]?.url, baseUrl + '/api/v1/system/capabilities?project_id=' + projectId);
  await assert.rejects(client.capabilities({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls.length, 2);
});

test('session-bound host calls cannot cross logout or their own lifecycle even on a new login', async t => {
  let count = 0;
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me('same-account');
    if (request.url.endsWith('/auth/logout')) return Response.json({ logged_out: true });
    count++;
    return Response.json({ ok: true });
  } });
  t.after(client.close);
  assert.throws(() => client.bindSession(), { code: 'AUTH_REQUIRED' });
  await client.auth.me();
  const lifetime = new AbortController();
  const host = client.bindSession(lifetime.signal);
  assert.deepEqual(Object.keys(host).sort(), ['request', 'signal']);
  await host.request('/api/v1/projects');
  lifetime.abort();
  assert.equal(host.signal.aborted, true);
  await assert.rejects(host.request('/api/v1/projects'), { name: 'AbortError' });
  const old = client.bindSession();
  await client.auth.logout();
  assert.equal(old.signal.aborted, true);
  await client.auth.me();
  await assert.rejects(old.request('/api/v1/projects'), { name: 'AbortError' });
  assert.equal(count, 1);
});

test('plugin grants accept declared authentication metadata only and never forward an inline secret', async t => {
  const received: unknown[] = [];
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    if (request.url.endsWith('/auth/me')) return me('session');
    assert.equal(request.method, 'PUT');
    received.push(await request.json());
    return Response.json({ id: projectId });
  } });
  t.after(client.close);
  await client.auth.me();
  const admin = client.pluginAdmin();
  const metadata = { header: 'Authorization', scheme: 'Bearer' } as const;
  const grant = { version: 2, skills: [], servers: { catalog: { enabled: true as const, tools: [], auth: metadata } } };
  await admin.grant(projectId, grant);
  assert.throws(() => admin.grant(projectId, { ...grant, servers: { catalog: {
    enabled: true, tools: [],
    // @ts-expect-error no credential material in permission metadata, also enforced at runtime
    auth: { ...metadata, api_key: 'fixture-only' },
  } } }), { code: 'invalid_plugin_input' });
  assert.deepEqual(received, [grant]);
});

test('agent detail exposes memory selections only on an explicit request', async t => {
  const id = crypto.randomUUID();
  const observed: string[] = [];
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/auth/me')) return me('session');
    assert.equal(url.pathname, '/api/v1/agent-groups/' + id);
    observed.push(url.search);
    return Response.json({ id, project_id: projectId,
      tasks: [url.search ? { memory: { mode: 'off' } } : {}] });
  } });
  t.after(client.close);
  await client.auth.me();
  const { agents } = client.project(projectId);
  assert.equal((await agents.show(id)).tasks[0]?.memory, undefined);
  assert.equal((await agents.show(id, { includeMemory: false })).tasks[0]?.memory, undefined);
  assert.equal((await agents.show(id, { includeMemory: true })).tasks[0]?.memory?.mode, 'off');
  assert.deepEqual(observed, ['', '', '?include_memory=true']);
});
