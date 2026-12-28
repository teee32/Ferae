// Optional test-only JSON Schema support for an offline model endpoint.
// The schema constrains types only. It supplies no identifiers, source text or answers.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const format = {
  type: 'json_schema',
  json_schema: {
    name: 'cited_answer',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        answer: { type: 'string', minLength: 1 },
        source_block_ids: {
          type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', format: 'uuid' },
        },
      },
      required: ['answer', 'source_block_ids'],
    },
  },
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function constrainedEndpoint(t, model) {
  const native = new URL(model.origin);
  assert.ok(native.protocol === 'http:' && native.hostname === '127.0.0.1' && model.origin === native.origin);
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const exchanges = [];
  const adapter = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.writeHead(401).end();
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      let length = 0;
      const chunks = [];
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 64 * 1024) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks));
      if (input.model !== model.model || Object.hasOwn(input, 'response_format') || input.tools || input.stream)
        return res.writeHead(400).end();
      const response = await fetch(model.origin + '/v1/chat/completions', {
        method: 'POST', redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
        headers: { authorization: 'Bearer ' + model.token, 'content-type': 'application/json' },
        body: JSON.stringify({ ...input, response_format: format }),
      });
      const body = Buffer.from(await response.arrayBuffer());
      exchanges.push({ before: digest(JSON.stringify(input)), reply: digest(body) });
      res.writeHead(response.status, { 'content-type': 'application/json' }).end(body);
    } catch { res.writeHead(502).end(); }
  });
  t.after(async () => {
    if (!adapter.listening) return;
    const closed = once(adapter, 'close');
    adapter.close();
    adapter.closeAllConnections();
    await closed;
  });
  adapter.listen(0, '127.0.0.1');
  await once(adapter, 'listening');
  const origin = 'http://127.0.0.1:' + adapter.address().port;
  const anonymous = await fetch(origin + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', body: '{}', signal: AbortSignal.timeout(5000),
  });
  assert.equal(anonymous.status, 401);
  await anonymous.body?.cancel();
  assert.equal(model.calls.length, 0);
  return {
    origin, token,
    check(call, index = 0) {
      assert.equal(exchanges.length, index + 1);
      const { before, reply } = exchanges[index];
      const { response_format, ...input } = JSON.parse(Buffer.concat(call.request));
      assert.deepEqual(response_format, format);
      assert.equal(digest(JSON.stringify(input)), before);
      assert.equal(digest(Buffer.concat(call.response)), reply);
      return input;
    },
  };
}
