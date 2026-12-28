import { z } from 'zod';
import { digest, Fault } from './environment.js';
import type { Provider } from './sdk.js';
import type { ToolMessage, ToolDefinition } from './agent.js';

const reply = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().max(64000).nullable().optional(),
          tool_calls: z
            .array(
              z.object({
                id: z.string().min(1).max(200),
                function: z.object({ name: z.string(), arguments: z.string().max(32768) }),
              }),
            )
            .max(16)
            .optional(),
        }),
      }),
    )
    .min(1),
});

// Only administrators configure the endpoint. Never trust a URL or API key
// supplied as a tool argument, artifact or task property.
export function chatProvider(
  base: string,
  model: string,
  key?: string,
  options?: { maxTokens?: number; temperature?: number },
): Provider {
  const settings = z.strictObject({
    maxTokens: z.int().min(1).max(16384).default(2048),
    temperature: z.number().min(0).max(2).optional(),
  }).parse(options ?? {});
  const endpoint = new URL(base.replace(/\/+$/, '') + '/chat/completions');
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (endpoint.protocol !== 'https:' &&
      !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))
  )
    throw new Fault('invalid_provider');
  const chat = async (messages: ToolMessage[], tools: ToolDefinition[], signal: AbortSignal) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({
        model,
        max_tokens: settings.maxTokens,
        temperature: settings.temperature,
        messages: messages.map((m) =>
          m.role === 'tool'
            ? { role: 'tool', tool_call_id: m.id, content: m.content }
            : m.role === 'assistant'
              ? {
                  role: 'assistant',
                  content: m.content || null,
                  tool_calls: m.calls.map((c) => ({
                    type: 'function',
                    id: c.id,
                    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                  })),
                }
              : m,
        ),
        ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', function: t })) } : {}),
      }),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Fault('model_failed');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const bytes of response.body) {
      if ((size += bytes.byteLength) > 2 ** 20) throw new Fault('model_too_large');
      chunks.push(bytes);
    }
    const message = reply.parse(JSON.parse(Buffer.concat(chunks).toString())).choices[0].message;
    const text = message.content?.trim() ?? '';
    const calls = (message.tool_calls ?? []).map((c) => ({
      id: c.id,
      name: c.function.name,
      arguments: JSON.parse(c.function.arguments),
    }));
    if ((!text && !calls.length) || (key && JSON.stringify({ text, calls }).includes(key)))
      throw new Fault('invalid_model_output');
    return { text, calls };
  };
  return {
    id: model,
    ...(options && { revision: digest(JSON.stringify(settings)) }),
    decide: chat,
    async generate(prompt, signal) {
      const turn = await chat([{ role: 'user', content: prompt }], [], signal);
      if (turn.calls.length || !turn.text) throw new Fault('invalid_model_output');
      return turn.text;
    },
  };
}
