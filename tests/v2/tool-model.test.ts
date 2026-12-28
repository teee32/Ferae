import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { db } from '../../server/db.js';
import { reflectsExecutionKey } from '../../server/credentials/response-guard.js';
import { type ResolvedProvider } from '../../server/credentials/runtime.js';
import { callToolModel, type ToolMessage } from '../../server/credentials/tool-model.js';
import { capabilityInput, parseModelCapabilities, setModelCapabilities } from '../../server/credentials/model-capabilities.js';

test('response checks recognize the execution key across JSON escapes without restricting ordinary prose', () => {
  const secret = 'abc"xyz\\test';
  const encoded = JSON.stringify({ answer: secret }).replace('abc', '\\u0061bc');
  assert.ok(!encoded.includes(secret));
  assert.equal(reflectsExecutionKey(encoded, secret), true);
  assert.equal(reflectsExecutionKey('```json\n' + encoded + '\n```', secret), true);
  assert.equal(reflectsExecutionKey('Prefix ' + secret + ' tail', secret), true);
  assert.equal(reflectsExecutionKey(encoded, ''), false);
  assert.equal(reflectsExecutionKey('Formula \\sqrt{x}', secret), false);
  assert.equal(reflectsExecutionKey('{"label":"test","value":4}', secret), false);
});

test('tools is explicit, nullable and independent from the model name and vision metadata', () => {
  assert.deepEqual(parseModelCapabilities({ id: 'tools-GPT-Vision-128k', tools: 'true', vision: true }), { vision: true });
  assert.deepEqual(parseModelCapabilities({ tools: true }), { tools: true });
  assert.deepEqual(parseModelCapabilities({ tools: false }), { tools: false });
  assert.deepEqual(parseModelCapabilities({ capabilities: ['completion', 'tools'] }), { tools: true });
  assert.deepEqual(parseModelCapabilities({ capabilities: { tools: false } }), { tools: false });
  assert.deepEqual(parseModelCapabilities({ capabilities: ['vision'] }), {});
  for (const tools of [true, false, null]) assert.deepEqual(capabilityInput.parse({ tools }), { tools });
  assert.equal(capabilityInput.safeParse({ tools: 'true' }).success, false);
});

const tool = { name: 'library_search', description: 'Search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } };
const args = { query: '燃气轮机' };
const history: ToolMessage[] = [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Find' }];
const usage = { input_tokens: 24, output_tokens: 7 };
const chatUsage = { prompt_tokens: 24, completion_tokens: 7 };
const toolCall = { type: 'function', id: 'call1', function: { name: tool.name, arguments: JSON.stringify(args) } };
const chat = { choices: [{ message: { role: 'assistant', tool_calls: [toolCall], content: null } }], usage: chatUsage };
const finalChat = { choices: [{ message: { role: 'assistant', content: 'Done' } }], usage: chatUsage };

test('tool turns use real protocol clients, one HTTP request and one usage record each', { timeout: 30_000 }, async t => {
  const requests: { path: string | undefined; body: Record<string, unknown> }[] = [];
  let reply: unknown;
  let status = 200;
  let abort: AbortController | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (abort) { abort.abort(); return; }
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(reply));
  });
  const prior = process.env.MODEL_ALLOWED_ORIGINS;
  t.after(() => {
    server.closeAllConnections(); server.close();
    if (prior === undefined) delete process.env.MODEL_ALLOWED_ORIGINS;
    else process.env.MODEL_ALLOWED_ORIGINS = prior;
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  process.env.MODEL_ALLOWED_ORIGINS = origin;
  const user = { id: randomUUID(), workspace_id: randomUUID(), role: 'member' as const, name: 'fixture' };
  const provider: ResolvedProvider = {
    user_id: user.id, workspace_id: user.workspace_id, owner_id: user.id, vault_id: randomUUID(), scope: 'personal',
    name: 'fixture', purpose: 'chat', base_url: origin + '/v1', protocol: 'openai', model: 'fixture',
    grant_id: randomUUID(), profile_id: randomUUID(), revision_id: randomUUID(), created_at: new Date().toISOString(),
    api_key: 'test-model-CANARY-only',
  };
  const records: unknown[][] = [];
  let manual: object = {};
  let granted = true;
  // These are transport tests. The task integration suite exercises real Postgres access controls.
  t.mock.method(db, 'query', async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM users WHERE')) return { rows: [user] };
    if (sql.includes('FROM provider_profiles')) return { rows: [{ ...provider, id: provider.profile_id }] };
    if (sql.includes('FROM execution_grants')) return { rows: granted ? [{ mode: 'full' }] : [] };
    if (sql.includes('FROM provider_model_capabilities')) {
      assert.deepEqual(params, [user.id, provider.revision_id]);
      return { rows: [{ manual, discovered: {} }] };
    }
    if (sql.includes('INSERT INTO provider_model_capabilities')) {
      manual = JSON.parse(String(params[2]));
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO model_usage')) { records.push(params); return { rows: [] }; }
    throw new Error('unexpected db request');
  });

  const send = (messages = history, signal = new AbortController().signal) => callToolModel(provider, { tools: [tool], messages, maxOutputTokens: 500, signal });
  await t.test('unknown, denied, stale and revoked access do not dispatch', async () => {
    await assert.rejects(send(), { code: 'tools_capability_required' });
    await assert.rejects(setModelCapabilities(user, provider.profile_id, { tools: true, revision_id: randomUUID() }), { code: 'version_conflict' });
    await setModelCapabilities(user, provider.profile_id, { tools: false });
    await assert.rejects(send(), { code: 'tools_capability_required' });
    await setModelCapabilities(user, provider.profile_id, { tools: true, max_output_tokens: 128, revision_id: provider.revision_id });
    granted = false;
    await assert.rejects(send(), { code: 'authorization_required' });
    granted = true;
    await assert.rejects(send(history, AbortSignal.abort()), { code: 'model_cancelled' });
    assert.equal(requests.length, 0); assert.equal(records.length, 0);
  });

  for (const protocol of ['openai', 'openai-responses', 'anthropic', 'ollama'] as const) {
    await t.test(protocol + ' tool request, response and continuation', async () => {
      provider.protocol = protocol;
      provider.base_url = protocol === 'ollama' ? origin : origin + '/v1';
      const count = requests.length;
      const id = protocol === 'ollama' ? 'ollama_2_0' : 'call1';
      const fn = { type: 'function_call', call_id: id, name: tool.name, arguments: JSON.stringify(args) };
      const anthropic = { type: 'tool_use', name: tool.name, id, input: args };
      const ollama = { function: { name: tool.name, arguments: args } };
      const cases = {
        openai: { path: '/v1/chat/completions', initial: chat, final: finalChat, limit: { max_tokens: 128 } },
        'openai-responses': { path: '/v1/responses', initial: { object: 'response', output: [fn], usage },
          final: { object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }], usage }, limit: { max_output_tokens: 128 } },
        anthropic: { path: '/v1/messages', initial: { content: [anthropic], usage }, final: { content: [{ type: 'text', text: 'Done' }], usage }, limit: { max_tokens: 128 } },
        ollama: { path: '/api/chat', initial: { message: { tool_calls: [ollama] }, prompt_eval_count: 24, eval_count: 7 },
          final: { message: { content: 'Done' }, prompt_eval_count: 24, eval_count: 7 }, limit: { options: { num_predict: 128 } } },
      };
      const spec = cases[protocol];
      reply = spec.initial;
      const turn = await send();
      assert.deepEqual(turn, { text: '', calls: [{ id, name: tool.name, arguments: args }], usage });
      reply = spec.final;
      const result = await send([...history, { role: 'assistant', content: '', calls: turn.calls }, { role: 'tool', id, name: tool.name, content: 'Evidence' }]);
      assert.deepEqual(result, { text: 'Done', calls: [], usage });
      assert.equal(requests.length, count + 2);
      assert.equal(records.length, count + 2);
      for (const record of records.slice(count)) {
        assert.deepEqual(record.slice(6, 8), [24, 7]); assert.equal(record[9], 'success');
        assert.ok(!record.includes(provider.api_key));
      }
      for (const request of requests.slice(count)) {
        assert.equal(request.path, spec.path);
        for (const [key, limit] of Object.entries(spec.limit)) assert.deepEqual(request.body[key], limit);
        assert.ok(!JSON.stringify(request.body).includes(provider.api_key));
      }
      const body = requests.at(-1)!.body;
      if (protocol === 'anthropic') {
        assert.equal(body.system, 'Rules');
        assert.deepEqual(body.tools, [{ name: tool.name, description: tool.description, input_schema: tool.parameters }]);
        assert.deepEqual(body.messages, [history[1], { role: 'assistant', content: [anthropic] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Evidence' }] }]);
      } else if (protocol === 'openai-responses') {
        assert.equal(body.store, false);
        assert.deepEqual(body.tools, [{ type: 'function', ...tool, strict: false }]);
        assert.deepEqual(body.input, [...history, fn, { type: 'function_call_output', call_id: id, output: 'Evidence' }]);
      } else {
        assert.deepEqual(body.tools, [{ type: 'function', function: tool }]);
        assert.deepEqual(body.messages, protocol === 'ollama'
          ? [...history, { role: 'assistant', content: '', tool_calls: [ollama] }, { role: 'tool', tool_name: tool.name, content: 'Evidence' }]
          : [...history, { role: 'assistant', content: null, tool_calls: [toolCall] }, { role: 'tool', tool_call_id: id, content: 'Evidence' }]);
      }
    });
  }
  provider.protocol = 'openai'; provider.base_url = origin + '/v1';
  await t.test('malformed arguments cannot dispatch an empty object, duplicate IDs and echoed keys are rejected', async () => {
    reply = { choices: [{ message: { tool_calls: [{ ...toolCall, function: { name: tool.name, arguments: '{' } }] } }], usage: chatUsage };
    assert.equal((await send()).calls[0].arguments, '{');
    reply = { choices: [{ message: { tool_calls: [toolCall, toolCall] } }], usage: chatUsage };
    await assert.rejects(send(), { code: 'invalid_model_turn' });
    reply = { choices: [{ message: { content: provider.api_key } }], usage: chatUsage };
    await assert.rejects(send(), { code: 'invalid_model_turn' });
  });
  await t.test('short credentials cannot be reflected inside text, call IDs or nested argument values', async () => {
    const original = provider.api_key;
    try {
      provider.api_key = 'abcXYZ';
      const count = records.length;
      for (const message of [
        { content: 'Bearer abcXYZ' },
        { tool_calls: [{ ...toolCall, id: 'prefix-abcXYZ' }] },
        { tool_calls: [{ ...toolCall, function: { name: 'prefix-abcXYZ', arguments: '{}' } }] },
        { tool_calls: [{ ...toolCall, function: { name: tool.name, arguments: '{"prefix-abcXYZ":"value"}' } }] },
        { tool_calls: [{ ...toolCall, function: { name: tool.name, arguments: JSON.stringify({ nested: ['prefix-abcXYZ'] }) } }] },
      ]) {
        reply = { choices: [{ message }], usage: chatUsage };
        await assert.rejects(send(), { code: 'invalid_model_turn' });
      }
      assert.equal(records.length, count + 5);
      assert.ok(records.slice(count).every(record => record[9] === 'failed' && !JSON.stringify(record).includes(provider.api_key)));
    } finally { provider.api_key = original; }
  });
  await t.test('fixed protocol fields, generated Ollama IDs and keyless local providers cause no false alarms', async () => {
    const original = { ...provider };
    try {
      reply = chat;
      for (const key of ['id', 'name', 'arguments', 'query']) {
        provider.api_key = key;
        assert.deepEqual((await send()).calls[0].arguments, args);
      }
      provider.protocol = 'ollama';
      provider.base_url = origin;
      reply = { message: { tool_calls: [{ function: { name: tool.name, arguments: args } }] }, prompt_eval_count: 24, eval_count: 7 };
      for (const key of ['', 'ollama']) {
        provider.api_key = key;
        assert.equal((await send()).calls[0].id, 'ollama_2_0');
      }
    } finally { Object.assign(provider, original); }
  });
  await t.test('no implicit retries or secret-bearing errors, including for in-flight cancellation', async () => {
    const count = requests.length;
    status = 429; reply = { error: { message: provider.api_key } };
    await assert.rejects(send(), { code: 'model_rate_limit', message: '模型服务限流，请稍后重试' });
    abort = new AbortController();
    await assert.rejects(send(history, abort.signal), { code: 'model_cancelled' });
    assert.equal(requests.length, count + 2);
    assert.equal(records.length, count + 2);
    for (const record of records.slice(count)) assert.equal(record[9], 'failed');
  });
});
