import { z } from 'zod';
import { clientOrigin } from './settings.mjs';

export type BeamProvider = {
  decide(
    messages: Array<{ role: 'user' | 'system'; content: string }>,
    tools: Array<{ name: string; description: string; parameters: object }>,
    signal: AbortSignal,
  ): Promise<{ text: string; calls: Array<{ id: string; name: string; arguments: unknown }> }>;
};

const choice = z.object({
  finish_reason: z.string().nullish(),
  message: z.object({
    content: z.string().max(64000).nullish(),
    tool_calls: z.array(z.object({
      id: z.string().min(1).max(200),
      function: z.object({ name: z.string(), arguments: z.string().max(32768) }),
    })).max(16).optional(),
  }),
});

// Use a separate, operator-selected model endpoint. This process never
// forwards a project cookie, a study, or tool results to the model.
export function beamProvider(base: string, model: string, key?: string): BeamProvider {
  if (!URL.canParse(base)) throw Error('Invalid model endpoint');
  const endpoint = new URL(base);
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw Error('Invalid model endpoint');
  clientOrigin(endpoint.origin);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/chat/completions';
  return {
    async decide(messages, tools, signal) {
      try {
        const response = await fetch(endpoint, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
          body: JSON.stringify({
            model, max_tokens: 2048, messages, tools: tools.map(t => ({ type: 'function', function: t })),
          }),
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw Error();
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const bytes of response.body) {
          if ((size += bytes.byteLength) > 2 ** 20) throw Error();
          chunks.push(bytes);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const { message, finish_reason } = choice.parse(body.choices[0]);
        if (finish_reason === 'length' || finish_reason === 'content_filter') throw Error();
        const text = message.content?.trim() ?? '';
        const calls = (message.tool_calls ?? []).map(call => ({
          id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments),
        }));
        if ((!text && !calls.length) || (key && JSON.stringify({ text, calls }).includes(key))) throw Error();
        return { text, calls };
      } catch {
        signal.throwIfAborted();
        throw Error('Model request failed or returned invalid output');
      }
    },
  };
}
