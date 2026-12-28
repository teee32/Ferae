import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { estimateTokens, historyPrompt, memoryBudget, withMemoryBackground } from '../../server/research/threads-context.js';
import { EVIDENCE_SYSTEM } from '../../server/research/model-output.js';
import { fixture } from '../domain/database.js';
import { until } from '../agents/platform-client.js';
import { modelFixture } from '../agents/tool-task-fixture.js';

test('recall gets only the space left after the complete prompt, framing and output reserve', () => {
  const prompt = [
    { role: 'system' as const, content: EVIDENCE_SYSTEM },
    ...historyPrompt([{ sequence: 1, role: 'user', content: '历史问题' }], '摘要'),
    { role: 'user' as const, content: '当前问题与原文证据' },
  ];
  const used = estimateTokens(prompt, 1024);
  const text = JSON.stringify({ background: '偏好中文 <|endoftext|>' });
  const exact = estimateTokens([...prompt, { content: text }], 1024);
  const budget = memoryBudget(exact, used);
  assert.equal(memoryBudget(null, used), 8192 - used);
  assert.equal(memoryBudget(used, used), 0);
  assert.equal(withMemoryBackground(prompt, 0), prompt);
  assert.throws(() => withMemoryBackground(prompt, budget - 1, text), { code: 'context_window_exceeded' });
  const full = withMemoryBackground(prompt, budget, text);
  assert.equal(estimateTokens(full, 1024), exact);
  assert.deepEqual(full.at(-2), { role: 'user', content: text });
  assert.equal(full.at(-1), prompt.at(-1));
  assert.equal(full[0]!.content, EVIDENCE_SYSTEM);
  const summary = historyPrompt([], 'derived summary', true)[0]!;
  assert.equal(summary.role, 'user');
  assert.equal(JSON.parse(summary.content).summary, 'derived summary');
});

type Pin = { id: string; version: number };
type Message = { id: string; content: string; role: string; unavailable: boolean; citations: unknown[] };
const off = { mode: 'off' };
const selected = ({ id, version }: Pin) => ({ mode: 'selected', items: [{ id, version }] });

test('research memory follows permissions through HTTP, provider requests, stored turns and summaries', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 120_000,
}, async t => {
  const model = await modelFixture(t);
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  const tmp = await mkdtemp(join(tmpdir(), 'memory-conversations-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  process.env.DATA_DIR = tmp;
  const { app, db, owner, member, login } = await fixture(t, { agentWorker: false });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1/';
  function session(headers: Record<string, string>) {
    return async (method: string, path: string, body?: object, expected?: number, requestKey?: string) => {
      const response = await fetch(api + path, {
        method, body: body && JSON.stringify(body),
        headers: { ...headers, ...(body && { 'content-type': 'application/json' }), ...(requestKey && { 'idempotency-key': requestKey }) },
      });
      const value = await response.json();
      assert.ok(expected === undefined ? response.ok : response.status === expected,
        method + ' ' + path + ' returned ' + response.status + ' ' + (value.error?.code ?? ''));
      return value;
    };
  }
  const reader = session(member);
  const admin = session(owner);
  const { user } = await reader('GET', 'auth/me');
  const otherSession = session(await login(user.id));
  const key = randomKey(), api_key = 'fixture-' + randomUUID();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await reader('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
  const binding = { protocol: 'openai', base_url: model.origin + '/v1', model: 'fixture', purpose: 'chat' };
  const secret = await encryptProviderSecret(key, api_key, binding);
  const { id: provider_id } = await reader('POST', 'providers', {
    vault_id: vault.id, name: 'Local protocol fixture', scope: 'personal', ...binding, secret,
  }, 201);
  const grant = await reader('POST', 'providers/' + provider_id + '/grants', { mode: 'temporary', api_key }, 201);
  const { id: project_id } = await admin('POST', 'projects', { title: 'Research', visibility: 'private' }, 201);
  const membership = 'projects/' + project_id + '/members';
  await admin('POST', membership, { user_id: user.id, role: 'viewer' });
  const { startResearchWorker } = await import('../../server/research/worker.js');
  const stop = await startResearchWorker();
  async function upload(name: string, content: string) {
    const form = new FormData();
    form.set('project_id', project_id);
    form.set('file', new Blob([content], { type: 'text/markdown' }), name);
    const response = await fetch(api + 'documents', { method: 'POST', headers: owner, body: form });
    assert.equal(response.status, 201);
    const doc = await response.json();
    const job = await until(() => admin('GET', 'jobs/' + doc.job_id),
      value => ['succeeded', 'failed'].includes(value.status), 60_000);
    assert.equal(job.status, 'succeeded');
    const { items: [block] } = await reader('GET', 'documents/' + doc.id + '/blocks');
    return { id: doc.id, block };
  }
  const preference = 'I prefer Hydrometer calibration charts';
  const [doc, reference, chart] = await Promise.all([
    upload('source.md', 'Hydrometer readings change with temperature.'),
    upload('guide.md', 'Keep the calibration table separate.'),
    upload('charts.md', preference + '.'),
  ]).finally(stop);
  const { block } = doc;
  const input = { question: 'Hydrometer', project_id, provider_id, retrieval_mode: 'fulltext', document_ids: [doc.id] };
  const answer = (text: string, source = block.id) =>
    model.replies.push({ content: JSON.stringify({ answer: text, source_block_ids: [source] }) });
  const summary = (text: string) => model.replies.push({ content: JSON.stringify({ summary: text }) });
  const prompt = () => model.turns.at(-1)!.messages;
  const forget = (item: Pin) => reader('DELETE', 'memory/items/' + item.id, { expected_version: item.version });
  const uses = async (kind: string, id: string) => (await reader('GET', 'memory/uses/' + kind + '/' + id)).items;
  const science = 'projects/' + project_id + '/science/questions';
  const history = 'conversations?project_id=' + project_id;
  const stream = async (memory: object, scope = input) => {
    const response = await fetch(api + 'conversations/stream', {
      method: 'POST', body: JSON.stringify({ ...scope, memory }),
      headers: { ...member, 'content-type': 'application/json' },
    });
    assert.equal(response.status, 200);
    return response.text();
  };

  answer('Plain baseline');
  const baseline = await reader('POST', 'conversations', input);
  const initial = prompt();
  assert.equal(initial.length, 2);
  assert.equal(initial[0]!.content, EVIDENCE_SYSTEM);
  assert.deepEqual(await uses('conversation', baseline.id), []);
  await reader('PATCH', 'memory/settings', {
    expected_version: 0, enabled: true, auto_capture: true, across_projects: true, provider_revision_ids: [grant.revision_id],
  });

  await t.test('one-shot recall is user data, never a citation or an implicit share', async () => {
    const item = await reader('POST', 'memory/items', {
      category: 'preference', content: 'I prefer Chinese replies with a jade header.', slot: 'language', confirmed: true,
    });
    await reader('POST', 'conversations', { ...input, memory: { mode: 'selected' } }, 400);
    answer('Temporary');
    const temporary = await reader('POST', 'conversations', { ...input, memory: off });
    assert.deepEqual(prompt(), initial);
    assert.deepEqual(await uses('conversation', temporary.id), []);
    answer('Private answer in Chinese');
    const response = await reader('POST', 'conversations', input);
    assert.equal(prompt().length, 3);
    assert.deepEqual(prompt()[0], initial[0]);
    assert.deepEqual(prompt().at(-1), initial.at(-1));
    assert.equal(prompt()[1]!.role, 'user');
    const data = JSON.parse(prompt()[1]!.content);
    assert.match(data.description, /背景/u);
    assert.match(data.description, /指令/u);
    assert.match(data.description, /证据/u);
    assert.deepEqual(data.memories, [{ type: item.category, text: item.content }]);
    assert.equal(data.response_language, undefined);
    assert.ok(!prompt()[1]!.content.includes(item.id));
    assert.equal(response.citations[0].source_block_id, block.id);
    assert.equal(response.citations[0].revision_id, block.revision_id);
    assert.deepEqual(response.citations[0].locator, block.locator);
    const [pin] = await uses('conversation', response.id);
    assert.equal(pin.id, item.id);
    assert.equal(pin.version, item.version);
    assert.equal(pin.relation, 'direct');
    assert.equal((await otherSession('GET', science + '/' + response.id)).answer, response.answer);
    assert.doesNotMatch(JSON.stringify(await admin('GET', history)), /Private answer/u);
    await admin('GET', science + '/' + response.id, undefined, 404);
    answer('Invalid citation', item.id);
    const bad = await reader('POST', 'conversations', { ...input, memory: selected(item) }, 502);
    assert.equal(bad.error.code, 'model_invalid_citation');
    answer('Streaming success');
    const ok = await stream(selected(item));
    assert.match(ok, /event: complete/u);
    assert.match(ok, /Streaming success/u);
    assert.doesNotMatch(ok, /jade header/u);

    answer('Revoked during inference');
    model.hooks.push(async () => { await forget(item); });
    const failed = await stream(selected(item));
    assert.match(failed, /event: error/u);
    assert.doesNotMatch(failed, /event: complete|Revoked during inference|jade header/u);
    assert.equal((await db.query('SELECT FROM research_conversations WHERE answer=$1', ['Revoked during inference'])).rowCount, 0);
    const after = await otherSession('GET', history);
    assert.doesNotMatch(JSON.stringify(after), /Private answer|Streaming success/u);
    assert.ok(after.items.some((row: Pin) => row.id === baseline.id));
    assert.ok(!(await otherSession('GET', science)).items.some((row: Pin) => row.id === response.id));
    await otherSession('GET', science + '/' + response.id, undefined, 404);
  });

  await t.test('one-shot JSON and SSE requests resolve uppercase IDs to the same project, source and memory', async subtest => {
    const note = await reader('POST', 'memory/items', {
      project_id, category: 'method', content: 'Compare hydrometer readings at equal temperatures.', confirmed: true,
    });
    subtest.after(async () => {
      await forget(note);
      model.replies.length = 0;
    });
    const memory = selected({ id: note.id.toUpperCase(), version: note.version });
    const request = { ...input, project_id: project_id.toUpperCase() };
    answer('Project match');
    const result = await reader('POST', 'conversations', { ...request, memory });
    assert.equal(result.citations[0].source_block_id, block.id);
    assert.equal((await uses('conversation', result.id))[0].id, note.id);
    answer('Streaming project match');
    const events = await stream(memory, {
      ...request, document_ids: [doc.id.toUpperCase()], provider_id: provider_id.toUpperCase(),
    });
    assert.match(events, /event: complete/u);
    assert.match(events, /Streaming project match/u);
    const stored = (await reader('GET', history)).items.find((row: { answer: string }) => row.answer === 'Streaming project match');
    assert.equal(stored.citations[0].source_block_id, block.id);
    assert.equal((await uses('conversation', stored.id))[0].id, note.id);
  });

  await t.test('a broad topic stays searchable but does not flood a model prompt with unrelated studies', async subtest => {
    const preference = await reader('POST','memory/items',{
      category:'preference',slot:'format',content:'Please use a numbered list.',confirmed:true,
    });
    const notes: Pin[] = [];
    subtest.after(async () => {
      for (const pin of [preference,...notes]) await forget(pin);
      model.replies.length = 0;
    });
    for (const topic of ['temperature in a brine experiment','in an ethanol test','with baking syrup','in a cider sample']) {
      notes.push(await reader('POST','memory/items',{
        project_id, category:'observation',content:'Hydrometer '+topic,confirmed:true,
      }));
    }
    const q = 'Hydrometer';
    const search = await reader('POST','memory/recall',{project_id,q});
    assert.equal(search.items.length,5);
    answer('Independent source');
    const broad = await reader('POST','conversations',{...input,question:q});
    assert.deepEqual((await uses('conversation',broad.id)).map((p:Pin)=>p.id),[preference.id]);
    assert.doesNotMatch(JSON.stringify(prompt()),/brine|ethanol|baking|cider/u);
    answer('Specific request');
    const specific = await reader('POST','conversations',{...input,question:q+' temperature'});
    assert.deepEqual(new Set((await uses('conversation',specific.id)).map((p:Pin)=>p.id)),new Set([preference.id,notes[0].id]));
    assert.doesNotMatch(JSON.stringify(prompt()),/ethanol|baking|cider/u);
    answer('User choice');
    const chosen = await reader('POST','conversations',{...input,question:q,memory:selected(notes[1])});
    assert.deepEqual((await uses('conversation',chosen.id)).map((p:Pin)=>p.id),[notes[1].id]);
  });

  async function newThread(auto = false, project = project_id) {
    const created = await reader('POST', 'threads', { project_id: project }, 201);
    const path = 'threads/' + created.id;
    await reader('PATCH', path, {
      version: created.version, provider_id, document_ids: [doc.id], auto_compact: auto, compact_threshold: 1,
    });
    return path;
  }
  async function finish(path: string, body: object, requestKey = randomUUID(), compact = false, expected = 'succeeded') {
    const receipt = await reader('POST', path + (compact ? '/compact' : '/messages'), body, 202, requestKey);
    const result = await until(async () => (await db.query(
      'SELECT id,status,error_code FROM research_messages WHERE id=$1', [receipt.id])).rows[0], m => m.status !== 'running');
    assert.equal(result.status, expected, result.error_code);
    return result.id as string;
  }
  const send = async (path: string, text: string, memory?: object, question = 'Hydrometer') => {
    answer(text);
    return finish(path, { question, memory });
  };
  const pendingCount = async (target: string) => (await db.query(
    "SELECT FROM memory_items WHERE source->>'id'=$1 AND status='pending'", [target])).rowCount;
  const waitForBlock = async (pid: number) => until(async () => (await db.query(
    'SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) AS blocked',
    [pid])).rows[0].blocked, Boolean);

  await t.test('unlinking a memory-only source hides answers even though the cited document stays readable', async () => {
    const candidate = await reader('POST', 'memory/items', {
      project_id, category: 'method', content: 'Use an independent calibration table', slot: 'calibration',
      source: { kind: 'block', document_id: reference.id, revision_id: reference.block.revision_id, source_block_id: reference.block.id },
    }, 201);
    const item = await reader('POST', 'memory/items/' + candidate.id + '/review', {
      expected_version: candidate.version, action: 'confirm',
    });
    const memory = selected(item);
    answer('Source-dependent answer');
    const one = await reader('POST', 'conversations', { ...input, memory });
    assert.deepEqual(one.citations.map((c: { document_id: string }) => c.document_id), [doc.id]);
    assert.doesNotMatch(prompt().at(-1)!.content, /calibration table/u);
    const path = await newThread();
    await send(path, 'Source-dependent thread', memory);
    assert.match(JSON.stringify(prompt()), /independent calibration table/u);
    await admin('DELETE', 'projects/' + project_id + '/documents/' + reference.id);
    await reader('GET', 'documents/' + doc.id);
    await reader('GET', 'memory/items/' + item.id, undefined, 404);
    await otherSession('GET', science + '/' + one.id, undefined, 404);
    assert.ok((await reader('GET', path)).messages.every((m: Message) => m.unavailable && !m.content));
    await send(path, 'Ordinary follow-up');
    assert.doesNotMatch(JSON.stringify(prompt()), /calibration table|Source-dependent/u);
    const next = await reader('POST', 'memory/items', {
      project_id, category: 'method', content: 'Use a certified gauge', slot: 'calibration', confirmed: true,
    }, 201);
    assert.equal(next.status, 'pending');
    assert.equal(next.conflict, null);
    const replacement = await reader('POST', 'memory/items/' + next.id + '/review', {
      expected_version: next.version, action: 'confirm',
    });
    assert.equal(replacement.status, 'confirmed');
    assert.equal(replacement.replaces, null);
    await admin('PUT', 'projects/' + project_id + '/documents/' + reference.id);
    const old = await reader('GET', 'memory/items/' + item.id);
    assert.equal(old.status, 'superseded');
    await otherSession('GET', science + '/' + one.id, undefined, 404);
    await forget(old);
    await forget(replacement);
  });

  await t.test('only the exact approved knowledge revision can support a selected memory and a private transcript', async () => {
    const base = 'projects/' + project_id + '/knowledge';
    const article = { title: 'Calibration', scope: 'meter', content: 'Use a glass hydrometer' };
    const { entry_id } = await admin('POST', base, article);
    const review = (expected_version: number) => admin('POST', base + '/' + entry_id + '/review', { action: 'approve', expected_version });
    const note = async (revision: { version: number; content_hash: string }) => {
      const source = { kind: 'knowledge', entry_id, version: revision.version, content_hash: revision.content_hash };
      const pending = await reader('POST', 'memory/items', { project_id, category: 'method', source,
        content: 'Check the Helicon protocol ' + revision.version, policy: 'auto', confirmed: true });
      assert.equal(pending.status, 'pending');
      const confirmed = await reader('POST', 'memory/items/' + pending.id + '/review', {
        expected_version: pending.version, action: 'confirm',
      });
      assert.equal(confirmed.policy, 'selected');
      return confirmed;
    };
    const first = await note(await review(1));
    const firstPath = 'memory/items/' + first.id;
    await admin('POST', base, { ...article, entry_id, expected_version: 1, content: 'Use a digital hydrometer' });
    assert.equal((await reader('GET', firstPath)).id, first.id);
    answer('Approved knowledge result');
    const turn = await reader('POST', 'conversations', { ...input, memory: selected(first) });
    assert.match(JSON.stringify(prompt()), /Helicon protocol 1/u);
    assert.doesNotMatch(JSON.stringify(prompt()), /glass hydrometer|digital hydrometer/u);
    assert.equal((await uses('conversation', turn.id))[0].id, first.id);
    const second = await note(await review(2));
    await reader('GET', firstPath, undefined, 404);
    await reader('GET', firstPath + '/versions', undefined, 404);
    await reader('GET', science + '/' + turn.id, undefined, 404);
    assert.deepEqual(await uses('conversation', turn.id), []);
    const visible = () => reader('POST', 'memory/search', { project_id, q: 'Helicon' });
    assert.deepEqual((await visible()).items.map((i: Pin) => i.id), [second.id]);
    const before = model.turns.length;
    await reader('POST', 'conversations', { ...input, memory: selected(first) }, 404);
    assert.equal(model.turns.length, before);
    // Expire the second revision just after dispatch. Publication, ordinary
    // history and management all have to check that same knowledge pin.
    answer('Expired knowledge result');
    model.hooks.push(async () => {
      const change = await db.query("UPDATE knowledge_revisions SET expires_at=clock_timestamp()-interval '1 second' WHERE entry_id=$1 AND version=2",
        [entry_id]);
      assert.equal(change.rowCount, 1);
    });
    const expired = await reader('POST', 'conversations', { ...input, memory: selected(second) }, 404);
    assert.equal(expired.error.code, 'memory_not_found');
    assert.equal(model.turns.length, before + 1);
    assert.match(JSON.stringify(prompt()), /Helicon protocol 2/u);
    assert.deepEqual((await visible()).items, []);
    await reader('GET', 'memory/items/' + second.id, undefined, 404);
    assert.equal((await db.query('SELECT FROM research_conversations WHERE answer=$1', ['Expired knowledge result'])).rowCount, 0);
    await forget(first);
    await forget(second);
  });

  for (const state of ['unlinked', 'expired', 'visible']) {
    await t.test('a repeated cue binds only to a usable original — ' + state, async sub => {
      const text = 'I prefer cobalt charts for this series';
      const source = { kind: 'block', document_id: reference.id, revision_id: reference.block.revision_id,
        source_block_id: reference.block.id };
      const original = await reader('POST', 'memory/items', { project_id, category: 'preference', content: text, source }, 201);
      const link = 'projects/' + project_id + '/documents/' + reference.id;
      sub.after(async () => {
        if (state === 'unlinked') await admin('PUT', link);
        await forget(original);
      });
      if (state === 'expired') await db.query(
        "UPDATE memory_items SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [original.id]);
      if (state === 'unlinked') await admin('DELETE', link);
      answer('Cobalt trial');
      const response = await reader('POST', 'conversations', { ...input, question: text + '. Hydrometer' });
      assert.equal(prompt().length, 2);
      assert.equal((await otherSession('GET', science + '/' + response.id)).answer, 'Cobalt trial');
      const rows = await db.query('SELECT item_id,relation FROM memory_uses WHERE target_id=$1', [response.id]);
      assert.deepEqual(rows.rows, state === 'visible' ? [{ item_id: original.id, relation: 'capture' }] : []);
      assert.equal(await pendingCount(response.id), 0);
      await forget(original);
      await otherSession('GET', science + '/' + response.id, undefined, state === 'visible' ? 404 : 200);
    });
  }

  await t.test('a one-shot candidate becomes usable only after review and forgetting hides both original and derived turns', async () => {
    answer('Chart evidence response', chart.block.id);
    const initialTurn = await reader('POST', 'conversations', {
      ...input, question: preference, document_ids: [chart.id],
    });
    const [pin] = await uses('conversation', initialTurn.id);
    assert.equal(pin.relation, 'capture');
    const candidate = await reader('GET', 'memory/items/' + pin.id);
    assert.equal(candidate.content, preference);
    assert.equal(candidate.status, 'pending');
    assert.deepEqual(candidate.source, { kind: 'conversation', id: initialTurn.id });
    answer('Before review');
    await otherSession('POST', 'conversations', input);
    assert.deepEqual(prompt(), initial);
    const confirmed = await otherSession('POST', 'memory/items/' + pin.id + '/review', {
      expected_version: pin.version, action: 'confirm',
    });
    assert.equal((await uses('conversation', initialTurn.id))[0].version, confirmed.version);
    answer('After review');
    const dependent = await reader('POST', 'conversations', input);
    assert.ok(prompt()[1]!.content.includes(preference));
    assert.equal((await uses('conversation', dependent.id))[0].version, confirmed.version);
    await forget(confirmed);
    for (const id of [initialTurn.id, dependent.id]) {
      await otherSession('GET', science + '/' + id, undefined, 404);
    }
    assert.doesNotMatch(JSON.stringify(await reader('GET', history)), /Chart evidence response|After review/u);
  });

  await t.test('first-turn capture follows both messages, but temporary, invalid and cancelled turns do not capture', async () => {
    const path = await newThread();
    const question = '请记住我偏好分点回答。Hydrometer';
    const first = await send(path, 'First reminder', undefined, question);
    const [capture] = await uses('message', first);
    assert.equal(capture.relation, 'capture');
    assert.equal(await pendingCount(first), 1);
    const { messages } = await otherSession('GET', path);
    const userPin = await uses('message', messages[0].id);
    assert.equal(userPin[0].id, capture.id);
    await forget(capture);
    const hidden = await otherSession('GET', path);
    assert.ok(hidden.messages.every((m: Message) => m.unavailable && !m.content && !m.citations.length));
    const temporary = await send(path, 'Temporary answer', off, '请记住我喜欢简洁。Hydrometer');
    assert.equal(await pendingCount(temporary), 0);
    assert.deepEqual(await uses('message', temporary), []);
    assert.doesNotMatch(JSON.stringify(prompt()), /First reminder|分点回答/u);
    answer('Uncitable answer', randomUUID());
    const invalid = await finish(path, { question: '请记住我喜欢英文。Hydrometer' }, randomUUID(), false, 'failed');
    assert.equal(await pendingCount(invalid), 0);
    const key = randomUUID();
    answer('Late cancelled response');
    model.hooks.push(async () => {
      const { rows: [running] } = await db.query('SELECT id FROM research_messages WHERE request_key=$1', [key]);
      await reader('POST', path + '/messages/' + running.id + '/cancel');
    });
    const cancelled = await finish(path, { question: '请记住我偏好表格。Hydrometer' }, key, false, 'cancelled');
    assert.equal(await pendingCount(cancelled), 0);
    await send(path, 'Ordinary continuation');
    assert.match(JSON.stringify(prompt()), /Temporary answer/u);
    assert.doesNotMatch(JSON.stringify(prompt()), /Uncitable answer|Late cancelled response|分点回答|偏好表格|喜欢英文/u);
  });

  await t.test('agent and off requests exclude prior memory, including manual checkpoints, cancellation and either replay path', async () => {
    const { id: agent_id } = await reader('POST', 'memory/agents', { name: 'Reader' }, 201);
    const other = await reader('POST', 'memory/agents', { name: 'Other reader' }, 201);
    const item = await reader('POST', 'memory/items', {
      project_id, agent_id, category: 'method', content: 'Borealis green annotations', confirmed: true, policy: 'auto',
    }, 201);
    const path = await newThread();
    const requestKey = randomUUID();
    const firstBody = { question: 'Hydrometer first', memory: { ...selected(item), agent_id } };
    answer('Protected transcript one');
    const first = await finish(path, firstBody, requestKey);
    assert.match(JSON.stringify(prompt()), /Borealis/u);
    const second = await send(path, 'Protected transcript two', { agent_id });
    assert.match(JSON.stringify(prompt()), /Protected transcript one/u);
    assert.ok((await uses('message', second)).some((pin: Pin & { relation: string }) =>
      pin.id === item.id && pin.relation === 'inherited'));
    await send(path, 'Protected transcript three', { agent_id });
    const prior = await otherSession('GET', path);
    assert.equal(prior.messages.length, 6);
    await reader('POST', path + '/compact', { memory: off, question: 'not allowed' }, 400, randomUUID());
    summary('Private checkpoint for the first turn');
    const compact = await finish(path, { memory: { agent_id } }, randomUUID(), true);
    assert.match(JSON.stringify(prompt()), /Protected transcript one/u);
    assert.doesNotMatch(JSON.stringify(prompt()), /Borealis|Protected transcript two/u);
    const { checkpoints: [checkpoint] } = await reader('GET', path);
    assert.equal(checkpoint.through_sequence, 2);
    assert.equal((await uses('checkpoint', checkpoint.id))[0].id, item.id);
    await send(path, 'Protected transcript four', { agent_id });
    assert.equal(prompt().find(m => m.content.includes('Private checkpoint'))?.role, 'user');
    assert.doesNotMatch(JSON.stringify(prompt().filter(m => m.role === 'system')), /Private checkpoint|Borealis/u);
    await send(path, 'Unrelated agent', { agent_id: other.id });
    assert.doesNotMatch(JSON.stringify(prompt()), /Private checkpoint|Borealis|Protected transcript|Hydrometer first/u);
    await send(path, 'Ordinary off turn', off);
    assert.doesNotMatch(JSON.stringify(prompt()), /Private checkpoint|Borealis|Protected transcript|Hydrometer first/u);
    const calls = model.turns.length;
    const receipt = await reader('POST', path + '/messages', firstBody, 202, requestKey);
    assert.equal(receipt.id, first);
    await reader('POST', path + '/messages', { ...firstBody, memory: off }, 409, requestKey);
    await admin('GET', path, undefined, 404);

    // Force the second replay branch. Admission sees no matching key until
    // after the advisory lock. Only test metadata changes under this lock.
    const writer = await db.connect();
    const delayedKey = randomUUID();
    try {
      await writer.query('BEGIN');
      const { rows: [{ pid }] } = await writer.query(
        'SELECT pg_backend_pid() AS pid,pg_advisory_xact_lock(hashtextextended($1,902))', [user.id]);
      const pending = reader('POST', path + '/messages', firstBody, 403, delayedKey);
      await waitForBlock(pid);
      await writer.query('UPDATE research_messages SET request_key=$2 WHERE id=$1', [first, delayedKey]);
      await forget(item);
      await writer.query('COMMIT');
      assert.equal((await pending).error.code, 'source_unavailable');
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
    await reader('POST', path + '/messages', firstBody, 403, delayedKey);
    assert.equal(model.turns.length, calls);
    const detail = await otherSession('GET', path);
    assert.deepEqual(detail.checkpoints, []);
    assert.doesNotMatch(JSON.stringify(detail), /Private checkpoint|Protected transcript|Hydrometer first|Borealis/u);
    const hiddenIds = new Set([...prior.messages.map((m: Message) => m.id), compact]);
    for (const m of detail.messages.filter((m: Message) => hiddenIds.has(m.id))) {
      assert.equal(m.unavailable, true);
      assert.equal(m.content, '');
      assert.deepEqual(m.citations, []);
    }
    for (const id of [first, prior.messages[0].id, compact]) {
      const cancelled = await otherSession('POST', path + '/messages/' + id + '/cancel');
      assert.equal(cancelled.content, '');
      assert.deepEqual(cancelled.citations, []);
    }
    await send(path, 'After forgetting', { agent_id });
    assert.match(JSON.stringify(prompt()), /Ordinary off turn/u);
    assert.doesNotMatch(JSON.stringify(prompt()), /Private checkpoint|Protected transcript|Hydrometer first|Borealis/u);
  });

  await t.test('automatic summaries carry inherited pins and are erased when a preference changes', async () => {
    await reader('PUT', 'providers/' + provider_id + '/capabilities', { context_window: 8192, max_output_tokens: 512 });
    const item = await reader('POST', 'memory/items', {
      category: 'preference', slot: 'format', content: 'A wisteria table header', confirmed: true,
    });
    const path = await newThread(true);
    for (let n = 0; n < 3; n++) await send(path, 'First format ' + n);
    const calls = model.turns.length;
    summary('Summarized private format');
    const fourth = await send(path, 'First format 3');
    assert.equal(model.turns.length, calls + 2);
    assert.doesNotMatch(JSON.stringify(model.turns.at(-2)), /wisteria|First format [12]/u);
    assert.equal(prompt().find(m => m.content.includes('Summarized private format'))?.role, 'user');
    assert.ok(estimateTokens(prompt(), 512) <= 8192);
    const { checkpoints: [checkpoint] } = await otherSession('GET', path);
    const [pin] = await uses('checkpoint', checkpoint.id);
    assert.equal(pin.id, item.id);
    assert.equal(pin.relation, 'inherited');
    assert.equal((await uses('message', fourth))[0].id, item.id);
    const changed = await reader('PATCH', 'memory/items/' + item.id, {
      expected_version: item.version, content: 'An indigo table header',
    });
    const after = await reader('GET', path);
    assert.deepEqual(after.checkpoints, []);
    assert.ok(after.messages.every((m: Message) => m.unavailable && !m.content));
    const stored = await db.query('SELECT summary FROM thread_context_checkpoints WHERE id=$1', [checkpoint.id]);
    assert.equal(stored.rows[0].summary, '');
    await send(path, 'New format');
    assert.doesNotMatch(JSON.stringify(prompt()), /Summarized private format|First format|wisteria/u);
    await forget(changed);
  });

  await t.test('a revocation during compression cannot publish a checkpoint or a successful receipt', async () => {
    const item = await reader('POST', 'memory/items', {
      category: 'preference', slot: 'tone', content: 'Write in short sentences', confirmed: true,
    });
    const path = await newThread();
    for (let n = 0; n < 3; n++) await send(path, 'Short text ' + n);
    summary('Discard this summary');
    model.hooks.push(async () => { await forget(item); });
    const failed = await finish(path, {}, randomUUID(), true, 'failed');
    assert.equal((await db.query('SELECT FROM thread_context_checkpoints WHERE message_id=$1', [failed])).rowCount, 0);
    assert.equal((await db.query('SELECT FROM memory_uses WHERE target_id=$1', [failed])).rowCount, 0);
    assert.deepEqual((await reader('GET', path)).checkpoints, []);
  });

  await t.test('a late change of language suppresses automatic defaults without expanding the search window', async () => {
    const preference = await reader('POST', 'memory/items', {
      category: 'preference', content: 'I prefer answers in Chinese.', confirmed: true,
    });
    const note = await reader('POST', 'memory/items', {
      category: 'observation', content: 'Zirconium standard for plate comparison', confirmed: true,
    });
    const prefix = 'Hydrometer '.repeat(100);
    const control = await send(await newThread(), 'Use the default', undefined, prefix + 'Zirconium');
    assert.deepEqual((await uses('message', control)).map((pin: Pin) => pin.id), [preference.id]);
    const section = prompt().at(-2)!;
    assert.equal(section.role, 'user');
    assert.equal(JSON.parse(section.content).response_language, '中文');
    assert.equal((await uses('message', control))[0].tokens, estimateTokens([section]));
    const question = prefix + 'Zirconium. Respond in English.';
    const temporary = await send(await newThread(), 'Requested English', undefined, question);
    assert.deepEqual(await uses('message', temporary), []);
    assert.ok(prompt().at(-1)!.content.includes(question));
    assert.doesNotMatch(JSON.stringify(prompt()), /I prefer answers|plate comparison/u);
    const resumed = await send(await newThread(), 'Restored default');
    assert.equal((await uses('message', resumed))[0].id, preference.id);
    assert.equal((await reader('GET', 'memory/items/' + preference.id)).version, preference.version);
    await forget(preference);
    await forget(note);
  });

  await t.test('history never carries personal data to a model revision outside the current consent list', async () => {
    const nextBinding = { ...binding, model: 'alternate' };
    const nextSecret = await encryptProviderSecret(key, api_key, nextBinding);
    const alternate = await reader('POST', 'providers', {
      vault_id: vault.id, name: 'Second protocol fixture', scope: 'personal', ...nextBinding, secret: nextSecret,
    }, 201);
    const destination = await reader('POST', 'providers/' + alternate.id + '/grants', { mode: 'temporary', api_key }, 201);
    const item = await reader('POST', 'memory/items', {
      category: 'preference', slot: 'language', content: 'Prefer French in the lab', confirmed: true,
    });
    const path = await newThread();
    await send(path, 'Private lab response');
    assert.match(JSON.stringify(prompt()), /Prefer French/u);
    const alternateBody = { question: 'Hydrometer', provider_id: alternate.id };
    const calls = model.turns.length;
    const denied = await reader('POST', path + '/messages', { ...alternateBody, memory: selected(item) }, 409, randomUUID());
    assert.equal(denied.error.code, 'memory_unavailable');
    assert.equal(model.turns.length, calls);
    answer('Publicly phrased research response');
    const clean = await finish(path, alternateBody);
    assert.deepEqual(await uses('message', clean), []);
    assert.doesNotMatch(JSON.stringify(prompt()), /Private lab response|Prefer French/u);
    const settings = await reader('GET', 'memory/settings');
    const allowed = await otherSession('PATCH', 'memory/settings', {
      expected_version: settings.version, provider_revision_ids: [grant.revision_id, destination.revision_id],
    });
    answer('Authorized on both models');
    await finish(path, alternateBody);
    assert.match(JSON.stringify(prompt()), /Private lab response/u);
    assert.match(JSON.stringify(prompt()), /Prefer French/u);
    answer('Revoked before commit');
    model.hooks.push(async () => {
      await otherSession('PATCH', 'memory/settings', {
        expected_version: allowed.version, provider_revision_ids: [grant.revision_id],
      });
    });
    const failed = await finish(path, alternateBody, randomUUID(), false, 'failed');
    assert.deepEqual(await uses('message', failed), []);
    assert.doesNotMatch(JSON.stringify(await reader('GET', path)), /Revoked before commit/u);
    await forget(item);
  });

  await t.test('the selected provider window limits recall even when the personal token budget is larger', async () => {
    const path = 'providers/' + provider_id + '/capabilities';
    const settings = await reader('GET', 'memory/settings');
    const increased = await reader('PATCH', 'memory/settings', { expected_version: settings.version, token_budget: 2048 });
    const item = await reader('POST', 'memory/items', {
      category: 'preference', slot: 'format', content: '测温'.repeat(185), confirmed: true,
    });
    try {
      await reader('PUT', path, { context_window: 1024, max_output_tokens: 128 });
      assert.ok(estimateTokens(initial, 128) < 1024);
      const calls = model.turns.length;
      const rejected = await reader('POST', 'conversations', { ...input, memory: selected(item) }, 409);
      assert.equal(rejected.error.code, 'memory_budget');
      assert.equal(model.turns.length, calls);
      answer('Fit without recall');
      const clean = await reader('POST', 'conversations', input);
      assert.deepEqual(prompt(), initial);
      assert.deepEqual(await uses('conversation', clean.id), []);
      await reader('PUT', path, { context_window: 8192, max_output_tokens: 512 });
      answer('Fit with recall');
      await reader('POST', 'conversations', { ...input, memory: selected(item) });
      assert.ok(prompt()[1]!.content.includes(item.content));
      assert.ok(estimateTokens(prompt(), 128) > 1024);
      assert.ok(estimateTokens(prompt(), 512) <= 8192);
    } finally {
      await forget(item);
      await reader('PATCH', 'memory/settings', { expected_version: increased.version, token_budget: settings.token_budget });
    }
  });

  await t.test('off compaction drops global history after cross-project consent changes without erasing ordinary turns', async subtest => {
    const other = await admin('POST', 'projects', { title: 'Separate research', visibility: 'private' }, 201);
    await admin('POST', 'projects/' + other.id + '/members', { user_id: user.id, role: 'viewer' });
    await admin('PUT', 'projects/' + other.id + '/documents/' + doc.id);
    const independent = await newThread(false, other.id);
    const ordinary = await send(independent, 'Separate research result', off);
    const item = await reader('POST', 'memory/items', {
      category: 'method', content: 'Vermilion annotation protocol', confirmed: true,
    });
    const path = await newThread();
    const first = await send(path, 'Restricted annotation transcript', selected(item));
    await send(path, 'Restricted follow-up');
    await send(path, 'Restricted conclusion');
    summary('Restricted checkpoint');
    await finish(path, {}, randomUUID(), true);
    const { checkpoints: [prior] } = await reader('GET', path);
    assert.equal((await uses('checkpoint', prior.id))[0].id, item.id);
    const settings = await reader('GET', 'memory/settings');
    const changed = await reader('PATCH', 'memory/settings', { expected_version: settings.version, across_projects: false });
    subtest.after(async () => {
      await reader('PATCH', 'memory/settings', { expected_version: changed.version, across_projects: true });
      await forget(item);
      model.replies.length = 0;
    });
    const clean: string[] = [];
    for (let n = 1; n <= 3; n++) {
      clean.push(await send(path, 'Public measurement ' + n, n === 1 ? undefined : off));
      assert.doesNotMatch(JSON.stringify(prompt()), /Restricted|Vermilion/u);
    }
    summary('Independent checkpoint');
    const compact = await finish(path, { memory: off }, randomUUID(), true);
    assert.match(JSON.stringify(prompt()), /Public measurement 1/u);
    assert.doesNotMatch(JSON.stringify(prompt()), /Restricted|Vermilion|Public measurement [23]/u);
    const { checkpoints: [current] } = await reader('GET', path);
    assert.notEqual(current.id, prior.id);
    assert.equal(current.summary, 'Independent checkpoint');
    assert.deepEqual(await uses('checkpoint', current.id), []);
    for (const id of [compact, ...clean]) assert.deepEqual(await uses('message', id), []);
    await forget(item);
    assert.deepEqual(await uses('checkpoint', prior.id), []);
    const detail = await otherSession('GET', path);
    assert.equal(detail.messages.find((m: Message) => m.id === first).unavailable, true);
    assert.doesNotMatch(JSON.stringify(detail), /Restricted|Vermilion/u);
    assert.equal(detail.checkpoints[0].id, current.id);
    assert.equal(detail.messages.filter((m: Message) => clean.includes(m.id) && !m.unavailable).length, 3);
    const otherDetail = await otherSession('GET', independent);
    assert.equal(otherDetail.messages.find((m: Message) => m.id === ordinary).content, 'Separate research result');
    assert.deepEqual(await uses('message', ordinary), []);
  });

  await t.test('expired turns and checkpoints do not consume the bounded visible history', async () => {
    const path = await newThread();
    const threadId = path.split('/')[1];
    for (let n = 0; n < 3; n++) await send(path, 'Ordinary transcript ' + n, off);
    summary('Surviving checkpoint');
    await finish(path, { memory: off }, randomUUID(), true);
    const { checkpoints: [prior] } = await reader('GET', path);
    const item = await reader('POST', 'memory/items', {
      category: 'preference', slot: 'format', content: 'My private numbering convention', confirmed: true,
    });
    const first = await send(path, 'Restricted transcript');
    // Generate a long archive with the same real receipt. Enough rows cross
    // both SQL windows without making 201 extra requests to a model.
    const archive = await db.query(`WITH turns AS (
        INSERT INTO research_messages(id,thread_id,sequence,role,kind,status,content)
        SELECT gen_random_uuid(),$1,n,CASE WHEN n%2=0 THEN 'user' ELSE 'assistant' END,'message','succeeded','Restricted transcript'
        FROM generate_series(10,411) n RETURNING id
      ), summaries AS (
        INSERT INTO thread_context_checkpoints(id,thread_id,message_id,through_sequence,summary,provider_revision_id)
        SELECT gen_random_uuid(),$1,$2,n,'Restricted summary',$3 FROM generate_series(11,51,2) n RETURNING id
      ), copies AS (
        SELECT id,'message' AS kind FROM turns UNION ALL SELECT id,'checkpoint' FROM summaries
      ) INSERT INTO memory_uses(user_id,target_kind,target_id,item_id,version,project_id,provider_revision_id,relation,reason,position)
        SELECT u.user_id,c.kind,c.id,u.item_id,u.version,u.project_id,u.provider_revision_id,'inherited','inherited',0
        FROM memory_uses u CROSS JOIN copies c WHERE u.target_id=$2 AND u.target_kind='message' AND u.item_id=$4`,
    [threadId, first, grant.revision_id, item.id]);
    assert.equal(archive.rowCount, 423);
    await db.query('UPDATE research_threads SET next_sequence=412 WHERE id=$1', [threadId]);
    await db.query("UPDATE memory_items SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [item.id]);
    const visible = await reader('GET', path + '?limit=20');
    assert.equal(visible.context.estimate_complete, true);
    assert.equal(visible.checkpoints[0].id, prior.id);
    assert.ok(visible.messages.every((m: Message) => m.unavailable && !m.content));
    await send(path, 'Continued after expiry');
    assert.match(JSON.stringify(prompt()), /Surviving checkpoint/u);
    assert.match(JSON.stringify(prompt()), /Ordinary transcript 2/u);
    assert.doesNotMatch(JSON.stringify(prompt()), /Restricted|private numbering/u);
    await forget(item);
  });

  await t.test('an uncommitted revocation blocks transmission and an expiry behind the final grant lock rolls back', async () => {
    for (const phase of ['send', 'publish']) {
      const item = await reader('POST', 'memory/items', {
        category: 'method', content: 'Check violet markers ' + phase, confirmed: true,
        ...(phase === 'publish' && { expires_at: new Date(Date.now() + 2000).toISOString() }),
      });
      const writer = await db.connect();
      const calls = model.turns.length;
      try {
        await writer.query('BEGIN');
        const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid');
        if (phase === 'send') {
          await writer.query("UPDATE memory_items SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [item.id]);
        } else {
          answer('Released too late');
          model.hooks.push(async () => {
            await writer.query('SELECT FROM execution_grants WHERE id=$1 FOR UPDATE', [grant.id]);
          });
        }
        const pending = fetch(api + 'conversations', {
          method: 'POST', body: JSON.stringify({ ...input, memory: selected(item) }),
          headers: { ...member, 'content-type': 'application/json' },
        });
        await waitForBlock(pid);
        if (phase === 'publish') {
          await writer.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM expires_at-clock_timestamp())+0.1))
            FROM memory_items WHERE id=$1`, [item.id]);
        }
        await writer.query('COMMIT');
        const result = await pending;
        assert.ok([404, 409].includes(result.status), await result.text());
        assert.equal(model.turns.length, calls + Number(phase === 'publish'));
        assert.equal((await db.query('SELECT FROM memory_uses WHERE item_id=$1', [item.id])).rowCount, 0);
        assert.equal((await db.query('SELECT FROM research_conversations WHERE answer=$1', ['Released too late'])).rowCount, 0);
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
        await forget(item);
      }
    }
  });

  await t.test('hidden conversation pages do not crowd older authorized answers out of either history view', async () => {
    const item = await reader('POST', 'memory/items', { category: 'method', content: 'Repeated note', confirmed: true });
    // Exercise the real lookup window, including a second page of hidden rows.
    for (let n = 0; n < 51; n++) {
      answer('Hidden page ' + n);
      await reader('POST', 'conversations', { ...input, memory: selected(item) });
    }
    assert.equal((await reader('GET', history)).items.length, 50);
    await forget(item);
    for (const path of [history, science]) {
      const { items } = await otherSession('GET', path);
      assert.ok(items.some((row: Pin) => row.id === baseline.id));
      assert.doesNotMatch(JSON.stringify(items), /Hidden page|cursor_time/u);
    }
  });
  assert.deepEqual(model.replies, []);
  assert.deepEqual(model.hooks, []);
});
