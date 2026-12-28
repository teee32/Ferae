import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from './config.js';
import { requireUser } from './auth.js';
import { requireManager } from './access.js';
import { HttpError } from './errors.js';
import { array, bool, obj, str, type ContractMap } from './api-schema.js';

const defaultOrigins = ['https://api.openai.com', 'https://api.anthropic.com'];
export function normalizeModelOrigins(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100) throw new HttpError(400, 'invalid_origins', '最多配置 100 个模型服务器地址');
  return [...new Set(value.map((entry: unknown) => {
    if (typeof entry !== 'string' || entry.length > 2048) throw new HttpError(400, 'invalid_origin', '请填写有效的 HTTP(S) 服务器地址');
    let url: URL;
    try { url = new URL(entry.trim()); } catch { throw new HttpError(400, 'invalid_origin', '请填写完整服务器地址，例如 https://api.example.com'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
      throw new HttpError(400, 'invalid_origin', '服务器地址只包含协议、主机和端口，不包含路径、密码或查询参数');
    }
    if (['169.254.169.254', 'metadata.google.internal', 'metadata', '100.100.100.200'].includes(url.hostname)) throw new HttpError(400, 'invalid_origin', '该地址不可作为模型服务器');
    return url.origin;
  }))];
}

function originsFile(): string { return join(config.dataDir, 'local-model-origins.json'); }
export function allowedModelOrigins(): string[] {
  if (config.localMode) {
    try {
      const text = readFileSync(originsFile(), 'utf8');
      if (Buffer.byteLength(text) > 256 * 1024) return [];
      return normalizeModelOrigins(JSON.parse(text));
    } catch (error) {
      // A damaged policy must not silently reopen endpoints removed by the operator.
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') return [];
    }
  }
  return (process.env.MODEL_ALLOWED_ORIGINS ?? defaultOrigins.join(',')).split(',').map(item => item.trim()).filter(Boolean);
}

export async function registerModelOrigins(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/admin/model-origins', async request => {
    requireManager(requireUser(request));
    return { editable: config.localMode, origins: allowedModelOrigins() };
  });
  app.put('/api/v1/admin/model-origins', async request => {
    requireManager(requireUser(request));
    if (!config.localMode) throw new HttpError(403, 'operator_managed', '此服务器由部署配置管理模型地址，请联系部署管理员');
    const body = request.body as { origins?: unknown } | null;
    const origins = normalizeModelOrigins(body?.origins);
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${originsFile()}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(origins), { mode: 0o600, flag: 'wx' });
    await rename(temporary, originsFile());
    return { editable: true, origins };
  });
}

const policy = obj({ editable: bool, origins: array(str) }, ['editable', 'origins']);
export const modelOriginContracts: ContractMap = {
  'GET /admin/model-origins': { summary: 'Read operator-controlled model server origins', response: { 200: policy } },
  'PUT /admin/model-origins': { summary: 'Update model server origins for a local installation (administrator only)', body: obj({ origins: array(str) }, ['origins']), response: { 200: policy } },
};
