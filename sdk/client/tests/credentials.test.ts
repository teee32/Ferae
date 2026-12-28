import assert from 'node:assert/strict';
import test from 'node:test';
import { createFeraeClient, vault, type ProviderInput } from '../src/index.js';

const baseUrl = 'https://sdk.example';
const input: ProviderInput = {
  name: 'Study', vault_id: 'v', scope: 'personal', protocol: 'openai',
  base_url: 'https://provider.example/v1/', model: 'chat', purpose: 'chat',
};

async function fixture() {
  const user = { id: 'owner' };
  const key = vault.randomKey();
  const { envelope, recovery } = await vault.createRecoveryEnvelope(key, user.id);
  key.fill(0);
  const secret = crypto.randomUUID();
  const config = { allowed: true, manage: true, revision: 'r', changeDuringUse: false };
  let stored: ProviderInput & { secret: vault.Ciphertext };
  const writes: string[] = [];
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    const { pathname, search } = new URL(request.url);
    if (pathname.endsWith('/auth/me')) return Response.json({ user, csrf_token: 'session' });
    assert.equal(request.headers.get('x-csrf-token'), 'session');
    if (request.method !== 'GET') writes.push(pathname);
    if (pathname === '/api/v1/vaults/v') {
      return Response.json({ id: 'v', version: 1, owner_id: user.id, can_decrypt: true, envelopes: [envelope] });
    }
    if (pathname === '/api/v1/providers') {
      const body = await request.text();
      assert.equal(body.includes(secret), false);
      assert.equal(body.includes(recovery), false);
      stored = JSON.parse(body);
      assert.equal(stored.base_url, 'https://provider.example/v1');
      assert.equal(stored.secret.version, 1);
      return Response.json({ ...stored, id: 'p', revision_id: 'r' }, { status: 201 });
    }
    if (pathname === '/api/v1/providers/p' && request.method === 'PATCH') {
      const body = await request.json();
      assert.deepEqual(Object.keys(body).sort(), [
        'base_url', 'model', 'name', 'protocol', 'purpose', 'revision_id', 'scope', 'secret', 'vault_id',
      ]);
      assert.equal(body.scope, stored.scope);
      assert.equal(body.vault_id, stored.vault_id);
      assert.notEqual(body.secret.ciphertext, stored.secret.ciphertext);
      if (body.revision_id !== config.revision) {
        return Response.json({ error: { code: 'version_conflict' } }, { status: 409 });
      }
      config.revision = 'r2';
      return Response.json({ ...body, id: 'p', revision_id: config.revision });
    }
    if (pathname === '/api/v1/providers/p') {
      assert.equal(search, '?revision_id=r');
      const profile = { ...stored, id: 'p', revision_id: config.revision, can_manage: config.manage, can_decrypt: config.allowed };
      if (config.changeDuringUse) config.revision = 'r2';
      return Response.json(profile);
    }
    if (pathname === '/api/v1/providers/p/grants') {
      const body = await request.json();
      assert.equal(request.method, 'POST');
      assert.equal(body.api_key === secret, true);
      assert.equal(body.revision_id, 'r');
      assert.ok(['temporary', 'full'].includes(body.mode));
      if (body.mode === 'temporary') assert.equal(body.job_id, 'j');
      else assert.deepEqual(Object.keys(body).sort(), ['api_key', 'mode', 'revision_id']);
      return Response.json({ id: 'g', active: true, mode: body.mode });
    }
    if (pathname === '/api/v1/grants/g') {
      assert.equal(request.method, 'DELETE');
      return Response.json({ revoked: true });
    }
    throw new Error('Unexpected request');
  } });
  await client.auth.me();
  const unlock = () => client.credentials.unlock('v', { kind: 'recovery', recovery });
  await unlock();
  const ref = await client.credentials.createProvider(input, secret);
  return { client, config, ref, unlock, writes };
}

test('recovery unlock and encrypted provider creation require a separate explicit grant for each revision', async t => {
  const { client, ref, writes } = await fixture();
  t.after(client.close);
  assert.deepEqual(writes, ['/api/v1/providers']);
  // @ts-expect-error JavaScript callers must also explicitly choose an allowed scope.
  await assert.rejects(client.credentials.grant(ref, { mode: 'full', job_id: 'j' }), { code: 'invalid_execution_permission' });
  assert.equal((await client.credentials.grant(ref, { mode: 'temporary', job_id: 'j' })).mode, 'temporary');
  await client.credentials.revoke('g');
  assert.equal((await client.credentials.grant(ref, { mode: 'full' })).mode, 'full');
  assert.deepEqual(writes, ['/api/v1/providers', '/api/v1/providers/p/grants', '/api/v1/grants/g', '/api/v1/providers/p/grants']);
  client.credentials.lock();
  await assert.rejects(client.credentials.grant(ref, { mode: 'full' }), { code: 'vault_locked' });
});

test('a changed provider, loss of vault access or a lock during local work prevents a grant', async t => {
  const { client, ref, config, writes, unlock } = await fixture();
  t.after(client.close);
  const grant = () => client.credentials.grant(ref, { mode: 'temporary' });
  config.manage = false;
  await assert.rejects(grant(), { code: 'vault_manage_required' });
  config.manage = true;
  config.changeDuringUse = true;
  await assert.rejects(grant(), { code: 'provider_revision_changed' });
  config.changeDuringUse = false;
  config.revision = 'r';
  config.allowed = false;
  await assert.rejects(grant(), { code: 'vault_access_changed' });
  assert.equal(client.credentials.isUnlocked('v'), false);
  config.allowed = true;
  await unlock();
  const pending = grant();
  client.credentials.lock('v');
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(writes, ['/api/v1/providers']);
});

test('switching accounts before creating a vault clears the session before writing any envelope', async t => {
  let checks = 0;
  const client = createFeraeClient({ baseUrl, fetch: async request => {
    assert.equal(request.method, 'GET');
    const id = checks++ ? 'replacement' : 'owner';
    return Response.json({ user: { id }, csrf_token: id });
  } });
  t.after(client.close);
  await client.auth.me();
  await assert.rejects(client.credentials.createVault({
    name: 'Research', scope: 'personal', primary: { kind: 'password', password: 'fixture-only' },
  }), { code: 'SESSION_CHANGED' });
  assert.equal(checks, 2);
});

test('provider updates bind the displayed revision and do not carry a grant or a stale session across encryption', async t => {
  const { client, ref, writes } = await fixture();
  t.after(client.close);
  const next = { ...input, vault_id: 'ignored', scope: 'workspace', base_url: 'https://changed.example/v1' };
  const replacement = crypto.randomUUID();
  const updated = await client.credentials.updateProvider(ref, next, replacement);
  assert.equal(updated.id, ref.id);
  assert.equal(updated.scope, ref.scope);
  assert.equal(updated.vault_id, ref.vault_id);
  assert.equal(updated.revision_id, 'r2');
  assert.equal(JSON.stringify(updated).includes(replacement), false);
  await assert.rejects(client.credentials.updateProvider(ref, next, replacement), { status: 409, code: 'version_conflict' });
  const pending = client.credentials.updateProvider(updated, next, replacement);
  client.close();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(writes, ['/api/v1/providers', '/api/v1/providers/p', '/api/v1/providers/p']);
});

async function collect<T>(source: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

test('grant review keeps its filters, cursor and signed-in identity without unlocking a vault', async () => {
  const rows = ['a', 'b', 'c'].map(id => ({ id, provider_id: 'p', revision_id: 'r', can_revoke: true }));
  const calls: string[] = [];
  const client = createFeraeClient({ baseUrl, async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/auth/me')) return Response.json({ user: { id: 'owner' }, csrf_token: 'session' });
    assert.equal(request.headers.get('x-csrf-token'), 'session');
    assert.equal(url.pathname, '/api/v1/grants');
    assert.equal(url.searchParams.get('provider_id'), 'p');
    assert.equal(url.searchParams.get('revision_id'), 'r');
    assert.equal(url.searchParams.get('limit'), '2');
    calls.push(url.searchParams.get('cursor') ?? 'first');
    return Response.json(url.searchParams.has('cursor')
      ? { items: rows.slice(2), next_cursor: null } : { items: rows.slice(0, 2), next_cursor: 'time:cursor/2' });
  } });
  await client.auth.me();
  const filter = { provider_id: 'p', revision_id: 'r', limit: 2 };
  const read = client.credentials.grants(filter);
  filter.revision_id = 'new';
  assert.deepEqual(await collect(read), rows);
  assert.deepEqual(calls, ['first', 'time:cursor/2']);
  const pending = client.credentials.grants({ ...filter, revision_id: 'r' });
  assert.equal((await pending.next()).value?.id, 'a');
  client.credentials.lock();
  await assert.rejects(pending.next(), { name: 'AbortError' });
  assert.equal(calls.length, 3);
});

test('grant review rejects incomplete legacy pages, repeated cursors and ignored filters', async () => {
  const items = [{ id: 'a', provider_id: 'p' }];
  for (const [page, code] of [
    [{ items }, 'grant_pagination_unavailable'],
    [{ items, next_cursor: 'same' }, 'grant_cursor_invalid'],
    [{ items: [{ id: 'b', provider_id: 'other' }], next_cursor: null }, 'grant_filter_mismatch'],
  ] as const) {
    const client = createFeraeClient({ baseUrl, async fetch(request) {
      return Response.json(request.url.endsWith('/auth/me') ? { user: { id: 'owner' }, csrf_token: 'token' } : page);
    } });
    await client.auth.me();
    await assert.rejects(collect(client.credentials.grants({ provider_id: 'p' })), { code });
  }
});
