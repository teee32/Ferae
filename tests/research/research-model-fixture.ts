import { createServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readingModelOutput } from '../reading/reading-model-output.mjs';

/** A deterministic local HTTP fixture; production never imports this module. */
export async function startResearchModelFixture() {
  const state = { dimensions: 3, failEmbeddingsAfter: Infinity, embeddingCalls: 0, chatCalls: 0, invalidCitations: false, invalidSpans: false, chatDelay: 0,
    beforeChatResponse: undefined as ((response: ServerResponse) => Promise<void>) | undefined,
    beforeEmbeddingResponse: undefined as (() => Promise<void>) | undefined };
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { input?: string[]; messages?: { content: string }[]; model: string };
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/embeddings') {
      state.embeddingCalls += 1;
      await state.beforeEmbeddingResponse?.();
      if (state.embeddingCalls > state.failEmbeddingsAfter) { response.statusCode = 503; response.end('{"error":{"message":"deliberate test interruption"}}'); return; }
      response.end(JSON.stringify({ object: 'list', model: body.model, data: body.input!.map((text, index) => ({ object: 'embedding', index, embedding: Array.from({ length: state.dimensions }, (_, dimension) => dimension === (/cooling|冷却/iu.test(text) ? 1 : 0) ? 1 : 0) })), usage: { prompt_tokens: 12, total_tokens: 12 } }));
      return;
    }
    state.chatCalls += 1;
    await state.beforeChatResponse?.(response);
    if (response.destroyed) return;
    if (state.chatDelay) await delay(state.chatDelay);
    const prompt = body.messages!.at(-1)!.content;
    const evidence = JSON.parse(prompt.slice(prompt.lastIndexOf('证据：') + 3)) as { id: string; document_id: string; text: string }[];
    const ids = state.invalidCitations ? [randomUUID()] : evidence.map((block) => block.id);
    let result: unknown = readingModelOutput(prompt, ids);
    if (result && state.invalidSpans && typeof result === 'object' && 'spans' in result) (result as {spans: {start: number}[]}).spans[0]!.start = 1;
    if (result) { /* Reading workflow fixture already supplies a structured response. */ }
    else if (prompt.includes('"nodes"')) result = { nodes: [{ id: 'root', title: 'Evidence tree', summary: 'Turbine evidence', source_block_ids: ids }] };
    else if (prompt.includes('"concepts"')) result = { concepts: [{ name: '热效率', definition: '原文中的热效率概念', source_block_ids: ids }] };
    else if (prompt.includes('"translation"')) result = { translation: '已翻译的测试证据', target_language: 'zh-CN', source_block_ids: ids };
    else if (prompt.includes('"suggestions"')) result = { suggestions: [{ title: '阅读热效率资料', reason: '测试原文提供依据', source_block_ids: [ids[0]], action: { type: 'read', document_id: evidence[0]!.document_id } }] };
    else if (prompt.includes('"answer"')) result = { answer: '依据原文比较热效率。', source_block_ids: ids };
    else result = { summary: '原文讨论燃气轮机。', source_block_ids: ids };
    response.end(JSON.stringify({ id: 'fixture', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(result) }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 10, total_tokens: 22 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind a TCP port');
  return { state, origin: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}
