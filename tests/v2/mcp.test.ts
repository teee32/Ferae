import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from '../../server/errors.js';
import { assertAllowedOrigin, callRemoteTool, discoverTools } from '../../server/plugins/mcp.js';
import { mcpFixture } from './mcp-fixture.js';

const secret = 'synthetic-MCP-canary-42';
const headers = { Authorization: 'Bearer ' + secret };
const forbidden = { code: 'plugin_origin_not_allowed' };
const invalid = { code: 'plugin_response_invalid' };
const args = { query: 'turbine' };
const limits = { timeout_ms: 6000, egress_bytes: 16384, max_output_bytes: 512, signal: new AbortController().signal };

function policy(t: TestContext, origin: string) {
  for (const name of ['TOOL_ALLOWED_ORIGINS', 'TOOL_ALLOWED_PRIVATE_ORIGINS']) {
    const previous = process.env[name];
    process.env[name] = origin;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

for (const protocol of ['stateless', 'legacy'] as const) {
  test('MCP HTTPS ' + protocol + ' discovery, session isolation, bounded tool calls and §11.11 input_required', async t => {
    const server = await mcpFixture(t, protocol);
    policy(t, server.origin);
    const connection = { url: server.url, headers, secret };
    const meter = { egress_bytes: 4096, used: 0 };
    const tools = await discoverTools(connection, limits.signal, meter);
    assert.deepEqual(tools, server.tools);
    const handshake = protocol === 'legacy' ? ['server/discover', 'initialize', 'notifications/initialized'] : ['server/discover'];
    assert.deepEqual(server.requests.map(item => item.method), [...handshake, 'tools/list']);
    assert.equal(meter.used, server.requests.reduce((sum, item) => sum + item.bodyBytes, 0));
    const initial = server.requests.splice(0);
    if (protocol === 'legacy') {
      assert.deepEqual(initial[1].params.capabilities, {});
      assert.ok(initial.at(-1)?.session);
    } else {
      const meta = initial[0].params._meta as Record<string, unknown>;
      assert.equal(meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
      assert.deepEqual(meta['io.modelcontextprotocol/clientCapabilities'], {});
    }
    const call = () => callRemoteTool(connection, tools[0], args, limits);
    const output = await call();
    assert.deepEqual(server.requests.map(item => item.method), [...handshake, 'tools/call']);
    assert.deepEqual(server.requests.at(-1)?.params.arguments, args);
    assert.equal(server.requests.at(-1)?.params.name, 'search');
    assert.equal(output.text, 'Unverified result');
    assert.equal(output.egress_bytes, server.requests.reduce((sum, item) => sum + item.bodyBytes, 0));
    assert.ok(server.requests.every(item => item.authorization === headers.Authorization));
    if (protocol === 'legacy') assert.notEqual(server.requests.at(-1)?.session, initial.at(-1)?.session);

    server.requests.length = 0;
    server.reply = { resultType: 'input_required', requestState: 'only-once', inputRequests: { id: { method: 'sampling/createMessage', params: {} } } };
    await assert.rejects(call(), { code: 'input_required_unsupported' });
    assert.deepEqual(server.requests.map(item => item.method), [...handshake, 'tools/call'], 'no auto-fulfilment, model requests or retries');
  });
}

test('§11.12 MCP blocks all redirects, auth discovery, special addresses and unapproved destinations', async t => {
  const server = await mcpFixture(t);
  policy(t, server.origin);
  const conn = { url: server.url, headers, secret };
  const discover = () => discoverTools(conn, limits.signal);
  process.env.TOOL_ALLOWED_ORIGINS = '';
  await assert.rejects(discover(), forbidden);
  process.env.TOOL_ALLOWED_ORIGINS = server.origin;
  process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = '';
  await assert.rejects(discover(), forbidden);
  process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = server.origin;
  for (const url of [server.url.replace('https:', 'http:'), server.url + '#fragment', server.url + '/%FF', server.url + '?key=bad', server.url.replace('://', '://name@'), server.origin + '.example']) {
    assert.throws(() => assertAllowedOrigin(url), forbidden);
  }
  for (const host of ['metadata', 'metadata.google.internal.', '169.254.169.254', '100.100.100.200', '[fd00:ec2::254]', '[::ffff:a9fe:a9fe]', '[64:ff9b::a9fe:a9fe]']) {
    const origin = new URL('https://' + host).origin;
    process.env.TOOL_ALLOWED_ORIGINS = process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = origin;
    assert.throws(() => assertAllowedOrigin(origin), forbidden);
  }
  process.env.TOOL_ALLOWED_ORIGINS = process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = server.origin;
  const unsafe = [{ Host: 'other.host' }, { 'Content-Length': '99' }, { 'proxy-authorization': secret }, { authorization: secret + '\nX-Test: 1' }];
  for (const headers of unsafe) await assert.rejects(discoverTools({ url: server.url, headers }, limits.signal), forbidden);
  await assert.rejects(discoverTools({ ...conn, url: server.url + '?client=' + secret }, limits.signal), forbidden);
  assert.equal(server.requests.length, 0);
  server.redirect = server.origin + '/other';
  for (server.status of [301, 302, 303, 307, 308, 401, 403]) {
    const start = server.requests.length;
    await assert.rejects(discover(), { code: 'transport_error' });
    assert.equal(server.requests.length, start + 1);
  }
});

test('§11.12 MCP checks all DNS results and pins the validated address for the TLS connection', async t => {
  const server = await mcpFixture(t);
  const origin = server.origin.replace('127.0.0.1', 'localhost');
  policy(t, origin);
  const connection = { url: origin + '/mcp', headers: {} };
  let resolutions = 0;
  const lookup = t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }]);
  await assert.rejects(discoverTools(connection, limits.signal), forbidden);
  process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = '';
  lookup.mock.mockImplementation(async () => [{ address: '10.0.0.1', family: 4 }]);
  await assert.rejects(discoverTools(connection, limits.signal), forbidden);
  assert.equal(server.requests.length, 0);
  process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = origin;
  lookup.mock.mockImplementation(async () => [{ address: ++resolutions === 1 ? '127.0.0.1' : '169.254.169.254', family: 4 }]);
  assert.deepEqual(await discoverTools(connection, limits.signal), server.tools);
  assert.equal(resolutions, 1);
});

test('§11.7, §11.10 MCP refuses invalid or over-budget dispatch and rejects reflected secrets and unsafe output', async t => {
  const server = await mcpFixture(t);
  policy(t, server.origin);
  const conn = { url: server.url, secret, headers };
  const tool = server.tools[0];
  const call = () => callRemoteTool(conn, tool, args, limits);
  await assert.rejects(callRemoteTool(conn, tool, {}, limits), { code: 'arguments_invalid' });
  await assert.rejects(callRemoteTool(conn, tool, args, { ...limits, egress_bytes: 1 }), { code: 'budget_exhausted' });
  await assert.rejects(discoverTools(conn, limits.signal, { egress_bytes: 1, used: 0 }), { code: 'budget_exhausted' });
  assert.equal(server.requests.length, 0);
  server.reply = { content: [{ type: 'text', text: secret }] };
  await assert.rejects(call(), (error: unknown) => {
    assert.ok(error instanceof HttpError); assert.equal(error.code, invalid.code);
    assert.ok(!JSON.stringify(error).includes(secret));
    return true;
  });
  server.contentType = 'text/event-stream';
  await assert.rejects(call(), invalid);
  server.contentType = undefined;
  server.tools = [{ ...tool, description: 'bearer ' + secret }];
  await assert.rejects(discoverTools(conn, limits.signal), invalid);
  server.tools = [{ ...tool, outputSchema: { type: 'object', properties: { x: { type: 'string', pattern: 'unsafe' } } } }];
  await assert.rejects(discoverTools(conn, limits.signal), invalid);
  server.tools = [{ ...tool, inputSchema: { type: 'number' } }];
  await assert.rejects(discoverTools(conn, limits.signal), invalid);
  server.reply = { content: [{ type: 'text', text: '太长'.repeat(500) }] };
  const truncated = await call();
  assert.ok(truncated.truncated); assert.ok(Buffer.byteLength(truncated.text) <= limits.max_output_bytes); assert.ok(!truncated.text.includes('\uFFFD'));
  server.reply = { content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }] };
  await assert.rejects(call(), invalid);
  server.reply = { content: [{ type: 'text', text: 'No results' }], isError: true };
  assert.equal((await call()).error, 'tool_error');

  const outputSchema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] };
  const structured = () => callRemoteTool(conn, { ...tool, outputSchema }, args, limits);
  server.reply = { isError: true, content: [{ type: 'text', text: 'No results' }], structuredContent: { count: 'wrong' } };
  assert.equal((await structured()).text, 'No results');
  server.reply = { content: [], structuredContent: { count: 'wrong' } };
  await assert.rejects(structured(), invalid);
  server.reply = { content: [], structuredContent: { count: 3 } };
  assert.equal((await structured()).text, '{"count":3}');
  const start = server.requests.length;
  server.reply = { content: [{ type: 'resource_link', name: 'untrusted', uri: server.origin + '/private' }] };
  assert.equal((await call()).text, '');
  assert.equal(server.requests.length, start + 2);
});

test('§11.8 MCP timeout and caller cancellation both close the actual remote connection', async t => {
  const server = await mcpFixture(t);
  policy(t, server.origin);
  const conn = { url: server.url, headers: {} };
  server.hold = true;
  await assert.rejects(callRemoteTool(conn, server.tools[0], args, { ...limits, timeout_ms: 1000 }), { code: 'call_timeout' });
  const controller = new AbortController();
  const disabled = new HttpError(409, 'plugin_not_enabled', 'fixture disabled');
  server.callHook = () => controller.abort(disabled);
  await assert.rejects(callRemoteTool(conn, server.tools[0], args, { ...limits, signal: controller.signal }), disabled);
  for (let i = 0; i < 80 && server.disconnected < 2; i++) await delay(10);
  assert.equal(server.disconnected, 2);
  assert.equal(server.requests.filter(item => item.method === 'tools/call').length, 2);
});

test('§11.8 MCP rechecks the grant between initialization and sending tool arguments', async t => {
  const server = await mcpFixture(t, 'legacy');
  policy(t, server.origin);
  let checks = 0;
  const beforeSend = async () => {
    ++checks;
    if (server.requests.at(-1)?.method === 'notifications/initialized') {
      throw new HttpError(409, 'authorization_required', 'fixture revoked');
    }
  };
  await assert.rejects(callRemoteTool({ url: server.url, headers, secret, beforeSend }, server.tools[0], args, limits),
    { code: 'authorization_required' });
  assert.equal(checks, 4);
  assert.deepEqual(server.requests.map(item => item.method), ['server/discover', 'initialize', 'notifications/initialized']);
  assert.ok(server.requests.every(item => !item.params.arguments));
});
