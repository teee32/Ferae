import { feraeSetting } from '../../environment.js';
import { lookup } from 'node:dns/promises';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { basename, dirname, isAbsolute, join } from 'node:path';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { json } from '../../plugins/adapter-input.js';
import { digest } from '../../research/text.js';

export const ecosystems = [
  'agent-plugin', 'agent-skill', 'claude-plugin', 'claude-marketplace', 'codex-plugin',
  'codex-marketplace', 'mcp-registry', 'mcp', 'opencode',
] as const;
export type Ecosystem = typeof ecosystems[number];
export const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const selector = z.string().min(1).max(1024).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const filename = z.string().max(255).regex(/^(?:SKILL\.md|opencode\.jsonc|[\w.-]+\.(?:json|zip|tgz|tar\.gz))$/);
export const version = z.string().min(1).max(128);
export const repo = z.string().regex(/^[a-zA-Z0-9][\w-]{0,38}\/[\w-][\w.-]{0,99}$/);
export const commit = z.string().regex(/^[a-f0-9]{40}$/);
const common = {
  id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/).refine(id => id !== 'upload'),
  title: z.string().min(1).max(180), description: z.string().max(1024).default(''),
  ecosystem: z.enum(ecosystems), version, sha256: sha, entry: selector.optional(),
};
const path = z.string().max(1024).regex(/^(?:[\w-][\w.-]*\/){0,8}[\w.-]+$/)
  .refine(p => filename.safeParse(basename(p)).success);
const source = z.discriminatedUnion('source', [
  z.strictObject({ ...common, source: z.literal('local'), path }),
  z.strictObject({ ...common, source: z.literal('github'), repo, commit }),
  z.strictObject({ ...common, source: z.literal('https'), url: z.string().max(2048), filename, private: z.boolean().default(false) }),
]);
const config = z.strictObject({ schema_version: z.literal(1), sources: z.array(source).max(256) });
export type Source = z.infer<typeof source>;
export const maxArchive = 64 * 1024 ** 2;
const misconfigured = () => new HttpError(503, 'plugin_source_configuration', '请检查目录文件、来源地址、版本与摘要');
const denied = () => new HttpError(403, 'plugin_source_denied', '此插件来源或地址不允许访问');
const transport = () => new HttpError(502, 'plugin_source_unavailable', '无法安全下载插件，请核对来源或导入已验证的本地归档');
export const tooLarge = () => new HttpError(413, 'plugin_package_too_large', '插件归档超过限制');
export const changed = () => new HttpError(409, 'plugin_source_changed', '来源、版本、条目或摘要不一致，请重新审核目录');

// Operator paths only. Never join a browser or manifest field to a host directory.
// The approved directory must be read-only to uploaders. Also verify the opened
// file descriptor on Linux so a swapped parent cannot redirect our read.
async function readFile(path: string, limit: number) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw denied();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (process.platform === 'linux' && await realpath('/proc/self/fd/' + handle.fd) !== path) throw denied();
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw denied();
    if (stat.size > limit) throw tooLarge();
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== stat.size) throw changed();
    return data;
  } finally { await handle.close(); }
}

export async function sources() {
  const file = feraeSetting('PLUGIN_CATALOG_FILE');
  if (!file) return [];
  try {
    const bytes = await readFile(file, 1024 ** 2);
    const { sources } = config.parse(json(new Map([['catalog.json', bytes]]), 'catalog.json'));
    if (new Set(sources.map(row => row.id)).size !== sources.length) throw misconfigured();
    for (const item of sources) if (item.source === 'https') approved(item.url);
    return sources;
  } catch { throw misconfigured(); }
}

export function listing(s: Source) {
  const { id, title, description, ecosystem, version, sha256, source, entry } = s;
  return { id, title, description, ecosystem, version, sha256, source, entry,
    ...(s.source === 'github' && { commit: s.commit, repo: s.repo }) };
}

function approved(value: string) {
  if (!URL.canParse(value) || /[\\\s?#]/u.test(value)) throw denied();
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password ||
      ['metadata', 'metadata.google.internal', 'metadata.azure.internal', 'metadata.tencentyun.com'].includes(host.replace(/\.+$/, ''))) {
    throw denied();
  }
  return { url, host };
}

export function allowedAddress(address: string, allowPrivate: boolean) {
  const ip = ipaddr.process(address);
  if (['169.254.169.254', '169.254.170.2', '100.100.100.200', '168.63.129.16', 'fd00:ec2::254'].includes(ip.toString())) return false;
  if (ip.range() === 'unicast') return ip.kind() === 'ipv4' || (ip.toByteArray()[0] & 0xe0) === 0x20;
  return allowPrivate && ['loopback', 'private', 'uniqueLocal'].includes(ip.range());
}

async function download(value: string, allowPrivate: boolean) {
  const { url, host } = approved(value);
  const family = isIP(host);
  const signal = AbortSignal.timeout(20_000);
  const answers = family ? [{ address: host, family }] : await Promise.race([
    lookup(host, { all: true }),
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(transport()), { once: true })),
  ]);
  if (!answers.length || answers.some(a => !allowedAddress(a.address, allowPrivate))) throw denied();
  const first = answers[0];
  // No environment proxy, agent pooling, cookies, redirects, ambient auth or
  // decompression. Pin a checked address but preserve SNI and TLS host checks.
  const response = await new Promise<IncomingMessage>((accept, reject) => {
    const req = request(url, { signal, method: 'GET', agent: false, rejectUnauthorized: true, family: first.family,
      lookup: (_host, _options, callback) => callback(null, first.address, first.family),
      headers: { 'accept-encoding': 'identity' } }, accept);
    req.once('error', reject);
    req.end();
  });
  const encoding = response.headers['content-encoding'];
  if (response.statusCode !== 200 || (encoding && encoding !== 'identity')) {
    response.destroy();
    throw transport();
  }
  if (Number(response.headers['content-length']) > maxArchive) { response.destroy(); throw tooLarge(); }
  const chunks: Buffer[] = [];
  let count = 0;
  for await (const chunk of response) {
    if ((count += chunk.length) > maxArchive) throw tooLarge();
    chunks.push(chunk);
  }
  if (!response.complete) throw transport();
  return Buffer.concat(chunks, count);
}

export async function retrieve(s: Source, expected: string) {
  if (expected !== s.sha256) throw changed();
  try {
    const data = s.source === 'local'
      ? await readFile(join(dirname(feraeSetting('PLUGIN_CATALOG_FILE')!), s.path), maxArchive)
      : s.source === 'github' ? await download(`https://codeload.github.com/${s.repo}/zip/${s.commit}`, false)
        : await download(s.url, s.private);
    if (digest(data) !== s.sha256) throw changed();
    return { data, filename: s.source === 'local' ? basename(s.path) : s.source === 'github' ? 'source.zip' : s.filename };
  } catch (error) { throw error instanceof HttpError ? error : transport(); }
}

let active = 0;
export async function bounded<T>(fn: () => Promise<T>) {
  if (active >= 2) throw new HttpError(429, 'plugin_import_busy', '正在检查其他插件，请稍后重试');
  active++;
  try { return await fn(); } finally { active--; }
}
