// Test-only Microsoft Learn protocol adaptation. No generic HTTP proxy,
// browser access, configurable upstream, secrets, model or user-supplied query.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { transportServer } from './platform-marketplace-transport-tls.js';
import { schemaMatches, supportedSchema } from '../../server/plugins/schema.js';
import { learnRequest, protocolVersion, publicQuery, toolName } from './platform-marketplace-probe.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const methods = new Set(['server/discover','initialize','notifications/initialized','tools/list','tools/call']);
const fields = ['title', 'content', 'contentUrl'];
const outputSchema = {
  type: 'object', required: ['results'], additionalProperties: false, properties: {
    results: { type: 'array', minItems: 1, maxItems: 100, items: {
      type: 'object', required: fields, additionalProperties: false,
      properties: Object.fromEntries(fields.map(key => [key, { type: 'string' }])),
    } },
  },
};

// Keep the actual tool name and descriptions. Expose one operation, narrow
// its query and output to a strictly checked subset, never compile a schema.
function catalog(result, evidence) {
  const tool = result.tools.find(t => t.name === toolName);
  assert.equal(result.tools.filter(t => t.name === toolName).length, 1);
  assert.ok(schemaMatches(tool.inputSchema, { query: publicQuery }));
  const query = tool.inputSchema.properties.query;
  assert.equal(query.type, 'string');
  const rows = tool.outputSchema?.properties?.results;
  assert.equal(rows?.type, 'array');
  const properties = rows.items.properties;
  for (const field of fields) {
    const type = properties[field]?.type;
    assert.ok(type === 'string' || isDeepStrictEqual(type, ['string', 'null']));
  }
  const inputSchema = {
    type: 'object', required: ['query'], additionalProperties: false,
    properties: { query: { type: 'string', description: query.description, enum: [publicQuery] } },
  };
  evidence.catalogs.push({ total: result.tools.length, upstream_digest: hash(JSON.stringify(result.tools)),
    upstream_output_supported: supportedSchema(tool.outputSchema) });
  return { tools: [{ name: tool.name, description: tool.description, inputSchema, outputSchema }] };
}

function search(result, evidence) {
  assert.ok(!result.isError);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  assert.ok(isDeepStrictEqual(JSON.parse(result.content[0].text), result.structuredContent));
  const projected = { results: result.structuredContent.results.map(row => ({
    title: row.title, content: row.content, contentUrl: row.contentUrl,
  })) };
  assert.ok(schemaMatches(outputSchema, projected));
  for (const row of projected.results) {
    const url = new URL(row.contentUrl);
    assert.ok(url.origin === 'https://learn.microsoft.com' && !url.username && !url.password);
  }
  const text = JSON.stringify(projected);
  evidence.search = { rows: projected.results.length, upstream_text_sha256: hash(result.content[0].text),
    projected_sha256: hash(text), same_fields: isDeepStrictEqual(projected, result.structuredContent) };
  // Reading already serializes structuredContent once for the caller.
  return { content: [], structuredContent: projected };
}

async function forward(packet, evidence, signal) {
  const { method, params, id } = packet;
  assert.ok(packet.jsonrpc === '2.0' && methods.has(method));
  if (method === 'tools/call') {
    assert.ok(evidence.catalogs.length && !evidence.called);
    assert.equal(params?.name, toolName);
    assert.ok(isDeepStrictEqual(params.arguments, { query: publicQuery }));
    evidence.called = true;
  }
  // Only the method selects an immutable, preconstructed request. Local
  // headers, arguments, _meta, ids and the local URL are never sent.
  const { response, ...meta } = await learnRequest(method, signal);
  evidence.requests.push(meta);
  if (method === 'notifications/initialized') {
    assert.equal(meta.status, '202');
    return;
  }
  if (method === 'server/discover') {
    assert.equal(response.error?.code, -32601);
    return { jsonrpc: '2.0', id, error: response.error };
  }
  assert.ok(response.result && !response.error);
  let result = response.result;
  if (method === 'initialize') assert.equal(result.protocolVersion, protocolVersion);
  if (method === 'tools/list') result = catalog(result, evidence);
  if (method === 'tools/call') result = search(result, evidence);
  return { jsonrpc: '2.0', id, result };
}

export async function learnAdapter(t) {
  const evidence = { requests: [], catalogs: [] };
  const path = '/mcp/' + randomUUID();
  let count = 0;
  const origin = await transportServer(t, async (req, res) => {
    const size = Number(req.headers['content-length']);
    if (req.method !== 'POST' || req.url !== path || req.headers.cookie || req.headers.authorization ||
        req.headers['proxy-authorization'] || req.headers.origin || !(size > 0 && size <= 16384) || ++count > 16) {
      res.writeHead(403); res.end(); return;
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const packet = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const reply = await forward(packet, evidence, controller.signal);
      // Preserve the observed Learn framing after the local id and schema
      // projection. Reading must consume SSE on the actual TLS connection.
      if (reply) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('event: message\ndata: ' + JSON.stringify(reply) + '\n\n');
      } else { res.writeHead(202); res.end(); }
    } catch (error) {
      // Do not log input, upstream content or the ephemeral path.
      t.diagnostic('Closed Learn adapter request: ' + (error.code ?? error.name));
      res.writeHead(502); res.end();
    }
  });
  return { origin, url: origin + path, evidence };
}
