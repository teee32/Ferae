export type Protocol = 'openai' | 'openai-responses' | 'anthropic' | 'ollama';
export interface DirectProvider {
  protocol: Protocol;
  base_url: string;
  model: string;
  purpose: 'chat' | 'embedding';
}

export interface ConnectionResult {
  reachable: boolean;
  authenticated: boolean;
  capability: boolean;
  message: string;
}

export function normalizeProviderUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('服务地址须为 HTTP(S) URL，不能包含凭据、查询参数或片段');
  }
  return url.href.replace(/\/+$/u, '');
}

function headers(provider: DirectProvider, key: string): HeadersInit {
  if (provider.protocol === 'anthropic') {
    return { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
  }
  return { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) };
}

async function directRequest(provider: DirectProvider, key: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(45_000);
  try {
    return await fetch(`${normalizeProviderUrl(provider.base_url)}${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: headers(provider, key),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error('浏览器无法直连该服务（可能未开放 CORS、HTTPS 页面访问 HTTP 被拦截或网络不可达）。凭据仍为私密状态，未交给服务器代理。');
  }
}

export async function discoverDirectModels(provider: DirectProvider, key: string, signal?: AbortSignal): Promise<string[]> {
  const response = await directRequest(provider, key, provider.protocol === 'ollama' ? '/api/tags' : '/models', undefined, signal);
  if (!response.ok) throw new Error(`服务可达，模型发现失败（HTTP ${response.status}）；可手填模型，401/403 表示鉴权未通过`);
  const result = await response.json() as { data?: { id: string }[]; models?: { name: string }[] };
  return (provider.protocol === 'ollama' ? result.models?.map((item) => item.name) : result.data?.map((item) => item.id)) ?? [];
}

function chatPayload(provider: DirectProvider, question: string): { path: string; body: unknown } {
  if (provider.protocol === 'anthropic') return { path: '/messages', body: { model: provider.model, max_tokens: 512, messages: [{ role: 'user', content: question }] } };
  if (provider.protocol === 'ollama') return { path: '/api/chat', body: { model: provider.model, stream: false, messages: [{ role: 'user', content: question }] } };
  if (provider.protocol === 'openai-responses') return { path: '/responses', body: { model: provider.model, input: question, max_output_tokens: 512 } };
  return { path: '/chat/completions', body: { model: provider.model, max_tokens: 512, messages: [{ role: 'user', content: question }] } };
}

export async function callDirectModel(provider: DirectProvider, key: string, question: string, signal?: AbortSignal): Promise<string> {
  if (provider.purpose !== 'chat') throw new Error('请为前台对话选择聊天模型');
  const payload = chatPayload(provider, question);
  const response = await directRequest(provider, key, payload.path, payload.body, signal);
  if (!response.ok) throw new Error(`服务可达，但模型调用失败（HTTP ${response.status}）`);
  const result = await response.json() as {
    choices?: { message?: { content?: string } }[];
    content?: { type: string; text?: string }[];
    message?: { content?: string };
    output?: { content?: { type: string; text?: string }[] }[];
    output_text?: string;
  };
  const text = result.choices?.[0]?.message?.content ?? result.message?.content ?? result.output_text ??
    result.content?.filter((item) => item.type === 'text').map((item) => item.text ?? '').join('\n') ??
    result.output?.flatMap((item) => item.content?.filter((part) => part.type === 'output_text').map((part) => part.text ?? '') ?? []).join('\n');
  if (!text) throw new Error('模型没有返回可显示的文本');
  return text;
}

export async function testDirectProvider(provider: DirectProvider, key: string, signal?: AbortSignal): Promise<ConnectionResult> {
  if (provider.purpose === 'chat') {
    await callDirectModel(provider, key, 'Reply only with OK.', signal);
    return { reachable: true, authenticated: true, capability: true, message: '浏览器直连试运行成功；未授予服务器使用权。' };
  }
  if (provider.protocol === 'anthropic') throw new Error('Anthropic 协议不提供 embedding；请选择兼容的服务');
  const response = await directRequest(provider, key, provider.protocol === 'ollama' ? '/api/embed' : '/embeddings', { model: provider.model, input: ['Ferae connection test'] }, signal);
  if (!response.ok) throw new Error(`服务可达，但向量试运行失败（HTTP ${response.status}）`);
  const result = await response.json() as { data?: { embedding?: number[] }[]; embeddings?: number[][] };
  const vector = result.data?.[0]?.embedding ?? result.embeddings?.[0];
  if (!vector?.length || vector.some((value) => !Number.isFinite(value))) throw new Error('服务未返回有效向量');
  return { reachable: true, authenticated: true, capability: true, message: `浏览器直连成功，向量维度 ${vector.length}；未授予服务器使用权。` };
}
