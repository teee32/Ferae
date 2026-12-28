import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import test, { type TestContext } from 'node:test';
import { callRemoteTool, discoverTools } from '../../server/plugins/mcp.js';
import { decodeMcpEvent, responseByteLimit } from '../../server/plugins/mcp-single-event.js';
import { mcpTransport } from '../../server/plugins/mcp-transport.js';
import { transportServer } from './platform-marketplace-transport-tls.js';

const invalid = { code: 'plugin_response_invalid' };
const secret = 'synthetic-canary';
const tool = { name: 'search', description: 'Search', inputSchema: { type: 'object' } };
type Packet = { id?: number | string; method: string };
const result = (id: unknown, value: unknown = {}) => ({ jsonrpc: '2.0', id, result: value });
const frame = (reply: unknown) => 'event: message\ndata: ' + JSON.stringify(reply) + '\n\n';
const body = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' });

async function local(t: TestContext, handle: (packet: Packet, res: ServerResponse) => void) {
  const requests: { verb?: string; method: string; bytes: number }[] = [];
  const origin = await transportServer(t, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = Buffer.concat(chunks);
    const packet = JSON.parse(payload.toString() || '{}');
    requests.push({ verb: req.method, method: packet.method, bytes: payload.length });
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    handle(packet, res);
  });
  for (const key of ['TOOL_ALLOWED_ORIGINS', 'TOOL_ALLOWED_PRIVATE_ORIGINS']) {
    const previous = process.env[key];
    process.env[key] = origin;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const connection = { url: origin + '/mcp', headers: { Authorization: 'Bearer ' + secret }, secret };
  function transport(signal = AbortSignal.timeout(6000), egress_bytes = 65536) {
    return mcpTransport(connection, signal, { used: 0, egress_bytes }, 'tools/list');
  }
  const post = (client = transport()) => client.fetch(connection.url, { method: 'POST', body });
  return { connection, requests, post, transport };
}

for (const legacy of [true, false]) {
  test('finite HTTPS event reply for ' + (legacy ? '2025 handshake' : '2026 discovery') + ' never opens a GET or retries', async t => {
    const fixture = await local(t, ({ method, id }, res) => {
      if (method === 'notifications/initialized') {
        res.removeHeader('content-type');
        res.writeHead(202); res.end(); return;
      }
      const payload = method === 'server/discover'
        ? (legacy ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
          : result(id, { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, cacheScope: 'private', ttlMs: 0 }))
        : method === 'initialize'
          ? result(id, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } })
          : result(id, { ...(!legacy && { resultType: 'complete' }),
              ...(method === 'tools/list' ? { tools: [tool], cacheScope: 'private', ttlMs: 0 } : { content: [{ type: 'text', text: '公开资料' }] }) });
      const bytes = Buffer.from(frame(payload));
      const split = bytes.indexOf('公开') > 0 ? bytes.indexOf('公开') + 1 : 12;
      res.write(bytes.subarray(0, split));
      res.end(bytes.subarray(split));
    });
    const meter = { used: 0, egress_bytes: 16384 };
    assert.deepEqual(await discoverTools(fixture.connection, t.signal, meter), [tool]);
    const calls = fixture.requests.splice(0);
    const handshake = legacy ? ['server/discover', 'initialize', 'notifications/initialized'] : ['server/discover'];
    assert.deepEqual(calls.map(x => x.method), [...handshake, 'tools/list']);
    assert.equal(meter.used, calls.reduce((sum, x) => sum + x.bytes, 0));
    const answer = await callRemoteTool(fixture.connection, tool, {}, {
      timeout_ms: 6000, max_output_bytes: 512, egress_bytes: 16384, signal: t.signal,
    });
    assert.equal(answer.text, '公开资料');
    assert.deepEqual(fixture.requests.map(x => x.method), [...handshake, 'tools/call']);
    assert.equal(answer.egress_bytes, fixture.requests.reduce((sum, x) => sum + x.bytes, 0));
    assert.ok([...calls, ...fixture.requests].every(x => x.verb === 'POST'));
  });
}

test('single-event parser accepts only complete message events with one matching reply', () => {
  const matches = result('request', { text: 'escaped "a:b" and \\backslash' });
  const data = JSON.stringify(matches);
  for (const line of ['\n', '\r\n', '\r']) {
    for (const record of [
      'event:message\ndata:' + data, 'data: ' + data,
      'event: message\ndata: {\ndata: ' + data.slice(1),
    ]) {
      const bytes = Buffer.from((record + '\n\n').replaceAll('\n', line));
      assert.deepEqual(decodeMcpEvent(bytes, 'request')?.reply, matches);
    }
  }
  assert.equal(decodeMcpEvent(Buffer.from(frame(result(null))), null), undefined);
});

test('malformed frames, unrelated RPC, notifications, duplicates and secrets fail closed over TLS', async t => {
  const ok = frame(result(9));
  const unauthorized = { jsonrpc: '2.0', method: 'sampling/createMessage', params: {} };
  let payload: string | Buffer = '';
  let mime: string | string[] = 'text/event-stream';
  let status = 200;
  let session = '';
  const { post, requests, connection } = await local(t, (_, res) => {
    res.statusCode = status;
    res.setHeader('content-type', mime);
    if (session) res.setHeader('mcp-session-id', session);
    res.end(payload);
  });
  const cases = [
    '', JSON.stringify(result(9)), ok.slice(0, -1), ok + ok, ok + 'data: ', '\n' + ok,
    'event: progress\n' + ok, 'event: message\n' + ok, ': keepalive\n' + ok, 'id: 1\n' + ok, 'retry: 10\n' + ok,
    'data: \n'.repeat(1023) + ok,
    frame(result(9, { nested: JSON.parse('['.repeat(64) + '0' + ']'.repeat(64)) })),
    'data: invalid\n\n', 'data: ' + JSON.stringify(result(9)) + '\ndata: ' + JSON.stringify(result(9)) + '\n\n',
    'data: {"jsonrpc":"2.0","id":10,"id":9,"result":{}}\n\n',
    'data: {"jsonrpc":"2.0","id":9,"result":{},"result":{}}\n\n',
    Buffer.concat([Buffer.from('data: {"jsonrpc":"2.0","id":9,"result":{"x":"'), Buffer.of(0xff), Buffer.from('"}}\n\n')]),
    frame(result(8)), frame(result('9')), frame(result(null)), frame(result(9, null)), frame(result(9, [])),
    frame({ ...result(9), jsonrpc: '1.0' }), frame([result(9)]), frame(unauthorized), frame({ ...unauthorized, id: 9 }),
    frame({ ...result(9), method: '' }), frame({ ...result(9), error: { code: 1, message: '' } }),
    frame({ jsonrpc: '2.0', id: 9, error: { code: 'bad', message: 1 } }),
    'data: {"jsonrpc":"2.0","id":9,"result":{"text":"' + secret + '","text":"masked"}}\n\n',
    frame(result(9, { text: secret })), frame(result(9, { text: secret })).replace('canary', '\\u0063anary'),
    frame({ jsonrpc: '2.0', id: 9, error: { code: -32603, message: secret } }),
    frame(unauthorized) + ok,
  ];
  for (payload of cases) {
    await assert.rejects(post(), error => {
      assert.equal((error as { code: string }).code, invalid.code);
      assert.ok(!JSON.stringify(error).includes(secret));
      return true;
    });
  }
  assert.equal(requests.length, cases.length);
  payload = frame(result(9, { resultType: 'input_required' }));
  await assert.rejects(post(), { code: 'input_required_unsupported' });
  payload = ok;
  session = secret;
  await assert.rejects(post(), invalid);
  session = '';
  mime = 'text/event-stream; charset=latin1';
  await assert.rejects(post(), invalid);
  mime = ['text/event-stream', 'application/json'];
  await assert.rejects(post(), invalid);
  mime = 'text/event-stream';
  status = 400;
  await assert.rejects(post(), invalid);

  // Invalid negotiation must not make the SDK dispatch a legacy handshake.
  status = 200;
  payload = ok + ok;
  const count = requests.length;
  await assert.rejects(discoverTools(connection, t.signal), invalid);
  assert.deepEqual(requests.slice(count).map(x => [x.verb, x.method]), [['POST', 'server/discover']]);
});

test('raw SSE framing counts against the existing cumulative budget and open streams are never delivered', { timeout: 10_000 }, async t => {
  const half = responseByteLimit / 2;
  const overhead = Buffer.byteLength(frame(result(9, { data: '' })));
  let payload = frame(result(9, { data: 'x'.repeat(half - overhead + 1) }));
  assert.equal(Buffer.byteLength(payload), half + 1);
  let hold = false;
  const sent = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  const { requests, post, transport } = await local(t, (_, res) => {
    if (hold) {
      res.once('close', () => closed.resolve());
      res.write(payload, () => sent.resolve());
    } else res.end(payload);
  });
  const bounded = transport();
  const first = await post(bounded);
  assert.equal(first.headers.get('content-type'), 'application/json');
  assert.equal((await first.json()).id, 9);
  await assert.rejects(post(bounded), invalid);
  await assert.rejects(post(transport(t.signal, Buffer.byteLength(body) - 1)), { code: 'budget_exhausted' });
  assert.equal(requests.length, 2);

  payload = frame(result(9));
  hold = true;
  const stop = new AbortController();
  const pending = post(transport(stop.signal));
  await sent.promise;
  stop.abort();
  await assert.rejects(pending, { code: 'transport_error' });
  await closed.promise;
  assert.equal(requests.length, 3);
  assert.ok(requests.every(x => x.verb === 'POST'));
});

test('SSE after a successful POST must reach HTTP EOF within the original call deadline', { timeout: 10_000 }, async t => {
  const closed = Promise.withResolvers<void>();
  const { connection, requests } = await local(t, ({ method, id }, res) => {
    if (method === 'server/discover') {
      res.end(frame(result(id, { resultType: 'complete', supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} }, cacheScope: 'private', ttlMs: 0 })));
      return;
    }
    res.once('close', () => closed.resolve());
    res.write(frame(result(id, { resultType: 'complete', content: [{ type: 'text', text: 'never published' }] })));
  });
  await assert.rejects(callRemoteTool(connection, tool, {}, {
    timeout_ms: 1000, max_output_bytes: 512, egress_bytes: 16384, signal: t.signal,
  }), { code: 'call_timeout' });
  await closed.promise;
  assert.deepEqual(requests.map(x => [x.verb, x.method]), [['POST', 'server/discover'], ['POST', 'tools/call']]);
});
