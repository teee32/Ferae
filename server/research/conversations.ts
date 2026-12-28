import { getProject } from '../access.js';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { callModel, resolveProvider } from '../credentials/runtime.js';
import { getModelCapabilities } from '../credentials/model-capabilities.js';
import { prepareMemory } from '../memory/bridge.js';
import { memoryRequest } from '../memory/schema.js';
import type { User } from '../types.js';
import { z } from 'zod';
import { checkConversationScope } from './conversation-scope.js';
import { answerPrompt, answerSchema, citedEvidence, EVIDENCE_SYSTEM, parseModelJson } from './model-output.js';
import { promptInputs } from './conversation-sources.js';
import { conversationEvidence, withConversationInputs } from './conversation-memory.js';
import { estimateTokens, memoryBudget, outputBudget, withMemoryBackground } from './threads-context.js';

// PostgreSQL returns lowercase UUIDs. Source filters and memory scopes use
// exact string comparisons, including on the streamed one-shot route.
const uuid = z.string().uuid().toLowerCase();
const conversationInput = z.object({
  question: z.string().min(1).max(1000),
  project_id: uuid.optional(),
  provider_id: uuid.optional(),
  embedding_provider_id: uuid.optional(),
  document_ids: z.array(uuid).max(1000).optional(),
  include_archived: z.boolean().optional(),
  retrieval_mode: z.enum(['fulltext', 'hybrid']).optional(),
  memory: memoryRequest.optional(),
});
export type ConversationInput = z.infer<typeof conversationInput>;

/** Apply the same bounded request contract to JSON and SSE conversation routes. */
export function parseConversationInput(value: unknown): ConversationInput {
  const result = conversationInput.safeParse(value);
  if (!result.success) throw new HttpError(400, 'invalid_request', '请提供有效的问题、检索范围和模型配置');
  return result.data;
}

/** Retrieve, authorize, answer, and validate every returned citation. */
export async function converse(user: User, input: ConversationInput, signal?: AbortSignal, onProgress?: (stage: 'retrieving' | 'generating' | 'validating') => Promise<void>) {
  const options = { q: input.question, query_mode: 'question' as const, mode: input.retrieval_mode ?? 'hybrid' as const, ...(input.project_id ? { project_id: input.project_id } : {}), ...(input.document_ids ? { document_ids: input.document_ids } : {}), ...(input.embedding_provider_id ? { provider_id: input.embedding_provider_id } : {}), include_archived: input.include_archived ?? false, annotations: false, limit: 12 };
  await onProgress?.('retrieving');
  const hits = await conversationEvidence(user, { ...options, ...(signal ? { signal } : {}) });
  if (!hits.length) throw new HttpError(409, 'insufficient_evidence', '当前范围未检索到可引用原文，请调整问题或先完成索引');
  const documents = [...new Set(hits.map(hit => hit.document_id))];
  const provider = await resolveProvider(user.id, { ...(input.provider_id ? { provider_id: input.provider_id } : {}), ...(input.project_id ? { project_id: input.project_id } : {}), purpose: 'chat' });
  await onProgress?.('generating');
  signal?.throwIfAborted();
  await checkConversationScope(user, input.project_id, documents);
  signal?.throwIfAborted();
  const inputs = promptInputs(hits);
  const prompt = [{ role: 'system' as const, content: EVIDENCE_SYSTEM }, { role: 'user' as const, content: answerPrompt(input.question, hits) }];
  let reserve = 4096;
  let budget = 0;
  const memory = await prepareMemory(user, {
    projectId: input.project_id, providerRevisionId: provider.revision_id, selection: input.memory, query: input.question,
    // Unchanged one-shot calls need neither a capability lookup nor a tokenizer.
    budget: async () => {
      const capability = await getModelCapabilities(user, provider.profile_id, provider.revision_id);
      reserve = outputBudget(capability);
      budget = memoryBudget(capability.context_window, estimateTokens(prompt, reserve));
      return budget;
    },
  });
  const context = { signal, memory, includeArchived: options.include_archived, current: new Set(hits.map(hit => hit.revision_id)) };
  const response = await callModel(provider, {
    beforeSend: () => withConversationInputs(user, provider, inputs, context),
    messages: withMemoryBackground(prompt, budget, memory.text),
    ...(memory.text ? { maxOutputTokens: reserve } : {}), ...(signal ? { signal } : {}),
  });
  const result = parseModelJson(response.text, answerSchema);
  const evidence = citedEvidence(result, hits);
  await onProgress?.('validating');
  signal?.throwIfAborted();
  const citations = evidence.map((entry, index) => ({ ...entry, id: String(index + 1), text: entry.quote, title: hits.find((hit) => hit.id === entry.source_block_id)?.title ?? '' }));
  const id = randomUUID();
  await withConversationInputs(user, provider, inputs, context, async client => {
    await client.query(`INSERT INTO research_conversations(
      id,user_id,project_id,question,answer,citations,provider_revision_id,input_dependencies,
      context_document_ids,context_project_id
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$3)`, [
      id, user.id, input.project_id ?? null, input.question, result.answer,
      JSON.stringify(citations), provider.revision_id, JSON.stringify(inputs), documents,
    ]);
    const target = { kind: 'conversation' as const, id };
    return { targets: [target], capture: input.memory?.mode === 'off' ? undefined : { question: input.question, target } };
  }).catch(async (error: unknown) => {
    // Preserve the public distinction between an inaccessible project (404)
    // and a changed source set inside a project still visible to this caller.
    // No write is retried, even if access is restored after rollback.
    if (input.project_id && error instanceof HttpError && error.code === 'scope_changed')
      await getProject(user, input.project_id);
    throw error;
  });
  return { id, answer: result.answer, citations, usage: response.usage };
}
