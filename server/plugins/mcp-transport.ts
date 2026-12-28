import { hasUrlCredentials } from './credential-fields.js';
import dns from 'node:dns/promises';
import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { FetchLike } from '@modelcontextprotocol/client';
import { HttpError } from '../errors.js';
import { decodeMcpEvent, eventContentType, responseByteLimit } from './mcp-single-event.js';

export interface McpConnection { url: string; headers: Record<string, string>; secret?: string; beforeSend?: () => Promise<void> }
export interface McpMeter { egress_bytes: number; used: number }

const denied = () => new HttpError(403, 'plugin_origin_not_allowed', '远程工具地址未获准访问');
export const invalidResponse = () => new HttpError(502, 'plugin_response_invalid', '远程工具返回了不受支持的内容');
export const transportError = () => new HttpError(502, 'transport_error', '无法安全连接远程工具');
export const inputRequired = () => new HttpError(409, 'input_required_unsupported', '远程工具要求继续交互，本任务不提供该能力');

function listed(origin: string, setting?: string) {
  return !!setting?.split(',').some(item => {
    const entry = item.trim();
    return entry === origin || entry === origin + '/';
  });
}

function addressAllowed(address: string, origin: string) {
  const ip = ipaddr.process(address); // collapse IPv4-mapped IPv6 before range checks
  if (['169.254.169.254', '169.254.170.2', '100.100.100.200', '168.63.129.16', 'fd00:ec2::254'].includes(ip.toString())) return false;
  if (ip.range() === 'unicast') return ip.kind() === 'ipv4' || (ip.toByteArray()[0] & 0xe0) === 0x20;
  return ['loopback', 'private', 'uniqueLocal', 'carrierGradeNat'].includes(ip.range()) &&
    listed(origin, process.env.TOOL_ALLOWED_PRIVATE_ORIGINS);
}

const hostnameOf = (url: URL) => url.hostname.replace(/^\[|\]$/gu, '');

export function assertAllowedOrigin(value: string): string {
  if (value.length > 2048 || /[\\\s]/u.test(value) || !URL.canParse(value)) throw denied();
  const url = new URL(value);
  try { decodeURIComponent(url.href); } catch { throw denied(); }
  const host = hostnameOf(url);
  if (url.protocol !== 'https:' || hasUrlCredentials(url) || url.hash ||
      ['metadata', 'metadata.google.internal', 'metadata.azure.internal', 'metadata.tencentyun.com'].includes(host.replace(/\.+$/u, '')) ||
      !listed(url.origin, process.env.TOOL_ALLOWED_ORIGINS) || (isIP(host) && !addressAllowed(host, url.origin))) throw denied();
  return url.origin;
}

// Validate every answer and pin one vetted address for the whole SDK operation.
// The connection still uses the original host for Host, SNI and TLS identity.
async function resolve(url: URL, signal: AbortSignal) {
  const host = hostnameOf(url);
  const family = isIP(host);
  if (family) return { address: host, family };
  let cancel: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(transportError());
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    const answers = await Promise.race([dns.lookup(host, { all: true }), cancelled]);
    if (!answers.length || answers.some(item => !addressAllowed(item.address, url.origin))) throw denied();
    return answers[0];
  } finally { signal.removeEventListener('abort', cancel!); }
}

const reserved = /^(?:host|cookie|set-cookie|connection|accept|accept-encoding|content-.*|proxy-.*|upgrade|te|expect|trailer|transfer-encoding|forwarded|x-forwarded-.*|mcp-.*)$/iu;

function staticHeaders(headers: McpConnection['headers']) {
  const values = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[a-zA-Z][\w-]{0,63}$/u.test(name) || reserved.test(name) || !/^[ -~]+$/u.test(value) ||
        value.length > 4096 || values.has(name)) throw denied();
    values.set(name, value);
  }
  return values;
}

export function rejectReflection(value: unknown, secret?: string) {
  if (secret && JSON.stringify(value).includes(JSON.stringify(secret).slice(1, -1))) throw invalidResponse();
}

export function mcpTransport(connection: McpConnection, signal: AbortSignal, meter: McpMeter, operation: 'tools/list' | 'tools/call') {
  assertAllowedOrigin(connection.url);
  const endpoint = new URL(connection.url);
  const headers = staticHeaders(connection.headers);
  if (connection.secret && decodeURIComponent(endpoint.href).includes(connection.secret)) throw denied();
  let address: Awaited<ReturnType<typeof resolve>> | undefined;
  let failure: HttpError | undefined;
  let calls = 0;
  let received = 0;

  const fetch: FetchLike = async (target, init) => {
    try {
      if (failure) throw failure;
      // The SDK may try to open a background GET after legacy initialization.
      // Never open a second channel, follow a redirect, or run auth discovery.
      if (init?.method === 'GET') return new Response(null, { status: 405 });
      if (new URL(target).href !== endpoint.href || init?.method !== 'POST' || typeof init.body !== 'string') throw denied();
      const body = init.body;
      const { method, id } = JSON.parse(body);
      if (!['server/discover', 'initialize', 'notifications/initialized', operation].includes(method)) throw denied();
      if (method === 'tools/call' && ++calls > 1) throw denied();
      const bytes = Buffer.byteLength(body);
      if (meter.used + bytes > meter.egress_bytes) throw new HttpError(409, 'budget_exhausted', '远程工具外发预算不足');
      const outgoing = new Headers(init.headers);
      headers.forEach((value, name) => outgoing.set(name, value));
      outgoing.set('content-length', String(bytes));
      const abort = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
      abort.throwIfAborted();
      address ??= await resolve(endpoint, abort);
      abort.throwIfAborted();
      await connection.beforeSend?.();
      abort.throwIfAborted();
      assertAllowedOrigin(endpoint.href);
      const pinned = address;
      if (!addressAllowed(pinned.address, endpoint.origin)) throw denied();
      const response = await new Promise<IncomingMessage>((accept, reject) => {
        const req = request(endpoint, {
          method: 'POST', headers: Object.fromEntries(outgoing), agent: false, rejectUnauthorized: true,
          signal: abort, family: pinned.family, lookup: (_host, _opts, callback) => callback(null, pinned.address, pinned.family),
        }, accept);
        req.once('error', reject);
        meter.used += bytes;
        req.end(body);
      });
      const status = response.statusCode ?? 0;
      if (![200, 202, 400].includes(status) || (status === 202 && method !== 'notifications/initialized') ||
          (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
        response.destroy();
        throw transportError();
      }
      // Never expose a stream to the SDK. Inspect the entire response before
      // releasing one matching JSON-RPC envelope, including HTTP error paths.
      const type = response.headers['content-type'] ?? '';
      const event = eventContentType.test(type.trim());
      if ((response.headersDistinct['content-type']?.length ?? 0) > 1 ||
          (event && (status !== 200 || id == null)) ||
          (!event && status !== 202 && type.split(';')[0].trim().toLowerCase() !== 'application/json') ||
          Number(response.headers['content-length']) > responseByteLimit - received) {
        response.destroy();
        throw invalidResponse();
      }
      const chunks: Buffer[] = [];
      for await (const chunk of response) {
        if ((received += chunk.length) > responseByteLimit) throw invalidResponse();
        chunks.push(chunk);
      }
      abort.throwIfAborted();
      if (!response.complete) throw invalidResponse();
      let payload = Buffer.concat(chunks);
      if (status !== 202) {
        let json;
        if (event) {
          const message = decodeMcpEvent(payload, id);
          if (!message || (connection.secret && message.data.includes(connection.secret))) throw invalidResponse();
          json = message.reply;
          payload = Buffer.from(message.data);
        } else {
          try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)); }
          catch { throw invalidResponse(); }
        }
        if (json?.result?.resultType === 'input_required') throw inputRequired();
        if (Array.isArray(json) || json?.method) throw invalidResponse();
        rejectReflection(json, connection.secret);
      } else if (payload.length) throw invalidResponse();
      const incoming = new Headers({ 'content-type': event ? 'application/json' : type });
      const session = response.headers['mcp-session-id'];
      if (typeof session === 'string') {
        rejectReflection(session, connection.secret);
        incoming.set('mcp-session-id', session);
      }
      return new Response(payload, { status, headers: incoming });
    } catch (error) {
      failure = error instanceof HttpError ? error : transportError();
      throw failure;
    }
  };
  return { endpoint, fetch, failure: () => failure };
}
