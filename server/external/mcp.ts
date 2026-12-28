import { createMcpHandler, Server, type Tool } from '@modelcontextprotocol/server';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import { inProject } from '../research/science/evidence.js';
import type { Executor } from '../runs/executor.js';
import { audit, type Principal } from './clients.js';
import { checkClientExpiry } from './guard.js';
import { invokeExternal } from './operations.js';
import { names, operations } from './schemas.js';

const catalog = names.map(name => {
  const { input, description, scope } = operations[name];
  const inputSchema = z.toJSONSchema(input, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'];
  return { scope, tool: { name, description, inputSchema } };
});

function projectServer(actor: Principal, executors: readonly Executor[]) {
  // Use the low-level handler so discovery and calls use exactly the same
  // operation schemas, errors, auditing and strict validation as the REST API.
  const server = new Server({ name: 'ferae', version: '2' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => {
    const tools = catalog.filter(item => actor.grant.scopes.includes(item.scope)
      && (item.tool.name!=='cancel_workflow'||actor.grant.scopes.includes('run.cancel'))).map(item => item.tool);
    // Discovery has no per-tool scope, but the same client deadline applies.
    try {
      await inProject(actor.user, actor.grant.project_id, true, async ({ client }) => {
        await audit(client, actor.grant, 'mcp', 'tools/list', 'ok');
        await checkClientExpiry(client, actor.grant.id);
      });
    } catch (error) {
      await audit(db, actor.grant, 'mcp', 'tools/list', error instanceof HttpError ? error.code : 'failed');
      throw error;
    }
    return { tools };
  });
  server.setRequestHandler('tools/call', async ({ params }) => {
    try {
      const result = await invokeExternal(actor, 'mcp', { name: params.name, arguments: params.arguments ?? {} }, executors);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const failure = error instanceof HttpError
        ? { code: error.code, message: error.message }
        : { code: 'external_failure', message: '操作未完成，请检查授权和任务状态' };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure) }] };
    }
  });
  return server;
}

export async function serveMcp(
  request: FastifyRequest, reply: FastifyReply, actor: Principal, executors: readonly Executor[],
) {
  const headers = new Headers();
  // The SDK needs protocol headers, never the issuer's cookie or bearer.
  for (const [name, value] of Object.entries(request.headers)) {
    if ((name === 'accept' || name === 'content-type' || name.startsWith('mcp-')) && typeof value === 'string')
      headers.set(name, value);
  }
  // One authenticated request per handler, no connection pools or cached
  // principals. Expose no subscription bus or background poller.
  const handler = createMcpHandler(() => projectServer(actor, executors), {
    legacy: 'stateless', responseMode: 'json', logger: {}, maxSubscriptions: 0,
  });
  try {
    const req = new Request(config.publicOrigin + '/api/v1/external/mcp', { method: 'POST', headers });
    const response = await handler.fetch(req, { parsedBody: request.body });
    reply.code(response.status);
    for (const [name, value] of response.headers) {
      if (name === 'content-type' || name.startsWith('mcp-')) reply.header(name, value);
    }
    // Sending an empty Buffer would label the notification receipt as a binary file.
    const bytes = Buffer.from(await response.arrayBuffer());
    return reply.send(bytes.length ? bytes : undefined);
  } finally {
    await handler.close();
  }
}
