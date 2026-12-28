import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { Client, isInputRequiredResult, isJSONRPCRequest, parseJSONRPCMessage, type Transport } from '@modelcontextprotocol/client';
import { HttpError } from '../../errors.js';
import { outputSchemaMatches, schemaMatches, supportedOutputSchema, supportedSchema } from '../../plugins/schema.js';
import { validTaskJson } from '../../research/task-json.js';
import { canonicalJson, digest } from '../../research/text.js';
import { limits } from './manifest.js';
import { hasLiteralCredential, sensitiveOutput } from './credentials.js';
import type { StdioReport, StdioRequest } from './types.js';

type Process = ChildProcessByStdio<Writable, Readable, null>;
type Guard = { check: () => Promise<void>; signal: AbortSignal };
const invalid = () => new HttpError(422, 'plugin_stdio_invalid', 'stdio 服务器没有返回受支持的 MCP 响应');

// The SDK's ordinary StdioClientTransport launches a process, adds default host
// environment variables and may start a second probe process. Use the official
// protocol client over the one already sandboxed, metered stream instead.
function transportFor(child: Process, { check, signal }: Guard) {
  let buffer: Buffer = Buffer.alloc(0);
  let bytes = 0;
  let messages = 0;
  let closed = false;
  let failure: HttpError | undefined;
  // The SDK distinguishes stdio from HTTP by the public process fields.
  // A legacy stdio server can ignore pre-initialize discovery. Preserve the
  // SDK's stdio negotiation semantics without a second, unsandboxed spawn.
  const transport: Transport & Pick<Process, 'pid' | 'stderr'> = {
    pid: child.pid,
    stderr: child.stderr,
    async start() {
      child.stdin.on('error', fail);
      child.stdout.on('error', fail);
      child.once('close', () => { if (!closed) fail(); });
      child.stdout.on('data', (chunk: Buffer) => {
        if (closed) return;
        if ((bytes += chunk.length) > limits.streamBytes) return fail();
        buffer = Buffer.concat([buffer, chunk]);
        try {
          for (let end; (end = buffer.indexOf(10)) >= 0;) {
            const line = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end));
            buffer = buffer.subarray(end + 1);
            const value = JSON.parse(line);
            if (++messages > 512 || !validTaskJson(value)) return fail();
            const message = parseJSONRPCMessage(value);
            // No sampling, roots, elicitation or host tools are granted to the server.
            if (isJSONRPCRequest(message)) return fail();
            transport.onmessage?.(message);
          }
        } catch { fail(); }
      });
    },
    async send(message) {
      await check();
      signal.throwIfAborted();
      if (closed || !child.stdin.writable) throw invalid();
      const line = JSON.stringify(message) + '\n';
      if (Buffer.byteLength(line) > limits.streamBytes) throw invalid();
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(line, error => error ? reject(invalid()) : resolve());
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      child.stdin.end();
      transport.onclose?.();
    },
  };
  function fail() {
    if (closed) return;
    failure = invalid();
    transport.onerror?.(failure);
    void transport.close();
  }
  return { transport, failure: () => failure };
}

export async function communicate(child: Process, request: StdioRequest, guard: Guard): Promise<StdioReport> {
  const { transport, failure } = transportFor(child, guard);
  const client = new Client({ name: 'ferae', version: '1' }, {
    capabilities: {}, logger: {}, enforceStrictCapabilities: true,
    versionNegotiation: { mode: 'auto', probe: { timeoutMs: 1500, maxRetries: 0 } },
    inputRequired: { autoFulfill: false }, listMaxPages: 8,
    jsonSchemaValidator: { getValidator() { throw invalid(); } },
  });
  const { signal } = guard;
  try {
    await client.connect(transport, { signal });
    const { tools } = await client.listTools(undefined, { signal, cacheMode: 'bypass' });
    if (failure() || tools.length > 128 || new Set(tools.map(t => t.name)).size !== tools.length) throw invalid();
    if (hasLiteralCredential(JSON.stringify(tools))) throw sensitiveOutput();
    tools.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const report: StdioReport = { catalog_digest: digest(canonicalJson(tools)), tools: [], unsupported: [] };
    for (const { name, description, inputSchema, outputSchema } of tools) {
      if (!/^[a-zA-Z0-9_.-]{1,128}$/u.test(name) || (description?.length ?? 0) > 4096) throw invalid();
      if (!supportedSchema(inputSchema) || (outputSchema && !supportedOutputSchema(outputSchema))) {
        report.unsupported.push(name);
        continue;
      }
      report.tools.push({ name, description: description ?? '', inputSchema, ...(outputSchema && { outputSchema }) });
    }
    if (request.action === 'list') return report;
    if (request.action !== 'call' || request.catalog_digest !== report.catalog_digest) {
      throw new HttpError(409, 'plugin_catalog_changed', 'stdio 工具目录已变更，请重新审阅');
    }
    const tool = report.tools.find(t => t.name === request.name);
    if (!tool || !validTaskJson(request.arguments) || !schemaMatches(tool.inputSchema, request.arguments)) {
      throw new HttpError(400, 'arguments_invalid', '工具或参数不符合授权目录');
    }
    await guard.check();
    const result = await client.callTool({ name: request.name, arguments: request.arguments }, {
      signal, allowInputRequired: true,
      toolDefinition: { name: request.name, inputSchema: { type: 'object' } },
    });
    if (isInputRequiredResult(result)) throw new HttpError(409, 'input_required_unsupported', '不允许服务器反向请求');
    if (!result.isError && !outputSchemaMatches(tool.outputSchema, result.structuredContent)) throw invalid();
    const text = result.content.filter(item => item.type === 'text').map(item => item.text);
    if (!result.isError && result.structuredContent !== undefined) text.push(JSON.stringify(result.structuredContent));
    report.text = text.join('\n');
    if (result.isError) report.error = 'tool_error';
    if (Buffer.byteLength(report.text) > limits.streamBytes || failure()) throw invalid();
    // Content blocks can split an auth header or key. Never send a partially
    // redacted result or catalog to the next agent as a successful tool call.
    if (hasLiteralCredential(report.text) || (text.length > 1 && hasLiteralCredential(text.join('')))) {
      if (!result.isError) throw sensitiveOutput();
      report.text = '[已隐藏含凭据的诊断信息]';
    }
    return report;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof HttpError) throw error;
    throw invalid();
  } finally {
    await client.close().catch(() => {});
    await transport.close();
  }
}
