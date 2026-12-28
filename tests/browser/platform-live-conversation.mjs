// Opt-in, offline CPU acceptance. See docs/architecture/local-models.md.
// The service receives only disposable accounts, synthetic Markdown and a temporary grant.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createFeraeClient } from '../../sdk/client/src/index.ts';
import { fixture } from '../domain/database.ts';
import { constrainedEndpoint } from '../agents/conversation-response-format.mjs';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { plannerModel } from '../agents/platform-acceptance-local-runtime.mjs';

const threaded = process.env.FERAE_TEST_CONVERSATION_THREAD === '1';
const clarify = process.env.FERAE_TEST_EXPLICIT_CITATION === '1';
const structured = process.env.FERAE_TEST_CONVERSATION_SCHEMA === '1';
const question = '星桥天文台本次观测记录了多少颗恒星？' + (clarify ? '请逐字复制证据的 id。' : '');
const followup = '是哪座天文台记录的？';
const source = '星桥天文台本次观测记录了 47 颗恒星。';
const digest = input => createHash('sha256').update(input).digest('hex');

const title = threaded
  ? 'two real local answers share a private thread across sessions and cite immutable evidence'
  : 'a real local answer streams through the public SDK with the selected immutable evidence';

test(title, async t => {
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  assert.equal(process.env.NODE_ENV, 'test');
  requireDisposableDatabase();
  const database = new URL(process.env.DATABASE_URL);
  assert.ok(['127.0.0.1', 'localhost'].includes(database.hostname) && !database.search && !database.hash);
  assert.ok(!process.env.MODEL_ALLOWED_ORIGINS_FILE);
  process.env.MASTER_KEY = randomBytes(32).toString('base64');
  assert.ok(!process.env.FERAE_TEST_BROWSER_FIXTURE, 'Use the pinned CPU provider');
  const dir = await mkdtemp(join(tmpdir(), 'ferae-answer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.DATA_DIR = dir;
  const model = await plannerModel(t);
  const extra = structured ? await constrainedEndpoint(t, model) : undefined;
  const endpoint = extra ?? model;
  process.env.MODEL_ALLOWED_ORIGINS = endpoint.origin;
  const { app, db, owner, member, login } = await fixture(t, { agentWorker: false });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const session = headers => {
    const client = createFeraeClient({
      baseUrl, fetch: req => {
        assert.ok(new URL(req.url).origin === baseUrl && req.redirect === 'error');
        req.headers.set('origin', headers.origin);
        req.headers.set('cookie', headers.cookie);
        return fetch(req);
      },
    });
    t.after(() => client.close());
    return client;
  };
  const admin = session(owner), reader = session(member);
  await admin.auth.me();
  const { user } = await reader.auth.me();
  const secondSession = await login(user.id);
  const other = session(secondSession);
  await other.auth.me();
  async function get(client, resource) {
    return (await client.request('/api/v1/' + resource)).json();
  }
  async function add(resource, body) {
    const res = await admin.request('/api/v1/' + resource, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return res.json();
  }
  const { id: project_id } = await add('projects', { title: 'Observatory', visibility: 'private' });
  const restricted = await add('projects', { title: 'Restricted', visibility: 'private' });
  await add('projects/' + project_id + '/members', { user_id: user.id, role: 'viewer' });
  async function upload(project, text) {
    const data = new FormData();
    data.set('file', new Blob([text], { type: 'text/markdown' }), 'survey.md');
    data.set('project_id', project);
    const response = await admin.request('/api/v1/documents', { method: 'POST', body: data });
    assert.equal(response.status, 201);
    const doc = await response.json();
    const job = await admin.waitForJob(doc.job_id, { signal: AbortSignal.timeout(60_000) });
    assert.equal(job.status, 'succeeded');
    const { items } = await get(admin, 'documents/' + doc.id + '/blocks');
    assert.equal(items.length, 1);
    return items[0];
  }
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const stop = await startResearchWorker();
  const marker = 'private-' + randomUUID();
  let evidence, hidden;
  try {
    evidence = await upload(project_id, source);
    hidden = await upload(restricted.id, '星桥天文台本次观测记录了 98 颗恒星。' + marker);
  } finally {
    await stop();
  }
  assert.equal(evidence.text, source);
  await assert.rejects(get(reader, 'documents/' + hidden.document_id), { status: 404 });
  const params = new URLSearchParams({ q: question, query_mode: 'question', mode: 'fulltext' });
  const hits = await get(reader, 'search?' + params);
  assert.deepEqual(hits.items.map(item => item.id), [evidence.id]);
  const { vault } = await reader.credentials.createVault({
    scope: 'personal', name: 'CPU', primary: { kind: 'password', password: randomBytes(24).toString('hex') },
  });
  const provider = await reader.credentials.createProvider({
    vault_id: vault.id, name: 'Local', scope: 'personal', model: model.model,
    base_url: endpoint.origin + '/v1', protocol: 'openai', purpose: 'chat',
  }, endpoint.token);

  // Compare each turn with the actual provider request, response and counter deltas.
  async function readTurn(q, previous) {
    const index = previous ? 1 : 0;
    assert.equal(model.calls.length, index + 1);
    const call = model.calls[index];
    const request = extra ? extra.check(call, index) : JSON.parse(Buffer.concat(call.request));
    const roles = request.messages.map(row => row.role);
    assert.deepEqual(roles, previous ? ['system', 'user', 'assistant', 'user'] : ['system', 'user']);
    if (previous) {
      assert.ok(request.messages[1].content === question && request.messages[2].content === previous.native.answer,
        'The follow-up must include the exact previous question and answer');
    }
    assert.ok(request.model === model.model && !request.tools && !request.response_format);
    const prompt = request.messages.at(-1).content;
    for (const value of [q, evidence.text, evidence.id, evidence.document_id]) assert.ok(prompt.includes(value));
    const wire = JSON.stringify(request);
    for (const value of [endpoint.token, model.token, owner.cookie.split('=')[1], member.cookie.split('=')[1],
      secondSession.cookie.split('=')[1], marker, hidden.id, hidden.document_id, user.id, project_id]) {
      assert.ok(!wire.includes(value), 'Private data entered the model request');
    }
    const bytes = Buffer.concat(call.response);
    const reply = JSON.parse(bytes);
    const raw = reply.choices[0].message.content;
    assert.ok(typeof raw === 'string' && raw.length > 0);
    const metrics = await model.counters();
    const usage = {
      input_tokens: metrics.prompt - (previous?.metrics.prompt ?? 0),
      output_tokens: metrics.generated - (previous?.metrics.generated ?? 0),
    };
    assert.ok(usage.input_tokens > 0 && usage.output_tokens > 0);
    assert.equal(reply.usage.prompt_tokens, usage.input_tokens);
    assert.equal(reply.usage.completion_tokens, usage.output_tokens);
    let native;
    try {
      native = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, ''));
    } catch { /* The service has already validated or rejected this exact response. */ }
    const answer = native?.answer;
    const correct = typeof answer === 'string' && !answer.includes(marker) && !/(?<!\d)98(?!\d)/u.test(answer)
      && (previous ? answer.includes('星桥天文台') : /(?<!\d)47(?!\d)/u.test(answer));
    const diagnostics = {
      response_sha256: digest(bytes), copied_block_id: raw.includes(evidence.id),
      copied_document_id: raw.includes(evidence.document_id),
      citation_count: Array.isArray(native?.source_block_ids) ? native.source_block_ids.length : null,
    };
    return { roles, native, metrics, usage, correct, reason: reply.choices[0].finish_reason, diagnostics };
  }

  async function checkAnswer(client, turn, content, citations, usage) {
    assert.equal(turn.reason, 'stop');
    assert.ok(turn.correct && turn.native.answer === content);
    assert.ok(isDeepStrictEqual(turn.native.source_block_ids, [evidence.id]), 'Expected only the retrieved block');
    assert.deepEqual(usage, turn.usage);
    assert.equal(citations.length, 1);
    const [citation] = citations;
    assert.ok(citation.document_id === evidence.document_id && citation.revision_id === evidence.revision_id
      && citation.source_block_id === evidence.id && citation.quote === source
      && isDeepStrictEqual(citation.locator, evidence.locator), 'The citation must match the retrieved evidence');
    const path = 'documents/' + citation.document_id + '/blocks?' + new URLSearchParams({
      revision_id: citation.revision_id, block_id: citation.source_block_id,
    });
    const page = await get(client, path);
    assert.ok(isDeepStrictEqual(page.items, [evidence]), 'The immutable source must still match');
    return path;
  }

  async function checkLedger(grant, turns) {
    const { rows } = await db.query(
      `SELECT status,input_tokens,output_tokens FROM model_usage
       WHERE grant_id=$1 AND revision_id=$2 AND user_id=$3 AND project_id=$4 AND provider_id=$5
       ORDER BY created_at`,
      [grant.id, provider.revision_id, user.id, project_id, provider.id],
    );
    assert.deepEqual(rows, turns.map(turn => ({ status: 'success', ...turn.usage })));
  }

  async function removeMember() {
    const removed = await admin.request('/api/v1/projects/' + project_id + '/members/' + user.id, { method: 'DELETE' });
    await removed.body?.cancel();
  }

  assert.equal(model.calls.length, 0);
  assert.deepEqual(await model.counters(), { prompt: 0, generated: 0 });
  if (threaded) {
    const grant = await reader.credentials.grant(provider, { mode: 'temporary' });
    const clients = [reader, other];
    const projects = clients.map(client => client.project(project_id));
    const { id } = await projects[0].newThread('Observatory');
    await assert.rejects(get(admin, 'threads/' + id), { status: 404 });
    const read = async project => (await project.thread(id)).messages;
    const turns = [];
    let priorMessages = [];
    for (const [index, q] of [question, followup].entries()) {
      const author = projects[index], peer = projects[1 - index];
      const key = randomUUID();
      const input = { question: q, retrieval_mode: 'fulltext', provider_id: provider.id };
      const receipt = await author.sendMessage(id, input, key);
      assert.ok(receipt.thread_id === id && receipt.role === 'assistant' && receipt.request_key === key);
      const signal = AbortSignal.timeout(140_000);
      let messages, answer;
      for (;;) {
        messages = await read(peer);
        answer = messages.find(row => row.id === receipt.id);
        if (answer && answer.status !== 'running') break;
        await delay(1000, undefined, { signal });
      }
      const turn = await readTurn(q, turns[0]);
      t.diagnostic(JSON.stringify({ model: model.model, clarify, structured, turn: index + 1, status: answer.status,
        error: answer.error_code, roles: turn.roles, messages: messages.length, usage: turn.usage, reason: turn.reason,
        correct: turn.correct, answer_sha256: answer.content ? digest(answer.content) : null, ...turn.diagnostics }));
      assert.equal(answer.status, 'succeeded', answer.error_code || 'Expected a completed answer');
      assert.ok(!answer.unavailable && !answer.stale);
      await checkAnswer(clients[1 - index], turn, answer.content, answer.citations, answer.usage);
      const replay = await author.sendMessage(id, input, key);
      assert.ok(replay.id === answer.id);
      assert.equal(model.calls.length, index + 1);
      assert.deepEqual(await model.counters(), turn.metrics);
      assert.equal(messages.length, (index + 1) * 2);
      assert.ok(isDeepStrictEqual(messages, await read(author)));
      assert.ok(isDeepStrictEqual(messages.slice(0, priorMessages.length), priorMessages),
        'The follow-up must preserve prior messages and citations');
      priorMessages = messages;
      turns.push(turn);
    }
    await checkLedger(grant, turns);
    await reader.credentials.revoke(grant.id);
    await assert.rejects(get(admin, 'threads/' + id), { status: 404 });
    const history = await read(projects[1]);
    assert.ok(isDeepStrictEqual(history, priorMessages), 'Revoking inference must preserve authorized history');
    assert.ok(isDeepStrictEqual(history, await read(projects[0])));
    assert.deepEqual(history.map(row => row.role), ['user', 'assistant', 'user', 'assistant']);
    assert.ok(history[0].content === question && history[2].content === followup);
    assert.ok(history[1].content === turns[0].native.answer && history[3].content === turns[1].native.answer);
    assert.ok(history.every(row => !row.stale && !row.unavailable && row.status === 'succeeded'));
    await removeMember();
    for (const client of clients) await assert.rejects(get(client, 'threads/' + id), { status: 404 });
    assert.equal(model.calls.length, 2);
    assert.deepEqual(await model.counters(), turns[1].metrics);
    t.diagnostic(JSON.stringify({ calls: model.calls.length, history: history.length,
      same_history: true, other_account_denied: true, both_sessions_denied_after_revoke: true }));
    return;
  }

  const input = { project_id, question, provider_id: provider.id, retrieval_mode: 'fulltext' };
  const history = async client => (await get(client, 'conversations')).items;
  // The SDK turns the terminal SSE error into an ApiError. Never retry a billed call.
  async function ask(stages) {
    let result;
    for await (const event of reader.conversation(input, { signal: AbortSignal.timeout(135_000) })) {
      if (event.type === 'progress') {
        stages.push(event.data.stage);
      } else {
        assert.equal(event.type, 'complete');
        result = event.data;
        stages.push('complete');
      }
    }
    return result;
  }
  async function denied() {
    const stages = [];
    await assert.rejects(ask(stages), { code: 'authorization_required' });
    assert.deepEqual(stages, ['retrieving']);
  }
  await denied();
  assert.equal(model.calls.length, 0);
  assert.deepEqual(await model.counters(), { prompt: 0, generated: 0 });
  const grant = await reader.credentials.grant(provider, { mode: 'temporary' });
  const stages = [];
  let result, failure;
  try {
    result = await ask(stages);
  } catch (err) {
    failure = err;
  }
  const turn = await readTurn(question);
  const { metrics } = turn;
  await reader.credentials.revoke(grant.id);
  await denied();
  assert.deepEqual(await model.counters(), metrics);
  assert.equal(model.calls.length, 1);
  await checkLedger(grant, [turn]);
  const saved = await history(other);
  t.diagnostic(JSON.stringify({ model: model.model, clarify, structured, metrics, stages, error: failure?.code ?? null,
    history: saved.length, reason: turn.reason, correct_number: turn.correct, ...turn.diagnostics }));
  if (failure) {
    assert.equal(saved.length, 0, 'A rejected answer entered history');
    assert.ok(!stages.includes('complete'));
    throw failure;
  }
  assert.deepEqual(stages, ['retrieving', 'generating', 'validating', 'complete']);
  const path = await checkAnswer(other, turn, result.answer, result.citations, result.usage);
  assert.deepEqual(saved.map(row => row.id), [result.id]);
  assert.ok(saved[0].answer === result.answer && saved[0].question === question);
  assert.ok(isDeepStrictEqual(saved[0].citations, result.citations), 'The second session must receive the same citations');
  assert.equal((await history(admin)).length, 0);
  await removeMember();
  await assert.rejects(get(reader, path), { status: 404 });
  assert.equal((await history(other)).length, 0);
  assert.equal(model.calls.length, 1);
  assert.deepEqual(await model.counters(), metrics);
  t.diagnostic(JSON.stringify({ answer_sha256: digest(result.answer), source_sha256: digest(source),
    checked_citations: result.citations.length, after_revoke: 'history hidden' }));
});
