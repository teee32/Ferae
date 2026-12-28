#!/usr/bin/env node
// Client-side bridge only. No database, master key, application cookies or
// server configuration are loaded in this process. stdout is the MCP wire.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { externalSettings } from './client-settings.js';

const { endpoint, authorization } = externalSettings();
async function upstream<T>(signal: AbortSignal, run: (client: Client) => Promise<T>) {
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { redirect: 'error', headers: { authorization } },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  const client = new Client({ name: 'ferae-stdio', version: '2' }, {
    capabilities: {}, logger: {}, versionNegotiation: { mode: 'auto', probe: { maxRetries: 0 } },
    inputRequired: { autoFulfill: false },
  });
  try {
    await client.connect(transport, { signal, timeout: 10_000 });
    return await run(client);
  } catch {
    throw new Error('Ferae unavailable or authorization expired');
  } finally {
    await client.close().catch(() => {});
  }
}

serveStdio(() => {
  const server = new Server({ name: 'ferae', version: '2' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', (_, { mcpReq: { signal } }) =>
    upstream(signal, client => client.listTools(undefined, { signal, cacheMode: 'bypass' })));
  server.setRequestHandler('tools/call', ({ params: { name, arguments: args } }, { mcpReq: { signal } }) =>
    upstream(signal, client => client.callTool({ name, arguments: args ?? {} }, {
      signal, toolDefinition: { name, inputSchema: { type: 'object' } },
    })));
  return server;
}, { maxSubscriptions: 0, transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 2 * 1024 * 1024 }) });
