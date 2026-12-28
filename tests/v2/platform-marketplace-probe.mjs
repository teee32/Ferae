// Manual diagnostics only. Never forward user input, credentials or Reading
// session headers. Keep the machine's original outbound proxy and CA policy.
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { promisify } from 'node:util';
import { discoverTools } from '../../server/plugins/mcp.js';
import { decodeMcpEvent, eventContentType } from '../../server/plugins/mcp-single-event.js';

export const learn = 'https://learn.microsoft.com/api/mcp';
const exa = 'https://mcp.exa.ai/mcp?client=agent-plugin';
export const protocolVersion = '2025-11-25';
export const toolName = 'microsoft_docs_search';
export const publicQuery = 'Azure Functions triggers';
const operations = new Map([
  ['server/discover', {}],
  ['initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'vibe-catalog-compatibility', version: '1.0.0' } }],
  ['notifications/initialized', {}],
  ['tools/list', {}],
  ['tools/call', { name: toolName, arguments: { query: publicQuery } }],
]);

export async function nativeDiscovery(url = learn) {
  if (url !== learn && url !== exa) throw new Error('Unexpected origin');
  const events = channel('http.client.request.start');
  const observations = { dns_checked: false, connected: false, secured: false };
  const capture = ({ request }) => {
    if (request.host !== new URL(url).hostname) return;
    request.once('error', error => { observations.socket_error = error.code; });
    request.socket?.once('connect', () => { observations.connected = true; });
    request.socket?.once('secureConnect', () => { observations.secured = true; });
  };
  const previous = [process.env.TOOL_ALLOWED_ORIGINS, process.env.TOOL_ALLOWED_PRIVATE_ORIGINS];
  try {
    events.subscribe(capture);
    delete process.env.TOOL_ALLOWED_PRIVATE_ORIGINS;
    process.env.TOOL_ALLOWED_ORIGINS = new URL(url).origin;
    const tools = await discoverTools({ url, headers: {}, beforeSend: async () => { observations.dns_checked = true; } },
      AbortSignal.timeout(15_000));
    observations.tools = tools.length;
  } catch (error) { observations.error = error.code ?? 'unavailable'; }
  finally {
    events.unsubscribe(capture);
    for (const [i, key] of ['TOOL_ALLOWED_ORIGINS', 'TOOL_ALLOWED_PRIVATE_ORIGINS'].entries()) {
      if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
    }
  }
  return observations;
}

export function outboundEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE)$/i.test(key)));
}

// Only fixed, public requests. In particular, no caller-supplied arguments,
// address, client id, headers, protocol metadata or request id go upstream.
async function rpc(url, method, signal) {
  if (!operations.has(method) || url !== learn && url !== exa || url === exa && method === 'tools/call') {
    throw new Error('Not a public test operation');
  }
  const notification = method === 'notifications/initialized';
  const message = JSON.stringify({ jsonrpc: '2.0', id: notification ? undefined : 1, method, params: operations.get(method) });
  const { stdout } = await promisify(execFile)('curl', [
    '--disable', '--proto', '=https', '--silent', '--show-error', '--max-time', '20', '--max-filesize', '2097152',
    '-H', 'Content-Type: application/json', '-H', 'Accept: application/json, text/event-stream',
    '-H', 'MCP-Protocol-Version: ' + protocolVersion, '--data-binary', message, '--write-out', '\n%{response_code}\t%{content_type}', url,
  ], { maxBuffer: 2097152 + 256, encoding: 'buffer', env: outboundEnvironment(), signal });
  // Preserve the exact framing, UTF-8 and final blank line for production's
  // parser. Only curl's separately appended status line is removed.
  const separator = stdout.lastIndexOf(10);
  if (separator < 0) throw new Error('Missing HTTP status');
  const [status, raw = ''] = stdout.subarray(separator + 1).toString().split('\t');
  const type = raw.split(';')[0].trim().toLowerCase();
  const metadata = { method, status, type };
  const payload = stdout.subarray(0, separator);
  if (notification && status === '202' && !payload.length) return metadata;
  const event = eventContentType.test(raw.trim());
  if (status !== '200' || !event && type !== 'application/json') throw new Error('HTTP ' + status);
  const response = event ? decodeMcpEvent(payload, 1)?.reply
    : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  if (response?.jsonrpc !== '2.0' || response.id !== 1 || response.method || (!response.error && !response.result)) {
    throw new Error('Unexpected JSON-RPC envelope');
  }
  return { ...metadata, response };
}

export const learnRequest = (method, signal) => rpc(learn, method, signal);

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  for (const url of [learn, exa]) {
    const host = new URL(url).host;
    console.log('Reading', host, await nativeDiscovery(url));
    try {
      const run = async method => {
        const { status, type, response } = await rpc(url, method);
        console.log('curl', host, method, status, type);
        if (response?.error || response?.result?.isError) throw new Error('RPC error');
        return response?.result;
      };
      const init = await run('initialize');
      if (init.protocolVersion !== protocolVersion) throw new Error('Protocol mismatch');
      await run('notifications/initialized');
      const { tools } = await run('tools/list');
      console.log('curl', host, tools.length, 'tools');
      if (url === learn && tools.some(t => t.name === toolName && t.inputSchema?.properties?.query?.type === 'string')) {
        const result = await run('tools/call');
        console.log('curl', host, result.content.length, 'content blocks');
      }
    } catch (error) { console.log('curl', host, /^HTTP \d+/.exec(error.message)?.[0] ?? 'stopped'); }
  }
}
