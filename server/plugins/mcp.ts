import type { Client as McpClient } from '@modelcontextprotocol/client';
import { HttpError } from '../errors.js';
import { outputSchemaMatches, schemaMatches, supportedOutputSchema, supportedSchema } from './schema.js';
import { mcpTransport, rejectReflection, inputRequired, invalidResponse, transportError, type McpConnection, type McpMeter } from './mcp-transport.js';

export { assertAllowedOrigin, type McpConnection, type McpMeter } from './mcp-transport.js';
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}
interface Limits { signal: AbortSignal; timeout_ms: number; max_output_bytes: number; egress_bytes: number }
type McpSdk = typeof import('@modelcontextprotocol/client');

// No shared client, cache, credentials or session ID between operations.
async function session<T>(connection: McpConnection, operation: 'tools/list' | 'tools/call',
  signal: AbortSignal, timeout: number, meter: McpMeter,
  run: (client: McpClient, signal: AbortSignal, sdk: McpSdk) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const deadline = AbortSignal.timeout(timeout);
  const active = AbortSignal.any([signal, deadline]);
  const http = mcpTransport(connection, active, meter, operation);
  // Load the protocol implementation only for a permitted request. The first
  // import counts toward the same deadline as connection and response.
  const sdk = await import('@modelcontextprotocol/client');
  signal.throwIfAborted();
  if (deadline.aborted) throw new HttpError(504, 'call_timeout', '远程工具响应超时');
  const { Client, SdkError, SdkErrorCode, StreamableHTTPClientTransport } = sdk;
  const transport = new StreamableHTTPClientTransport(http.endpoint, {
    fetch: http.fetch, requestInit: { redirect: 'error' },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  const client = new Client({ name: 'ferae', version: '1' }, {
    capabilities: {}, logger: {}, enforceStrictCapabilities: true,
    versionNegotiation: { mode: 'auto', probe: { timeoutMs: timeout, maxRetries: 0 } },
    inputRequired: { autoFulfill: false }, listMaxPages: 8,
    // The host validates the pinned safe subset, never compile remote schemas.
    jsonSchemaValidator: { getValidator() { throw invalidResponse(); } },
  });
  try {
    await client.connect(transport, { signal: active, timeout });
    const result = await run(client, active, sdk);
    active.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new HttpError(504, 'call_timeout', '远程工具响应超时');
    if (http.failure()) throw http.failure();
    if (error instanceof HttpError) throw error;
    if (error instanceof SdkError && (error.code === SdkErrorCode.InvalidResult ||
        error.code === SdkErrorCode.ListPaginationExceeded || error.code === SdkErrorCode.UnsupportedResultType)) throw invalidResponse();
    throw transportError();
  } finally { await client.close().catch(() => {}); }
}

export async function discoverTools(connection: McpConnection, signal: AbortSignal,
  meter: McpMeter = { egress_bytes: 131072, used: 0 }): Promise<McpTool[]> {
  return session(connection, 'tools/list', signal, 30_000, meter, async (client, active) => {
    const { tools } = await client.listTools(undefined, { signal: active, cacheMode: 'bypass' });
    const names = new Set<string>();
    if (tools.length > 256) throw invalidResponse();
    const catalog = tools.map(({ name, description, inputSchema, outputSchema }) => {
      if (names.has(name) || !name || name.length > 128 || (description?.length ?? 0) > 4096 ||
          !supportedSchema(inputSchema) || (outputSchema && !supportedOutputSchema(outputSchema))) throw invalidResponse();
      names.add(name);
      return { name, description: description ?? '', inputSchema, ...(outputSchema ? { outputSchema } : {}) };
    });
    rejectReflection(catalog, connection.secret);
    return catalog.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  });
}

export async function callRemoteTool(connection: McpConnection, tool: McpTool, args: Record<string, unknown>, options: Limits) {
  if (!schemaMatches(tool.inputSchema, args)) throw new HttpError(400, 'arguments_invalid', '远程工具参数不符合授权目录');
  const meter = { egress_bytes: options.egress_bytes, used: 0 };
  return session(connection, 'tools/call', options.signal, options.timeout_ms, meter, async (client, active, sdk) => {
    const result = await client.callTool({ name: tool.name, arguments: args }, {
      signal: active, allowInputRequired: true,
      // A supplied definition suppresses the SDK's automatic tools/list and
      // HEADER_MISMATCH retry. No parameter-to-HTTP-header mirroring.
      toolDefinition: { name: tool.name, inputSchema: { type: 'object' } },
    });
    if (sdk.isInputRequiredResult(result)) throw inputRequired();
    if (!result.isError && !outputSchemaMatches(tool.outputSchema, result.structuredContent)) throw invalidResponse();
    const texts = result.content.filter(item => item.type === 'text').map(item => item.text);
    if (!result.isError && result.structuredContent !== undefined) texts.push(JSON.stringify(result.structuredContent));
    const content = texts.join('\n');
    rejectReflection(content, connection.secret);
    const bytes = Buffer.from(content);
    const text = new TextDecoder().decode(bytes.subarray(0, options.max_output_bytes), { stream: true });
    return { text, truncated: bytes.length > options.max_output_bytes, egress_bytes: meter.used, ...(result.isError ? { error: 'tool_error' } : {}) };
  });
}
