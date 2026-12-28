import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { HttpError } from '../errors.js';
import { incompleteTurn, meteredMessage, requireChatCompletion, requireResponseCompletion } from './response-guard.js';
import { requireToolCapabilities } from './model-capabilities.js';
import { anthropicClient, openAIClient, runModelTurn, type ModelUsage, type ResolvedProvider } from './runtime.js';
import { userById } from './store.js';

import type { ToolCall, ToolMessage, ToolDefinition } from '../workbench/agent.js';
export type { ToolCall, ToolMessage, ToolDefinition } from '../workbench/agent.js';
interface ToolOptions {
  messages: ToolMessage[]; tools: ToolDefinition[]; signal: AbortSignal; maxOutputTokens: number;
  requireComplete?: boolean;
}
export interface ToolTurn { text: string; calls: ToolCall[]; usage: ModelUsage }

function invalidTurn(): never {
  throw new HttpError(502, 'invalid_model_turn', '模型返回了无效的工具调用或用量');
}

function nativeOllama(provider: ResolvedProvider) {
  return provider.protocol === 'ollama' && !provider.base_url.replace(/\/+$/, '').endsWith('/v1');
}

// Only provider-supplied content can reflect a credential. Protocol field
// names, declared schema properties and client-generated IDs are local.
function checkArguments(value: unknown, secret: string, schema: unknown, depth = 0): void {
  if (depth > 40) invalidTurn();
  if (typeof value === 'string' && value.includes(secret)) invalidTurn();
  if (!value || typeof value !== 'object') return;
  const shape = schema as { properties?: Record<string, unknown>; items?: unknown } | undefined;
  if (Array.isArray(value)) {
    for (const element of value) checkArguments(element, secret, shape?.items, depth + 1);
  } else {
    for (const [field, element] of Object.entries(value)) {
      const declared = shape?.properties && Object.hasOwn(shape.properties, field);
      if (!declared && field.includes(secret)) invalidTurn();
      checkArguments(element, secret, declared ? shape?.properties?.[field] : undefined, depth + 1);
    }
  }
}

// Limit even a chunked or compressed response before the SDK materializes its JSON.
const toolFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, redirect: 'error' });
  if (!response.body) return response;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      if (size > 2 * 1024 * 1024) invalidTurn();
      chunks.push(item.value);
    }
    return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
  } finally { await reader.cancel().catch(() => {}); }
};

function parseArguments(raw: string): unknown {
  // The gateway records refusals. A malformed value must never become valid empty arguments.
  try { return JSON.parse(raw); } catch { return raw; }
}

function chatHistory(messages: ToolMessage[]): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  return messages.map(message => {
    if (message.role === 'tool') return { role: 'tool', tool_call_id: message.id, content: message.content };
    if (message.role === 'assistant') return { role: 'assistant', content: message.content || null,
      tool_calls: message.calls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) };
    return { role: message.role, content: message.content };
  });
}

function responsesHistory(messages: ToolMessage[]): OpenAI.Responses.ResponseInput {
  const input: OpenAI.Responses.ResponseInput = [];
  for (const message of messages) {
    if (message.role === 'tool') input.push({ type: 'function_call_output', call_id: message.id, output: message.content });
    else {
      if (message.content) input.push({ role: message.role, content: message.content });
      if (message.role === 'assistant') {
        for (const call of message.calls) input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) });
      }
    }
  }
  return input;
}

function anthropicHistory(messages: ToolMessage[]): Anthropic.MessageParam[] {
  const history: Anthropic.MessageParam[] = [];
  let results: Anthropic.ToolResultBlockParam[] | undefined;
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!results) { results = []; history.push({ role: 'user', content: results }); }
      results.push({ type: 'tool_result', tool_use_id: message.id, content: message.content });
    } else {
      results = undefined;
      if (message.role === 'user') history.push({ role: 'user', content: message.content });
      if (message.role === 'assistant') {
        const content: Anthropic.ContentBlockParam[] = [];
        if (message.content) content.push({ type: 'text', text: message.content });
        for (const call of message.calls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
        history.push({ role: 'assistant', content });
      }
    }
  }
  return history;
}

async function requestTurn(provider: ResolvedProvider, options: ToolOptions): Promise<ToolTurn> {
  const { model } = provider;
  const { signal, tools, messages, maxOutputTokens } = options;
  if (provider.protocol === 'anthropic') {
    const response = await anthropicClient(provider, toolFetch).messages.create({
      model, max_tokens: maxOutputTokens, messages: anthropicHistory(messages),
      system: messages.filter(message => message.role === 'system').map(message => message.content).join('\n'),
      tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: { ...parameters, type: 'object' } })),
    }, { signal });
    const usage = options.requireComplete ? meteredMessage(response, true) : undefined;
    if (!options.requireComplete && response.stop_reason === 'max_tokens') invalidTurn();
    return {
      text: response.content.filter(part => part.type === 'text').map(part => part.text).join('\n'),
      calls: response.content.filter(part => part.type === 'tool_use').map(part => ({ id: part.id, name: part.name, arguments: part.input })),
      usage: usage ?? { input_tokens: response.usage.input_tokens + (response.usage.cache_creation_input_tokens ?? 0) + (response.usage.cache_read_input_tokens ?? 0), output_tokens: response.usage.output_tokens },
    };
  }
  if (provider.protocol === 'openai-responses') {
    const response = await openAIClient(provider, toolFetch).responses.create({
      model, input: responsesHistory(messages), max_output_tokens: maxOutputTokens, store: false,
      tools: tools.map(tool => ({ type: 'function', ...tool, strict: false })),
    }, { signal });
    const usage = { input_tokens: response.usage?.input_tokens ?? null, output_tokens: response.usage?.output_tokens ?? null };
    if (options.requireComplete) requireResponseCompletion(response, usage);
    else if (response.status && response.status !== 'completed') invalidTurn();
    return {
      text: response.output_text ?? '',
      calls: response.output.filter(item => item.type === 'function_call').map(item => ({ id: item.call_id, name: item.name, arguments: parseArguments(item.arguments) })),
      usage,
    };
  }
  const base = provider.base_url.replace(/\/+$/, '');
  const functions = tools.map(tool => ({ type: 'function' as const, function: tool }));
  // Explicit /v1 addresses use the OpenAI-compatible interface. No retry on a different endpoint.
  if (nativeOllama(provider)) {
    const response = await toolFetch(base + '/api/chat', {
      method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      headers: { 'content-type': 'application/json', ...(provider.api_key ? { authorization: 'Bearer ' + provider.api_key } : {}) },
      body: JSON.stringify({ model, stream: false, tools: functions, options: { num_predict: maxOutputTokens },
        messages: messages.map(message => {
          if (message.role === 'tool') return { role: 'tool', tool_name: message.name, content: message.content };
          if (message.role === 'assistant') return { role: 'assistant', content: message.content,
            tool_calls: message.calls.map(call => ({ function: { name: call.name, arguments: call.arguments } })) };
          return message;
        }),
      }),
    });
    if (!response.ok) throw Object.assign(new Error(), { status: response.status });
    const data = await response.json() as {
      message: { content?: string; tool_calls?: { function: { name: string; arguments: unknown } }[] };
      done?: boolean; done_reason?: string; prompt_eval_count?: number; eval_count?: number;
    };
    const usage = { input_tokens: data.prompt_eval_count ?? null, output_tokens: data.eval_count ?? null };
    if (options.requireComplete && ((data.done !== undefined && data.done !== true) ||
      (data.done_reason !== undefined && data.done_reason !== 'stop')))
      incompleteTurn(usage);
    if (data.done === false || data.done_reason === 'length') invalidTurn();
    return {
      text: data.message.content ?? '',
      calls: (data.message.tool_calls ?? []).map((call, index) => ({ id: 'ollama_' + messages.length + '_' + index, name: call.function.name, arguments: call.function.arguments })),
      usage,
    };
  }
  const response = await openAIClient(provider, toolFetch).chat.completions.create({
    model, messages: chatHistory(messages), tools: functions, max_tokens: maxOutputTokens,
  }, { signal });
  const choice = response.choices[0];
  const usage = { input_tokens: response.usage?.prompt_tokens ?? null, output_tokens: response.usage?.completion_tokens ?? null };
  if (options.requireComplete) requireChatCompletion(choice, usage, true);
  if (!choice || choice.finish_reason === 'length') invalidTurn();
  return {
    text: choice.message.content ?? '',
    calls: (choice.message.tool_calls ?? []).map(call => {
      if (call.type !== 'function') invalidTurn();
      return { id: call.id, name: call.function.name, arguments: parseArguments(call.function.arguments) };
    }),
    usage,
  };
}

export async function callToolModel(provider: ResolvedProvider, options: ToolOptions): Promise<ToolTurn> {
  if (provider.purpose !== 'chat') throw new HttpError(400, 'provider_purpose_mismatch', '请使用聊天模型');
  if (!Number.isInteger(options.maxOutputTokens) || options.maxOutputTokens < 1 || options.maxOutputTokens > 128000) throw new HttpError(400, 'model_output_limit', '模型输出 token 预算无效');
  const names = options.tools.map(tool => tool.name);
  if (!names.length || new Set(names).size !== names.length || names.some(name => !/^[A-Za-z0-9_-]{1,64}$/.test(name))) {
    throw new HttpError(400, 'invalid_tools', '工具名称无效或重复');
  }
  const cancelled = () => new HttpError(499, 'model_cancelled', '模型请求已取消');
  if (options.signal.aborted) throw cancelled();
  const user = await userById(provider.user_id);
  const capabilities = await requireToolCapabilities(user, provider.profile_id, provider.revision_id);
  return runModelTurn(provider, async () => {
    if (options.signal.aborted) throw cancelled();
    const turn = await requestTurn(provider, { ...options, maxOutputTokens: Math.min(options.maxOutputTokens, capabilities.max_output_tokens ?? Infinity) })
      .catch(error => { throw options.signal.aborted ? cancelled() : error; });
    if (options.signal.aborted) throw cancelled();
    if (typeof turn.text !== 'string' || (!turn.text.trim() && !turn.calls.length) || turn.calls.length > 32) invalidTurn();
    if (new Set(turn.calls.map(call => call.id)).size !== turn.calls.length) invalidTurn();
    for (const call of turn.calls) {
      if (typeof call.id !== 'string' || !call.id || call.id.length > 256 || typeof call.name !== 'string' || !call.name || call.name.length > 256 || call.arguments === undefined) invalidTurn();
    }
    for (const count of Object.values(turn.usage)) if (count !== null && (!Number.isSafeInteger(count) || count < 0 || count > 2_147_483_647)) invalidTurn();
    // Reject reflected execution credentials before returning data to the job ledger.
    const secret = provider.api_key;
    if (secret) {
      if (turn.text.includes(secret)) invalidTurn();
      for (const call of turn.calls) {
        const definition = options.tools.find(tool => tool.name === call.name);
        if ((!definition && call.name.includes(secret)) || (!nativeOllama(provider) && call.id.includes(secret))) invalidTurn();
        checkArguments(call.arguments, secret, definition?.parameters);
      }
    }
    return turn;
  });
}
