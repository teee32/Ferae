import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { communicate } from '../../server/platform/execution/stdio.js';
import type { StdioRequest } from '../../server/platform/execution/types.js';
import { callRemoteTool, discoverTools } from '../../server/plugins/mcp.js';
import { outputSchemaMatches, schemaMatches, supportedOutputSchema, supportedSchema } from '../../server/plugins/schema.js';
import { mcpFixture } from './mcp-fixture.js';

const field = (value: unknown) => ({ type: 'object', properties: { value }, required: ['value'], additionalProperties: false });
const string = { type: ['string', 'null'], minLength: 1, maxLength: 4 };
const outputSchema = field(string);
const inputSchema = field({ type: 'string' });

test('only nested outputs may be nullable and non-null values retain their type and bounds', () => {
  const examples: [object, unknown, unknown[]][] = [
    [string, '🚀', ['', 'extra', 1]],
    [{ type: ['null', 'number'], minimum: -1, maximum: 2 }, 0.25, [NaN, Infinity, 3, -2, false]],
    [{ type: ['integer', 'null'], minimum: 1 }, 3, [0, 1.5, Number.MAX_SAFE_INTEGER + 1]],
    [{ type: ['null', 'boolean'] }, false, ['false', 1]],
    [{ ...field(string), type: ['object', 'null'] }, { value: null }, [{}, [], { value: null, extra: true }]],
    [{ type: ['array', 'null'], items: string, minItems: 1, maxItems: 2 }, [null, 'ok'], [[], [''], [null, null, null]]],
  ];
  for (const [property, sample, failures] of examples) {
    const schema = field(property);
    assert.ok(supportedOutputSchema(schema));
    assert.equal(supportedSchema(schema), false);
    assert.equal(schemaMatches(schema, { value: sample }), false);
    assert.equal(outputSchemaMatches(schema, {}), false);
    for (const value of [sample, null]) assert.ok(outputSchemaMatches(schema, { value }));
    for (const value of failures) assert.equal(outputSchemaMatches(schema, { value }), false);
  }
  assert.ok(outputSchemaMatches(field({ ...string, enum: [null, 'yes'] }), { value: null }));
  assert.equal(outputSchemaMatches(field({ ...string, enum: ['yes'] }), { value: null }), false);
  assert.equal(outputSchemaMatches(field({ ...string, enum: [null, 'yes'] }), { value: 'no' }), false);
  assert.ok(schemaMatches(field({ type: 'null' }), { value: null }));
});

test('nullable output schemas keep object roots, fixed depth, size, property and vocabulary restrictions', () => {
  for (const type of [[], ['null'], ['string'], ['null', 'null'], ['null', 'unknown'], ['null', ['string']],
    ['null', null], ['object', 'array'], ['string', 'null', 'number'], ['null', 'constructor']]) {
    assert.equal(supportedOutputSchema(field({ type })), false);
  }
  for (const item of [
    { type: ['object', 'null'] }, { type: 'string' }, { ...outputSchema, title: '大'.repeat(11000) },
    field({ ...string, $ref: 'https://example.invalid' }), field({ ...string, pattern: '.*' }),
    field({ ...string, minimum: 0 }), field({ ...string, maxLength: -1 }), field({ ...string, enum: [] }),
    field({ type: ['array', 'null'] }), field({ type: ['object', 'null'], additionalProperties: string }),
  ]) assert.equal(supportedOutputSchema(item), false);
  let nested: object = string;
  for (let i = 0; i < 8; i++) nested = field(nested);
  assert.ok(supportedOutputSchema(nested));
  assert.equal(supportedOutputSchema(field(nested)), false);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const type = ['object', 'null'];
    assert.equal(supportedOutputSchema(field({ type, properties: { [key]: string } })), false);
    assert.equal(outputSchemaMatches(field({ type }), { value: { [key]: null } }), false);
    const nestedKey = { value: { extra: [{ [key]: 'forbidden' }] } };
    assert.equal(outputSchemaMatches(field({ type }), nestedKey), false);
    assert.equal(outputSchemaMatches(undefined, nestedKey), false);
  }
  let deep: object = {};
  for (let i = 0; i < 63; i++) deep = { child: deep };
  assert.ok(outputSchemaMatches({ type: 'object' }, deep));
  assert.equal(outputSchemaMatches({ type: 'object' }, { child: deep }), false);
  assert.ok(outputSchemaMatches(undefined, undefined));
});

test('HTTPS keeps both text and structured content, including unequal copies, and rejects invalid output and input', async t => {
  const server = await mcpFixture(t);
  for (const name of ['TOOL_ALLOWED_ORIGINS', 'TOOL_ALLOWED_PRIVATE_ORIGINS']) {
    const old = process.env[name];
    process.env[name] = server.origin;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  const connection = { url: server.url, headers: {}, secret: 'p9Qz' };
  const invalid = { code: 'plugin_response_invalid' };
  const tool = { ...server.tools[0], inputSchema, outputSchema };
  server.tools = [tool];
  const [bound] = await discoverTools(connection, t.signal);
  assert.deepEqual(bound, tool);
  const call = (value: unknown) => callRemoteTool(connection, bound, { value }, {
    signal: t.signal, timeout_ms: 6000, max_output_bytes: 512, egress_bytes: 16384,
  });
  const before = server.requests.length;
  await assert.rejects(call(null), { code: 'arguments_invalid' });
  assert.equal(server.requests.length, before);
  for (const text of ['{ "value": null }', '{"value":"no"}', 'human-readable']) {
    server.reply = { content: [{ type: 'text', text }], structuredContent: { value: null } };
    assert.equal((await call('ok')).text, text + '\n{"value":null}');
  }
  for (const value of [false, 'excessive', connection.secret]) {
    server.reply = { content: [], structuredContent: { value } };
    await assert.rejects(call('ok'), invalid);
  }
  server.reply = { content: [], structuredContent: { public: [{ constructor: 'forbidden' }] } };
  await assert.rejects(callRemoteTool(connection, { ...tool, outputSchema: undefined }, { value: 'ok' }, {
    signal: t.signal, timeout_ms: 6000, max_output_bytes: 512, egress_bytes: 16384,
  }), invalid);
  server.tools = [{ ...tool, inputSchema: outputSchema }];
  await assert.rejects(discoverTools(connection, t.signal), invalid);
});

// A fixed test peer without inherited environment, filesystem or network
// inputs exercises the actual protocol client. It never loads plugin code.
test('stdio accepts a nullable result but never offers nullable inputs or accepts a mismatched field', async t => {
  const tools = [
    { name: 'read', inputSchema, outputSchema },
    { name: 'unsupported', inputSchema: outputSchema },
  ];
  const peer = `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      const { method, params, id } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = { jsonrpc: '2.0', id };
      if (method === 'initialize') reply.result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
      else if (method === 'tools/list') reply.result = { tools: ${JSON.stringify(tools)} };
      else if (method === 'tools/call') reply.result = { content: [{ type: 'text', text: 'note' }],
        structuredContent: { value: params.arguments.value === 'ok' ? null : 42 } };
      else reply.error = { code: -32601, message: 'unsupported' };
      console.log(JSON.stringify(reply));
    }`;
  const run = async (request: StdioRequest) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', peer], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(6000)]);
    try { return await communicate(child, request, { check: async () => {}, signal }); }
    finally { child.kill(); }
  };
  const catalog = await run({ action: 'list' });
  assert.deepEqual(catalog.tools.map(x => x.name), ['read']);
  assert.deepEqual(catalog.tools[0].outputSchema, outputSchema);
  assert.deepEqual(catalog.unsupported, ['unsupported']);
  const call = (value: unknown) => run({ action: 'call', catalog_digest: catalog.catalog_digest, name: 'read', arguments: { value } });
  assert.equal((await call('ok')).text, 'note\n{"value":null}');
  await assert.rejects(call('bad'), { code: 'plugin_stdio_invalid' });
  await assert.rejects(call(null), { code: 'arguments_invalid' });
});
