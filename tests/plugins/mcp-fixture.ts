import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import type { TestContext } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import type { McpTool } from '../../server/plugins/mcp.js';

export type McpMethod = { method: string; params: Record<string, unknown>; authorization?: string; session?: string; bodyBytes: number };

export interface McpFixture {
  origin: string;
  url: string;
  requests: McpMethod[];
  tools: McpTool[];
  reply: unknown;
  status: number;
  contentType?: string;
  hold: boolean;
  redirect?: string;
  disconnected: number;
  callHook?: () => void;
}

/** The ephemeral certificate is trusted by this test process only, never by the app or host. */
export async function mcpFixture(t: TestContext, protocol: 'stateless' | 'legacy' = 'stateless'): Promise<McpFixture> {
  const pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', '-', '-out', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----'));
  const key = pem.slice(0, pem.indexOf('-----BEGIN CERTIFICATE-----'));
  const previous = getCACertificates();
  setDefaultCACertificates([...previous, cert]);
  const fixture: McpFixture = {
    origin: '', url: '', requests: [], status: 200, hold: false, disconnected: 0,
    tools: [{ name: 'search', description: 'Search reviewed material',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } }],
    reply: { content: [{ type: 'text', text: 'Unverified result' }] },
  };
  let session = 0;
  const server = createServer({ key, cert }, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const { method = req.method, id, params = {} } = JSON.parse(body.toString() || '{}');
    fixture.requests.push({ method, params, authorization: req.headers.authorization, session: req.headers['mcp-session-id'] as string | undefined, bodyBytes: body.length });
    if (fixture.status !== 200) {
      if (fixture.redirect) res.setHeader('Location', fixture.redirect);
      if (fixture.status === 401) res.setHeader('WWW-Authenticate', 'Bearer resource_metadata="' + fixture.origin + '/metadata"');
      res.writeHead(fixture.status); res.end('fixture denied'); return;
    }
    res.setHeader('content-type', fixture.contentType ?? 'application/json');
    const send = (data: unknown) => {
      const result = protocol === 'stateless' ? { resultType: 'complete', ...data as object } : data;
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    const capabilities = { tools: {} };
    if (method === 'server/discover') {
      if (protocol === 'legacy') res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }));
      else send({ supportedVersions: ['2026-07-28'], capabilities, cacheScope: 'private', ttlMs: 0 });
    } else if (method === 'initialize' && protocol === 'legacy') {
      res.setHeader('Mcp-Session-Id', 'fixture-' + ++session);
      send({ protocolVersion: '2025-11-25', serverInfo: { name: 'fixture', version: '1' }, capabilities });
    } else if (method === 'notifications/initialized') {
      res.writeHead(202); res.end();
    } else if (method === 'tools/list') {
      send({ tools: fixture.tools, ttlMs: 0, cacheScope: 'private' });
    } else if (method === 'tools/call') {
      fixture.callHook?.();
      if (fixture.hold) { res.once('close', () => fixture.disconnected++); return; }
      send(fixture.reply);
    } else { res.writeHead(404); res.end(); }
  });
  t.after(() => {
    server.closeAllConnections(); server.close();
    setDefaultCACertificates(previous);
  });
  const port = Number(process.env.FERAE_TEST_MCP_PORT ?? 0);
  await new Promise<void>((resolve, reject) => { server.on('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No MCP fixture address');
  fixture.origin = 'https://127.0.0.1:' + address.port;
  fixture.url = fixture.origin + '/mcp';
  return fixture;
}

/** Let only this test's outbound delegate reach its private HTTPS fixture. */
export async function delegatedMcpFixture(t: TestContext) {
  const remote = await mcpFixture(t);
  for (const name of ['TOOL_ALLOWED_ORIGINS', 'TOOL_ALLOWED_PRIVATE_ORIGINS']) {
    const previous = process.env[name];
    process.env[name] = remote.origin;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  return remote;
}
