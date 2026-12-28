import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';

// Real Fastify, PostgreSQL, Markdown parsing, gateway, worker and SSE. Only
// the remote model is a protocol fixture. It can cite only received evidence.
test('Reading SDK asks, resumes threads and runs a research agent on an explicit old revision', {
  skip: process.env.VIBE_INTEGRATION_TESTS !== '1',
}, async t => {
  const failures: unknown[] = [];
  let calls = 0;
  const model = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      const chunks: Buffer[] = [];
      for await (const bytes of req) chunks.push(bytes);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const last = body.messages.at(-1);
      calls++;
      const askTool = body.tools?.length && last.role !== 'tool';
      const blocks = askTool ? [] : last.role === 'tool' ? JSON.parse(last.content).data.blocks :
        JSON.parse(last.content.slice(last.content.lastIndexOf('证据：') + 3));
      if (!askTool) assert(blocks[0]?.text.includes('Cooling'));
      const message = askTool
        ? { role: 'assistant', content: null, tool_calls: [{
            type: 'function', id: randomUUID(), function: { name: 'library_search', arguments: '{"query":"cooling"}' },
          }] }
        : { role: 'assistant', content: JSON.stringify({ answer: blocks[0].text, source_block_ids: [blocks[0].id] }) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: randomUUID(), model: 'fixture', object: 'chat.completion', created: 1,
        choices: [{ index: 0, message, finish_reason: askTool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
      }));
    } catch (error) {
      failures.push(error);
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const address = model.address();
  assert(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  process.env.MODEL_ALLOWED_ORIGINS = origin;
  process.env.INDEX_ENRICHMENT_ENABLED = 'false';
  t.after(async () => {
    await new Promise<void>((resolve) => model.close(() => resolve()));
    assert.deepEqual(failures, []);
  });

  const { owner, member, app, db, workspace } = await fixture(t);
  const { sealExecutionKey } = await import('../../server/credentials/store.js');
  const { startResearchWorker } = await import('../../server/research/worker.js');
  const api = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
  const reader = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0].id;
  const provider_id = randomUUID(), revision = randomUUID(), vault = randomUUID(), grant = randomUUID();
  await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'SDK','personal')",
    [vault, workspace, reader]);
  await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'SDK','personal')",
    [provider_id, workspace, reader, vault]);
  await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
    VALUES($1,$2,'openai',$3,'fixture','chat','{}')`, [revision, provider_id, origin + '/v1']);
  await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider_id, revision]);
  await db.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key)
    VALUES($1,$2,$3,$4,'full',$5)`, [grant, provider_id, revision, reader, sealExecutionKey(randomUUID(), grant)]);
  const capability = await app.inject({
    method: 'PUT', url: '/api/v1/providers/' + provider_id + '/capabilities', headers: member, payload: { tools: true },
  });
  assert.equal(capability.statusCode, 200, capability.body);

  async function project() {
    const response = await app.inject({
      method: 'POST', url: '/api/v1/projects', headers: owner, payload: { title: 'Cooling', visibility: 'private' },
    });
    assert.equal(response.statusCode, 201, response.body);
    const id: string = response.json().id;
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [id, reader]);
    return id;
  }
  const project_id = await project();
  const sdk = connectReading({ api, project_id, headers: member });
  const other = connectReading({ api, project_id: await project(), headers: member });
  async function upload(text: string, id?: string) {
    const body = new FormData();
    if (!id) body.append('project_id', project_id);
    body.append('file', new File([text], 'blades.md', { type: 'text/markdown' }));
    const response = await fetch(api + '/documents' + (id ? '/' + id + '/revisions' : ''), {
      method: 'POST', headers: owner, body,
    });
    assert.equal(response.status, 201);
    const item = await response.json();
    const signal = AbortSignal.timeout(30000);
    for (;;) {
      const job = await app.inject({ method: 'GET', url: '/api/v1/jobs/' + item.job_id, headers: owner });
      assert.equal(job.statusCode, 200, job.body);
      if (!['queued', 'running'].includes(job.json().status)) {
        assert.equal(job.json().status, 'succeeded', job.body);
        return { document_id: item.id, revision_id: item.revision_id };
      }
      await delay(100, undefined, { signal });
    }
  }
  const stop = await startResearchWorker();
  try {
    const input = await upload('Cooling protects turbine blades.');
    const question = 'cooling';
    const options = { provider_id, document_ids: [input.document_id] };
    const answer = await sdk.ask(question, options);
    const citation = answer.citations[0];
    assert.equal(citation.revision_id, input.revision_id);
    assert.equal(citation.locator.type, 'markdown');
    assert.equal(calls, 1);

    const thread = await sdk.newThread('Follow-up');
    const key = randomUUID();
    const payload = { ...options, question, retrieval_mode: 'fulltext' as const };
    await assert.rejects(sdk.thread(thread.id, 201), { code: 'invalid_limit' });
    await assert.rejects(sdk.sendMessage(thread.id, payload, ''), { code: 'invalid_idempotency_key' });
    await assert.rejects(other.sendMessage(thread.id, payload), { status: 404 });
    const message = await sdk.sendMessage(thread.id, payload, key);
    assert.equal((await sdk.sendMessage(thread.id, payload, key)).id, message.id);
    const signal = AbortSignal.timeout(30000);
    for (;;) {
      const result = (await sdk.thread(thread.id)).messages.find(row => row.id === message.id);
      assert(result);
      if (result.status !== 'running') {
        assert.equal(result.status, 'succeeded', result.error ?? '');
        assert.equal(result.citations[0].source_block_id, citation.source_block_id);
        break;
      }
      await delay(100, undefined, { signal });
    }
    assert.equal(calls, 2);

    const current = await upload('Cooling now uses a different design.', input.document_id);
    assert.notEqual(current.revision_id, input.revision_id);
    const params = { ...input, provider_id, question, budget: { model_calls: 2, tool_calls: 1 } };
    const jobKey = randomUUID();
    const job = await sdk.research(params, jobKey);
    assert.equal((await sdk.research(params, jobKey)).id, job.id);
    await assert.rejects(sdk.research({ ...params, question: 'changed' }, jobKey), { status: 409 });
    await assert.rejects(other.cancelResearch(job.id), { status: 404 });
    const events = await Array.fromAsync(sdk.watchResearch(job.id, '', AbortSignal.timeout(30000)));
    const done = events.at(-1)!;
    assert.equal(done.status, 'succeeded', done.error ?? '');
    assert.equal(done.revision_id, input.revision_id);
    assert.equal(done.result?.answer, answer.answer);
    assert.equal((await sdk.researchTask(job.id)).provider_revision_id, revision);
    assert.equal((await sdk.researchSteps(job.id)).items.filter(step => step.evidence === 'source').length, 1);
    const replay = await Array.fromAsync(sdk.watchResearch(job.id, done.event_cursor, AbortSignal.timeout(30000)));
    assert.equal(replay.at(-1)?.id, job.id);
    assert.equal(calls, 4);
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project_id, reader]);
    await assert.rejects(sdk.researchTask(job.id), { status: 404 });
    await assert.rejects(sdk.researchSteps(job.id), { status: 404 });
    await assert.rejects(sdk.thread(thread.id), { status: 404 });
    assert.equal(calls, 4);
  } finally {
    await stop();
  }
});
