import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { db, type PoolClient } from '../db.js';
import { getProject } from '../access.js';
import { meteredMessage, reflectsExecutionKey, RejectedModelTurn, requireChatCompletion, requireResponseCompletion } from './response-guard.js';
import { HttpError } from '../errors.js';
import { allowExecutionEndpoint, getProfile, openExecutionKey, pruneTemporaryKeys, temporaryKeys, userById } from './store.js';
import type { Ciphertext, Profile } from './store.js';
import { anthropicMessages, chatMessages, messageText, responseMessages, validateModelMessages, type ModelMessage } from './model-parts.js';
export type { ModelMessage } from './model-parts.js';

type Selection = { grant_id?: string; provider_id?: string; project_id?: string; purpose?: 'chat' | 'embedding'; revision_id?: string; job_id?: string };
export type ResolvedProvider = Omit<Profile, 'id' | 'secret'> & { profile_id: string; user_id: string; api_key: string; grant_id: string; job_id?: string; project_id?: string };
export type ModelUsage = { input_tokens: number | null; output_tokens: number | null };

export async function selectProviderRevision(userId: string, options: Selection = {}): Promise<{ profile_id: string; revision_id: string }> {
  const user = await userById(userId);
  const purpose = options.purpose ?? 'chat';
  if (options.project_id) await getProject(user, options.project_id);
  let id = options.provider_id;
  if (!id) {
    const keys = [
      ...(options.project_id ? [`personal_project:${user.id}:${options.project_id}:${purpose}`] : []),
      `personal:${user.id}:-:${purpose}`,
      ...(options.project_id ? [`project:${user.workspace_id}:${options.project_id}:${purpose}`] : []),
      `workspace:${user.workspace_id}:-:${purpose}`,
    ];
    const selected = (await db.query<{ provider_id: string }>('SELECT provider_id FROM provider_defaults WHERE scope_key=ANY($1::text[]) ORDER BY array_position($1::text[],scope_key) LIMIT 1', [keys])).rows[0];
    id = selected?.provider_id;
  }
  if (!id) throw new HttpError(409, 'provider_required', `请先设置${purpose === 'embedding' ? '向量' : '分析'}模型连接`);
  const profile = await getProfile(user, id, options.revision_id);
  if (profile.purpose !== purpose) throw new HttpError(400, 'provider_purpose_mismatch', '模型用途不匹配');
  return { profile_id: profile.id, revision_id: profile.revision_id };
}

export async function resolveProvider(userId: string, options: Selection = {}): Promise<ResolvedProvider> {
  pruneTemporaryKeys();
  const selected = await selectProviderRevision(userId, options);
  const user = await userById(userId);
  const profile = await getProfile(user, selected.profile_id, selected.revision_id);
  allowExecutionEndpoint(profile.base_url);
  const grants = (await db.query<{ id: string; mode: 'temporary' | 'full'; encrypted_key: Ciphertext | null }>(`SELECT id,mode,encrypted_key FROM execution_grants WHERE revision_id=$1
    AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())
    AND EXISTS(SELECT 1 FROM users creator WHERE creator.id=created_by AND creator.active)
    AND (job_id IS NULL OR (job_id=$2 AND created_by=$3)) AND ($4::uuid IS NULL OR id=$4) ORDER BY created_at DESC`, [profile.revision_id, options.job_id ?? null, userId, options.grant_id ?? null])).rows;
  for (const grant of grants) {
    const key = grant.mode === 'full' && grant.encrypted_key ? openExecutionKey(grant.encrypted_key, grant.id) : temporaryKeys.get(grant.id)?.key;
    if (key === undefined) continue;
    const { id, secret: _secret, ...rest } = profile;
    void _secret;
    return { ...rest, profile_id: id, user_id: userId, api_key: key, grant_id: grant.id, ...(options.job_id ? { job_id: options.job_id } : {}), ...(options.project_id ? { project_id: options.project_id } : {}) };
  }
  throw new HttpError(409, 'authorization_required', '此配置尚未授权服务端执行，或临时授权已到期／服务已重启');
}

export async function assertProviderAccess(provider: ResolvedProvider): Promise<void> {
  pruneTemporaryKeys();
  const user = await userById(provider.user_id);
  if (provider.project_id) await getProject(user, provider.project_id);
  await getProfile(user, provider.profile_id, provider.revision_id);
  allowExecutionEndpoint(provider.base_url);
  const grant = (await db.query<{ mode: string }>(`SELECT mode FROM execution_grants WHERE id=$1 AND revision_id=$2 AND revoked_at IS NULL
    AND EXISTS(SELECT 1 FROM users creator WHERE creator.id=created_by AND creator.active)
    AND (expires_at IS NULL OR expires_at>now()) AND (job_id IS NULL OR (job_id=$3 AND created_by=$4))`, [provider.grant_id, provider.revision_id, provider.job_id ?? null, provider.user_id])).rows[0];
  if (!grant || (grant.mode === 'temporary' && !temporaryKeys.has(provider.grant_id))) throw new HttpError(409, 'authorization_required', '执行授权已撤销或失效');
}

/** Lock the exact interactive grant in the result transaction. Re-evaluate
 * deadlines after any wait for a profile, grant or creator lock. Queue-bound
 * grants have their own job/lease checks and never authorize these calls. */
export async function lockInteractiveGrant(
  client: PoolClient, workspaceId: string, provider: ResolvedProvider,
  deadlines: (string | null)[] = [],
): Promise<boolean> {
  const { rows: [grant] } = await client.query<{ expired: boolean; mode: string }>(`WITH locked AS MATERIALIZED (
    SELECT g.mode,g.expires_at FROM execution_grants g
    JOIN provider_profiles p ON p.id=g.provider_id JOIN users creator ON creator.id=g.created_by
    WHERE g.id=$1 AND g.revision_id=$2 AND p.id=$3 AND p.workspace_id=$4 AND (p.scope='workspace' OR p.owner_id=$5)
      AND p.deleted_at IS NULL AND creator.active AND g.revoked_at IS NULL AND g.job_id IS NULL
      FOR SHARE OF g,p,creator
    ) SELECT mode,EXISTS (
      SELECT 1 FROM unnest($6::timestamptz[]) AS x(deadline) WHERE deadline<=clock_timestamp()
    ) AS expired FROM locked WHERE expires_at IS NULL OR expires_at>clock_timestamp()`,
  [provider.grant_id, provider.revision_id, provider.profile_id, workspaceId, provider.user_id, deadlines]);
  if (!grant || (grant.mode === 'temporary' && (temporaryKeys.get(provider.grant_id)?.expires ?? 0) <= Date.now())) {
    throw new HttpError(409, 'authorization_required', '模型执行授权已变化');
  }
  return !grant.expired;
}

export function openAIClient(provider: ResolvedProvider, transport: typeof fetch = noRedirectFetch): OpenAI {
  const base = provider.base_url.replace(/\/+$/, '');
  return new OpenAI({ apiKey: provider.api_key || 'local-no-key', baseURL: base + (provider.protocol === 'ollama' && !base.endsWith('/v1') ? '/v1' : ''), maxRetries: 0, timeout: 120_000, logLevel: 'off', fetch: transport });
}

const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' });
export function anthropicClient(provider: ResolvedProvider, transport: typeof fetch = noRedirectFetch): Anthropic {
  return new Anthropic({ apiKey: provider.api_key, baseURL: provider.base_url.replace(/\/+$/, '').replace(/\/v1$/, ''), maxRetries: 0, timeout: 120_000, logLevel: 'off', fetch: transport });
}

async function record(provider: ResolvedProvider, start: number, status: string, usage?: ModelUsage): Promise<void> {
  await db.query('INSERT INTO model_usage(user_id,provider_id,revision_id,grant_id,model,purpose,input_tokens,output_tokens,latency_ms,status,project_id,job_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [provider.user_id, provider.profile_id, provider.revision_id, provider.grant_id, provider.model, provider.purpose, usage?.input_tokens ?? null, usage?.output_tokens ?? null, Date.now() - start, status, provider.project_id ?? null, provider.job_id ?? null]);
}

function modelError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
  if (status === 401 || status === 403) return new HttpError(502, 'model_auth_failed', '模型服务拒绝了凭据或权限');
  // Definitive client-side refusals carry no successful generation. Keep
  // timeout, conflict, transport and server errors indeterminate after send.
  if ([400, 404, 405, 413, 415, 422].includes(status)) {
    return new HttpError(502, 'model_request_rejected', '模型服务拒绝请求，请检查地址、模型和输入格式');
  }
  if (status === 429) return new HttpError(502, 'model_rate_limit', '模型服务限流，请稍后重试');
  if (error instanceof Error && error.name === 'AbortError') return new HttpError(499, 'model_cancelled', '模型请求已取消');
  return new HttpError(502, 'model_request_failed', status ? `模型服务返回 HTTP ${status}` : '模型服务连接或响应失败，请检查地址、模型和网络');
}

export async function runModelTurn<T extends { usage: ModelUsage }>(provider: ResolvedProvider, send: () => Promise<T>): Promise<T> {
  await assertProviderAccess(provider);
  const start = Date.now();
  try {
    const result = await send();
    await record(provider, start, 'success', result.usage);
    return result;
  } catch (error) {
    const usage = error instanceof RejectedModelTurn
      ? { input_tokens: error.inputTokens, output_tokens: error.outputTokens } : undefined;
    await record(provider, start, 'failed', usage);
    throw modelError(error);
  }
}

export async function callModel(provider: ResolvedProvider, options: {
  messages: ModelMessage[];
  signal?: AbortSignal;
  maxOutputTokens?: number;
  beforeSend?: () => Promise<void>;
  /** Published artifacts and delegated work require a final provider turn. */
  requireComplete?: boolean;
  /** Declared by a trusted caller. Never forwarded from a user or plugin manifest. */
  outputSchema?: { name: string; schema: Record<string, unknown> };
}): Promise<{ text: string; usage: ModelUsage }> {
  validateModelMessages(options.messages);
  const format = options.outputSchema;
  const outputTokens = options.maxOutputTokens ?? 4096;
  if (!Number.isInteger(outputTokens) || outputTokens < 1 || outputTokens > 128000) throw new HttpError(400, 'model_output_limit', '模型输出 token 预算无效');
  return runModelTurn(provider, async () => {
    if (options.beforeSend) await options.beforeSend();
    let text: string;
    let usage: ModelUsage;
    if (provider.protocol === 'anthropic') {
      const response = await anthropicClient(provider).messages.create({
        model: provider.model, max_tokens: outputTokens, system: options.messages.filter(m => m.role === 'system').map(messageText).join('\n'),
        messages: anthropicMessages(options.messages),
        ...(format && { output_config: { format: { type: 'json_schema' as const, schema: format.schema } } }),
      }, { signal: options.signal });
      usage = options.requireComplete ? meteredMessage(response, false)
        : { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens };
      text = response.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    } else if (provider.protocol === 'openai-responses') {
      const response = await openAIClient(provider).responses.create({
        model: provider.model, input: responseMessages(options.messages), max_output_tokens: outputTokens,
        ...(format && { text: { format: { type: 'json_schema' as const, ...format, strict: true } } }),
      }, { signal: options.signal });
      usage = { input_tokens: response.usage?.input_tokens ?? null, output_tokens: response.usage?.output_tokens ?? null };
      if (options.requireComplete) requireResponseCompletion(response, usage);
      text = response.output_text;
    } else {
      const response = await openAIClient(provider).chat.completions.create({
        model: provider.model, messages: chatMessages(options.messages), max_tokens: outputTokens,
        ...(format && { response_format: { type: 'json_schema' as const, json_schema: { ...format, strict: true } } }),
      }, { signal: options.signal });
      usage = { input_tokens: response.usage?.prompt_tokens ?? null, output_tokens: response.usage?.completion_tokens ?? null };
      if (options.requireComplete) requireChatCompletion(response.choices[0], usage, false);
      text = response.choices[0]?.message.content ?? '';
    }
    if (!text.trim()) throw new HttpError(502, 'empty_model_response', '模型没有返回文本');
    if (reflectsExecutionKey(text, provider.api_key)) {
      const { input_tokens, output_tokens } = usage;
      if (input_tokens !== null && output_tokens !== null && [input_tokens, output_tokens]
        .every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647))
        throw new RejectedModelTurn(input_tokens, output_tokens, 'invalid_model_turn');
      throw new HttpError(502, 'invalid_model_turn', '模型返回的内容不能保存');
    }
    return { text, usage };
  });
}

export async function embedTexts(provider: ResolvedProvider, texts: string[], signal?: AbortSignal,
  beforeSend?: () => Promise<void>): Promise<number[][]> {
  await assertProviderAccess(provider);
  if (!texts.length) return [];
  if (provider.protocol === 'anthropic') throw new HttpError(400, 'embedding_unsupported', '该协议不提供向量接口');
  if (beforeSend) await beforeSend();
  signal?.throwIfAborted();
  const start = Date.now();
  try {
    const response = await openAIClient(provider).embeddings.create({ model: provider.model, input: texts, encoding_format: 'float' }, { signal });
    const vectors = response.data.sort((a,b) => a.index - b.index).map(row => row.embedding);
    if (vectors.length !== texts.length || vectors.some(v => !v.length || v.length > 16384 || v.length !== vectors[0]?.length || v.some(n => !Number.isFinite(n)))) throw new HttpError(502, 'invalid_embeddings', '向量响应数量、维度或值无效');
    await record(provider, start, 'success', { input_tokens: response.usage?.prompt_tokens ?? null, output_tokens: null });
    return vectors;
  } catch (error) { await record(provider, start, 'failed'); throw modelError(error); }
}

export async function discoverModels(provider: ResolvedProvider): Promise<string[]> {
  await assertProviderAccess(provider);
  try {
    if (provider.protocol === 'anthropic') {
      const response = await anthropicClient(provider).models.list();
      return response.data.map(m => m.id);
    }
    const response = await openAIClient(provider).models.list();
    return response.data.map(m => m.id);
  } catch (error) { throw modelError(error); }
}
