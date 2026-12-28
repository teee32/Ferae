import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { createFeraeClient, protocol } from '../src/index.js';

const projectId = randomUUID();
const threadId = randomUUID();
const base = '/api/v1/threads/' + threadId;
const created = '2026-01-01T00:00:00Z';

function initial(): protocol.ThreadDetail {
  return {
    thread: {
      id: threadId, project_id: projectId, title: 'Research', version: 1, draft: 'Original draft', draft_version: 1,
      provider_id: null, embedding_provider_id: null, document_ids: [randomUUID()], retrieval_mode: 'fulltext',
      auto_compact: true, compact_threshold: 75, created_at: created, updated_at: created,
    },
    messages: [], checkpoints: [], has_more: false,
    context: { model: null, provider_id: null, context_window: null, max_output_tokens: null, tools: null, vision: null,
      source: 'unknown', estimated_tokens: 0, percent: null, auto_compact: true, compact_threshold: 75 },
  };
}

function message(sequence: number, patch: Partial<protocol.ThreadMessage> = {}): protocol.ThreadMessage {
  return { id: randomUUID(), thread_id: threadId, sequence, role: 'assistant', kind: 'message', status: 'running',
    content: '', citations: [], request_key: null, usage: null, error: null, error_code: null, created_at: created, ...patch };
}

const deny = (status: number, code = 'revoked') => Response.json({ error: { code } }, { status });

type Call = { path: string; method: string; body: string; key: string; session: string; signal: AbortSignal };
async function fixture(t: TestContext) {
  const calls: Call[] = [];
  const data = initial();
  const server: {
    session: string;
    handle: (call: Call) => Response | Promise<Response> | undefined;
  } = { session: randomUUID(), handle: () => undefined };
  const client = createFeraeClient({
    baseUrl: 'https://sdk.example',
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/v1/auth/me') return Response.json({ user: { id: server.session }, csrf_token: server.session });
      if (url.pathname === '/api/v1/auth/logout') return Response.json({ ok: true });
      const call = {
        method: request.method, path: url.pathname + url.search, signal: request.signal,
        body: request.body ? await request.text() : '', session: request.headers.get('x-csrf-token')!,
        key: request.headers.get('idempotency-key') ?? '',
      };
      calls.push(call);
      const selected = server.handle(call);
      if (selected) return selected;
      if (call.method === 'GET' && call.path === base) return Response.json(data);
      if (call.method === 'PUT' && call.path === base + '/draft') {
        const body = JSON.parse(call.body);
        if (data.thread.draft_version !== body.draft_version) return deny(409, 'draft_conflict');
        data.thread.draft = body.draft;
        data.thread.draft_version++;
        return Response.json(data.thread);
      }
      throw Error('Unexpected operation');
    },
  });
  t.after(client.close);
  await client.auth.me();
  const store = new protocol.ThreadStore(client.bindSession(), projectId, threadId);
  const posts = () => calls.filter(c => c.method === 'POST');
  const accept = (call: Call) => {
    const kind = call.path === base + '/compact' ? 'compaction' : 'message';
    const row = message((data.messages.at(-1)?.sequence ?? 0) + 1, { request_key: call.key, kind });
    data.messages.push(row);
    return Response.json(row, { status: 202 });
  };
  return { data, client, store, server, calls, posts, accept };
}

test('polling does not replace a draft typed while the request was in flight', async t => {
  const { data, server, store } = await fixture(t);
  await store.load();
  const late = Promise.withResolvers<Response>();
  server.handle = () => late.promise;
  const pending = store.load();
  store.editDraft('New local question');
  late.resolve(Response.json(data));
  assert(await pending);
  assert.equal(store.snapshot().draft, 'New local question');
  assert(store.snapshot().dirty);
});

test('a draft conflict keeps local text until the user chooses local or server input', async t => {
  const { data, store, calls } = await fixture(t);
  await store.load();
  store.editDraft('Local');
  data.thread.draft = 'Other window';
  data.thread.draft_version = 2;
  assert.equal(await store.saveDraft(), false);
  assert.equal(store.snapshot().draft, 'Local');
  assert.equal(store.snapshot().conflict?.draft, 'Other window');
  assert(await store.resolveDraft('local'));
  assert.equal(data.thread.draft, 'Local');
  assert.equal(data.thread.draft_version, 3);
  assert(!store.snapshot().dirty && !store.snapshot().conflict);
  store.editDraft('Different text');
  data.thread.draft = 'Keep this';
  data.thread.draft_version++;
  await store.load();
  assert(await store.resolveDraft('server'));
  assert.equal(store.snapshot().draft, 'Keep this');
  assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => JSON.parse(c.body).draft_version), [1, 2]);
});

test('polling another window draft cannot silently rebase unsaved edits', async t => {
  const { data, store, calls } = await fixture(t);
  await store.load();
  store.editDraft('Unsaved');
  data.thread.draft = 'Other window';
  data.thread.draft_version++;
  await store.load();
  assert.equal(store.snapshot().conflict?.draft, 'Other window');
  assert.equal(store.snapshot().detail?.thread.draft_version, 1);
  assert.equal(await store.saveDraft(), false);
  assert.equal(await store.send({ question: 'Unsaved' }), false);
  assert(calls.every(c => c.method === 'GET'));
});

test('only explicit user replay can resubmit an uncertain paid turn, with exactly its initial key and body', async t => {
  const { server, store, posts, accept } = await fixture(t);
  await store.load();
  server.handle = call => {
    if (call.method !== 'POST') return;
    if (posts().length === 1) throw new TypeError('Connection closed');
    return accept(call);
  };
  const input = { question: 'Question', document_ids: [randomUUID()] };
  store.editDraft(input.question);
  const pending = store.send(input);
  input.document_ids.push(randomUUID());
  assert.equal(await pending, false);
  assert.equal(await store.send({ question: 'different' }), false);
  assert.equal(await store.compact(), false);
  await store.load();
  assert.equal(posts().length, 1);
  const first = posts()[0]!;
  assert.equal(first.key, store.snapshot().pending?.key);
  assert.equal(JSON.parse(first.body).document_ids.length, 1);
  assert(await store.retryPending());
  assert.deepEqual(posts().map(c => [c.key, c.body]), [[first.key, first.body], [first.key, first.body]]);
  assert.equal(store.snapshot().pending, null);
  assert.equal(store.snapshot().draft, '');
  assert.equal(await store.retryPending(), false);
});

test('a status refresh recognizes an accepted message whose response was lost without charging again', async t => {
  const { server, store, posts, accept } = await fixture(t);
  await store.load();
  server.handle = (call): Response | undefined => {
    if (call.method !== 'POST') return;
    accept(call);
    throw new TypeError('Reply lost');
  };
  store.editDraft('Question');
  assert.equal(await store.send({ question: 'Question' }), false);
  await store.load();
  assert.equal(store.snapshot().pending, null);
  assert.equal(store.snapshot().draft, '');
  assert.equal(store.snapshot().detail?.messages[0]?.status, 'running');
  assert.equal(await store.retryPending(), false);
  assert.equal(posts().length, 1);
});

test('a new draft typed while sending survives the prior receipt', async t => {
  const { server, store, accept } = await fixture(t);
  const sending = Promise.withResolvers<Call>();
  const receipt = Promise.withResolvers<Response>();
  server.handle = call => {
    if (call.method !== 'POST') return;
    sending.resolve(call);
    return receipt.promise;
  };
  await store.load();
  store.editDraft('First question');
  const send = store.send({ question: 'First question' });
  const call = await sending.promise;
  store.editDraft('Next question');
  receipt.resolve(accept(call));
  assert(await send);
  assert.equal(store.snapshot().draft, 'Next question');
  assert(store.snapshot().dirty);
});

test('logout clears private state and late replies cannot repopulate the store', async t => {
  const { server, store, client, data, calls } = await fixture(t);
  await store.load();
  const response = Promise.withResolvers<Response>();
  server.handle = () => response.promise;
  const read = store.load();
  await client.auth.logout();
  assert(calls.at(-1)?.signal.aborted);
  response.resolve(Response.json(data));
  assert.equal(await read, false);
  assert.equal(store.snapshot().detail, null);
  assert.equal(store.snapshot().draft, '');
  assert(store.snapshot().closed);
  assert.equal(await store.load(), false);
  assert.equal(calls.length, 2);
});

test('manual compaction retains its own key and requires an explicit replay', async t => {
  const { server, store, posts, accept } = await fixture(t);
  server.handle = call => {
    if (call.method !== 'POST') return;
    return posts().length === 1 ? deny(503, 'server_stopping') : accept(call);
  };
  await store.load();
  assert.equal(await store.compact(), false);
  const first = store.snapshot().pending!;
  assert.equal(first.kind, 'compaction');
  assert.equal(await store.compact(), false);
  await store.load();
  assert.equal(posts().length, 1);
  assert(await store.retryPending());
  assert.deepEqual(posts().map(c => [c.path, c.key, c.body]), Array(2).fill([base + '/compact', first.key, '{}']));
  assert.equal(store.snapshot().pending, null);
});

test('session replacement aborts a draft save before it can start a paid call under a new identity', async t => {
  const { store, client, data, server, calls, posts } = await fixture(t);
  await store.load();
  const old = server.session;
  const saved = Promise.withResolvers<Response>();
  const submitted = Promise.withResolvers<void>();
  server.handle = call => {
    if (call.method !== 'PUT') return;
    submitted.resolve();
    return saved.promise;
  };
  store.editDraft('Private text');
  const send = store.send({ question: 'Private text' });
  await submitted.promise;
  server.session = randomUUID();
  await assert.rejects(client.auth.me(), { code: 'SESSION_CHANGED' });
  await client.auth.me();
  saved.resolve(Response.json(data.thread));
  assert.equal(await send, false);
  assert(store.snapshot().closed && !store.snapshot().detail && !store.snapshot().draft);
  store.editDraft('old account');
  assert.equal(await store.saveDraft(), false);
  assert.equal(await store.retryPending(), false);
  assert(calls.every(c => c.session === old));
  assert.equal(posts().length, 0);
  const replacement = new protocol.ThreadStore(client.bindSession(), projectId, threadId);
  assert(await replacement.load());
  assert.equal(calls.at(-1)?.session, server.session);
});

test('401, 403 and 404 discard private state across reads, writes and conflict refreshes', async t => {
  for (const status of [401, 403, 404]) {
    const { store, server, calls } = await fixture(t);
    await store.load();
    store.editDraft('Unsaved secret');
    server.handle = call => deny(status === 404 && call.method === 'PUT' ? 409 : status);
    if (status === 401) await store.load();
    else await store.saveDraft();
    const count = calls.length;
    assert(store.snapshot().closed);
    assert.equal(store.snapshot().detail, null);
    assert.equal(store.snapshot().conflict, null);
    assert.equal(store.snapshot().draft, '');
    assert.equal(await store.send({ question: 'Anything' }), false);
    assert.equal(calls.length, count);
  }
});

test('thread identity is checked before publishing any page, draft or turn receipt', async t => {
  for (const source of ['project', 'thread', 'message', 'draft', 'receipt']) {
    const { store, data, server, client, calls } = await fixture(t);
    assert.throws(() => new protocol.ThreadStore(client.bindSession(), projectId, '../other'), { code: 'invalid_id' });
    if (source === 'project') data.thread.project_id = randomUUID();
    if (source === 'thread') data.thread.id = randomUUID();
    if (source === 'message') data.messages.push(message(1, { thread_id: randomUUID() }));
    await store.load();
    if (source === 'draft') {
      server.handle = () => Response.json({ ...data.thread, project_id: randomUUID() });
      store.editDraft('Local');
      assert.equal(await store.saveDraft(), false);
    }
    if (source === 'receipt') {
      server.handle = () => Response.json(message(1, { request_key: 'unrelated' }));
      assert.equal(await store.send({ question: 'Do not cross projects' }), false);
    }
    assert(store.snapshot().closed);
    assert.equal(store.snapshot().error, 'thread_scope_mismatch');
    assert.equal(store.snapshot().detail, null);
    assert.equal(store.snapshot().pending, null);
    assert(calls.every(c => c.path === base || c.path.startsWith(base + '/')));
  }
});

test('expanded history is revalidated, redaction replaces prior bytes and immutable polls do not notify', async t => {
  const { store, server, data } = await fixture(t);
  const first = message(1, { status: 'succeeded', content: 'Private answer' });
  const latest = message(2, { status: 'succeeded' });
  data.messages = [latest];
  data.has_more = true;
  server.handle = call => {
    if (call.path === base + '?before_sequence=2&limit=100') return Response.json({ ...data, messages: [first], has_more: false });
  };
  let notifications = 0;
  const detach = store.subscribe(() => { notifications++; });
  await store.load();
  assert(await store.loadEarlier());
  assert.deepEqual(store.snapshot().enteredIds, []);
  assert.equal(store.snapshot().detail?.messages[0]?.content, 'Private answer');
  const original = store.snapshot();
  const count = notifications;
  await store.load();
  assert.equal(store.snapshot(), original);
  assert.equal(notifications, count);
  first.content = '';
  first.unavailable = true;
  const added = message(3);
  data.messages.push(added);
  await store.load();
  assert.deepEqual(store.snapshot().enteredIds, [added.id]);
  assert(!JSON.stringify(store.snapshot()).includes('Private answer'));
  await store.load();
  assert.deepEqual(store.snapshot().enteredIds, []);
  detach();
  server.handle = call => call.path.includes('before_sequence') ? deny(403) : undefined;
  await store.load();
  assert(store.snapshot().closed && !store.snapshot().detail);
});

test('only the latest readable failed turn is eligible for manual resend, leaving other edits intact', async t => {
  const { store, server, data, posts, accept } = await fixture(t);
  const user = message(1, { role: 'user', status: 'succeeded', content: 'Why blades?' });
  const failed = message(2, { status: 'failed', request_key: randomUUID() });
  data.messages = [user, failed];
  for (const patch of [{ unavailable: true }, { stale: true }, { status: 'succeeded' as const }]) {
    data.messages[1] = { ...failed, ...patch };
    await store.load();
    assert.equal(await store.retry(failed.id), false);
  }
  data.messages = [user, failed, message(3, { role: 'user', status: 'succeeded', content: 'newer' })];
  await store.load();
  assert.equal(await store.retry(failed.id), false);
  data.messages = [user, failed];
  await store.load();
  store.editDraft('Untouched');
  server.handle = call => {
    if (call.method !== 'POST') return;
    if (posts().length === 1) throw Error('Unavailable');
    return accept(call);
  };
  assert.equal(await store.retry(failed.id), false);
  await store.load();
  assert.equal(await store.retry(failed.id), false);
  assert.equal(posts().length, 1);
  assert.equal(store.snapshot().pending?.retryOf, failed.id);
  assert(await store.retryPending());
  const [first, second] = posts();
  assert(first?.key && first.key !== failed.request_key && first.key === second?.key);
  assert.equal(first.body, second.body);
  assert.deepEqual(JSON.parse(first.body), { question: 'Why blades?', document_ids: data.thread.document_ids, retrieval_mode: 'fulltext' });
  assert.equal(store.snapshot().draft, 'Untouched');
  assert.equal(await store.retry(failed.id), false);
});

test('a definitive rejection can only create another key on a fresh explicit request', async t => {
  const { store, server, data, posts, accept } = await fixture(t);
  const failed = message(2, { status: 'interrupted' });
  data.messages = [message(1, { role: 'user', status: 'succeeded', content: 'retry' }), failed];
  await store.load();
  server.handle = call => {
    if (call.method !== 'POST') return;
    return posts().length === 1 ? deny(400, 'invalid_input') : accept(call);
  };
  assert.equal(await store.retry(failed.id), false);
  assert.equal(store.snapshot().pending, null);
  await store.load();
  assert.equal(await store.retryPending(), false);
  assert.equal(posts().length, 1);
  assert(await store.retry(failed.id));
  assert.notEqual(posts()[0]?.key, posts()[1]?.key);
});

test('a draft from another browser observed before the receipt is never cleared by an older send', async t => {
  const { data, server, store, accept, calls } = await fixture(t);
  const sending = Promise.withResolvers<Call>();
  const receipt = Promise.withResolvers<Response>();
  server.handle = call => {
    if (call.method !== 'POST') return;
    sending.resolve(call);
    return receipt.promise;
  };
  await store.load();
  const send = store.send({ question: data.thread.draft });
  const call = await sending.promise;
  data.thread.draft = 'From another browser';
  data.thread.draft_version++;
  await store.load();
  receipt.resolve(accept(call));
  assert(await send);
  assert.equal(store.snapshot().draft, 'From another browser');
  assert(!store.snapshot().dirty);
  assert(!calls.some(c => c.method === 'PUT'));
});

test('an accepted retry with a failed refresh cannot accidentally submit the stale failed turn again', async t => {
  const { store, data, server, accept, posts } = await fixture(t);
  const failed = message(2, { status: 'failed' });
  data.messages = [message(1, { role: 'user', status: 'succeeded', content: 'Retry' }), failed];
  await store.load();
  server.handle = call => call.method === 'POST' ? accept(call) : deny(503);
  assert(await store.retry(failed.id));
  assert.equal(await store.retry(failed.id), false);
  assert.equal(store.snapshot().error, 'thread_refresh_required');
  assert.equal(posts().length, 1);
});

test('settings and cancellation require a loaded, bound thread and a known active message', async t => {
  const { data, server, store, calls } = await fixture(t);
  const active = message(1);
  data.messages = [active];
  assert.equal(await store.cancel(active.id), false);
  assert.equal(await store.settings({ title: 'Before' }), false);
  assert.equal(calls.length, 0);
  await store.load();
  server.handle = call => {
    if (call.method === 'PATCH') {
      const body = JSON.parse(call.body);
      if (body.version !== 1) return deny(409);
      data.thread.title = body.title;
      data.thread.version++;
      return Response.json(data.thread);
    }
    if (call.path === base + '/messages/' + active.id + '/cancel') {
      active.status = 'cancelled';
      return Response.json(active);
    }
  };
  assert(await store.settings({ title: 'New' }));
  assert.equal(store.snapshot().detail?.thread.title, 'New');
  assert.equal(await store.cancel(randomUUID()), false);
  assert(await store.cancel(active.id));
  assert.equal(store.snapshot().detail?.messages[0]?.status, 'cancelled');
});

test('pending replays keep the exact memory selection', async t => {
  const { store, server, posts } = await fixture(t);
  await store.load();
  server.handle = call => {
    if (call.method === 'POST') throw new Error('offline');
    return undefined;
  };
  const pin = { id: randomUUID(), version: 2 };
  assert.equal(await store.send({question:'Exact selection',memory:{mode:'selected',items:[pin]}}),false);
  pin.version = 3;
  assert.equal(await store.retryPending(),false);
  assert.equal(posts()[0]?.body,posts()[1]?.body);
  assert.equal(JSON.parse(posts()[1]!.body).memory.items[0].version,2);
});

test('manual compaction can exclude long-term memory', async t => {
  const { store, server, posts, accept } = await fixture(t);
  await store.load();
  server.handle = call => call.method==='POST' ? accept(call) : undefined;
  assert.ok(await store.compact({memory:{mode:'off'}}));
  assert.deepEqual(JSON.parse(posts()[0]!.body),{memory:{mode:'off'}});
});
