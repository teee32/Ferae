import { z } from 'zod';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { getProfile, type Profile } from './store.js';
import { resolveProvider } from './runtime.js';

export const capabilityInput = z.object({
  context_window: z.number().int().min(1024).max(10_000_000).nullable().optional(),
  max_output_tokens: z.number().int().min(1).max(1_000_000).nullable().optional(),
  vision: z.boolean().nullable().optional(),
  tools: z.boolean().nullable().optional(),
}).strict();
type Values = z.infer<typeof capabilityInput>;
export interface ModelCapabilities {
  provider_id: string; revision_id: string; model: string;
  context_window: number | null; max_output_tokens: number | null; vision: boolean | null; tools: boolean | null;
  source: 'unknown' | 'manual' | 'provider';
}

/** Deliberately only accept explicit metadata. A model name is not a capability claim. */
export function parseModelCapabilities(value: unknown): Values {
  if (!value || typeof value !== 'object') return {};
  const item = value as Record<string, unknown>;
  const output: Values = {};
  const capacity = item.context_window ?? item.context_length ?? item.max_input_tokens;
  if (typeof capacity === 'number' && Number.isInteger(capacity) && capacity >= 1024 && capacity <= 10_000_000) output.context_window = capacity;
  const maximum = item.max_output_tokens;
  if (typeof maximum === 'number' && Number.isInteger(maximum) && maximum > 0 && maximum <= 1_000_000) output.max_output_tokens = maximum;
  const modalities = item.modalities && typeof item.modalities === 'object' ? (item.modalities as Record<string, unknown>).input : item.input_modalities;
  if (Array.isArray(modalities) && modalities.every(entry => typeof entry === 'string')) output.vision = modalities.includes('image');
  else if (typeof item.vision === 'boolean') output.vision = item.vision;
  const capabilities = item.capabilities;
  if (typeof item.tools === 'boolean') output.tools = item.tools;
  else if (Array.isArray(capabilities) && capabilities.every(entry => typeof entry === 'string') && capabilities.includes('tools')) output.tools = true;
  else if (capabilities && typeof capabilities === 'object' && 'tools' in capabilities && typeof capabilities.tools === 'boolean') output.tools = capabilities.tools;
  return output;
}

function merge(profile: Profile, manual: Values = {}, discovered: Values = {}): ModelCapabilities {
  const values = { ...discovered, ...manual };
  return { provider_id: profile.id, revision_id: profile.revision_id, model: profile.model,
    context_window: values.context_window ?? null, max_output_tokens: values.max_output_tokens ?? null, vision: values.vision ?? null, tools: values.tools ?? null,
    source: Object.keys(manual).length ? 'manual' : Object.keys(discovered).length ? 'provider' : 'unknown' };
}

export async function getModelCapabilities(user: User, providerId: string, revisionId?: string): Promise<ModelCapabilities> {
  const profile = await getProfile(user, providerId, revisionId);
  const row = (await db.query<{ manual: Values; discovered: Values }>('SELECT manual,discovered FROM provider_model_capabilities WHERE user_id=$1 AND provider_revision_id=$2', [user.id, profile.revision_id])).rows[0];
  return merge(profile, row?.manual, row?.discovered);
}

export async function requireToolCapabilities(user: User, providerId: string, revisionId: string): Promise<ModelCapabilities> {
  const capabilities = await getModelCapabilities(user, providerId, revisionId);
  if (capabilities.tools !== true) throw new HttpError(409, 'tools_capability_required', '请在模型连接中刷新或明确确认此版本支持工具调用');
  return capabilities;
}

export async function setModelCapabilities(user: User, providerId: string, value: unknown): Promise<ModelCapabilities> {
  const parsed = capabilityInput.extend({ revision_id: z.uuid().optional() }).safeParse(value);
  if (!parsed.success) throw new HttpError(400, 'invalid_capabilities', '请提供有效的上下文容量、输出限制、图像输入和工具调用能力');
  const profile = await getProfile(user, providerId);
  const { revision_id, ...manual } = parsed.data;
  if (revision_id && revision_id !== profile.revision_id) throw new HttpError(409, 'version_conflict', '模型连接已更新，请重新确认能力');
  if (parsed.data.context_window && parsed.data.max_output_tokens && parsed.data.max_output_tokens >= parsed.data.context_window) throw new HttpError(400, 'invalid_capabilities', '输出限制必须小于上下文容量');
  await db.query(`INSERT INTO provider_model_capabilities(user_id,provider_revision_id,manual) VALUES($1,$2,$3)
    ON CONFLICT(user_id,provider_revision_id) DO UPDATE SET manual=EXCLUDED.manual,updated_at=now()`, [user.id, profile.revision_id, JSON.stringify(manual)]);
  return getModelCapabilities(user, providerId, profile.revision_id);
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new HttpError(502, 'model_metadata_failed', '模型服务未返回元数据');
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const item = await reader.read(); if (item.done) break;
      size += item.value.length;
      if (size > 1024 * 1024) throw new HttpError(502, 'model_metadata_failed', '模型元数据超过大小限制');
      chunks.push(item.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

/** Explicit refresh only: opening a sidebar never makes a network or model request. */
export async function refreshModelCapabilities(user: User, providerId: string): Promise<ModelCapabilities> {
  const provider = await resolveProvider(user.id, { provider_id: providerId });
  const base = provider.base_url.replace(/\/+$/, '');
  const nativeOllama = provider.protocol === 'ollama' && !base.endsWith('/v1');
  const url = nativeOllama ? base + '/api/show' : provider.protocol === 'anthropic' ? base.replace(/\/v1$/, '') + '/v1/models'
    : base + '/models';
  try {
    const headers: Record<string, string> = provider.protocol === 'anthropic'
      ? { 'x-api-key': provider.api_key, 'anthropic-version': '2023-06-01' }
      : { authorization: `Bearer ${provider.api_key || 'local-no-key'}` };
    const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15_000),
      ...(nativeOllama ? { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ model: provider.model }) } : {}) });
    if (!response.ok) throw new HttpError(502, 'model_metadata_failed', `模型元数据接口返回 HTTP ${response.status}`);
    const result = await boundedJson(response) as { data?: unknown[] };
    if (!nativeOllama && !Array.isArray(result?.data)) throw new HttpError(502, 'model_metadata_failed', '模型元数据接口未返回模型列表');
    const model = nativeOllama ? result : result.data?.find(value => value && typeof value === 'object' && (value as Record<string, unknown>).id === provider.model);
    if (!model) throw new HttpError(502, 'model_metadata_missing', '模型列表中未找到当前模型，可手动填写能力');
    const discovered = parseModelCapabilities(model);
    // Bind metadata to the exact immutable endpoint/model revision, including its port.
    await db.query(`INSERT INTO provider_model_capabilities(user_id,provider_revision_id,discovered) VALUES($1,$2,$3)
      ON CONFLICT(user_id,provider_revision_id) DO UPDATE SET discovered=EXCLUDED.discovered,updated_at=now()`, [user.id, provider.revision_id, JSON.stringify(discovered)]);
    return getModelCapabilities(user, providerId, provider.revision_id);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'model_metadata_failed', '无法读取模型能力，请检查地址、授权和网络，或手动填写');
  }
}
