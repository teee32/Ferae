import { z } from 'zod';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import { answerSchema, citedEvidence, parseModelJson } from '../research/model-output.js';
import { coreTool } from '../research/task-input.js';
import { taskError } from '../research/task-ledger.js';
import { canonicalJson, digest } from '../research/text.js';
import { ToolGateway } from '../research/tool-gateway.js';
import type { SourceBlock } from '../research/types.js';
import { invoke, type ToolCall } from '../workbench/agent.js';
import { statistics } from './builtins.js';
import { denied, pinnedHits, type Input } from './context.js';
import type { AgentRequest, AgentResult } from './orchestration/types.js';

const search = coreTool('library.search', 'Search the selected document revisions. Cite only returned source_block_id values.', { query: 256 });
const stats = coreTool('csv.stats', 'Compute row count and numeric column statistics on the single authorized CSV version.', {});
const query = z.strictObject({ query: z.string().trim().min(1).max(256) });
const noArguments = z.strictObject({});
const supported = [search, stats];

type Context = { request: AgentRequest; signal: AbortSignal };
const findSources = {
  ...search, schema: query,
  async run({ request, signal }: Context, args: z.infer<typeof query>) {
    const hits = await pinnedHits(request, args.query, signal);
    // Bound the message sent to the next turn. Never truncate or regenerate
    // locators. The host verifies citations against these exact excerpts.
    const results = [];
    let bytes = 0;
    for (const hit of hits) {
      const quote = Array.from(hit.text).slice(0, 1200).join('');
      const result = { source_block_id: hit.id, document_id: hit.document_id, revision_id: hit.revision_id,
        quote, locator: hit.locator, content_hash: hit.content_hash };
      const size = Buffer.byteLength(JSON.stringify(result));
      if (size + bytes > 16_384) break;
      bytes += size;
      results.push(result);
    }
    return { blocks: results };
  },
};

export function modelActions(request: AgentRequest, files: Input[], onCall: () => void) {
  const selected = request.task.model_tools;
  const ledger = request.steps;
  if (!ledger || !selected) throw denied();
  const allowed = supported.filter(item => selected.some(key => key === item.tool));
  const tools = allowed.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const csv = selected.includes('csv.stats') ? files.find(f => f.version.id === request.task.input_version_ids?.[0]) : undefined;
  if (selected.includes('csv.stats') && csv?.version.kind !== 'csv') throw denied();
  let computed = false;
  const excerpts = new Map<string, Awaited<ReturnType<typeof findSources.run>>['blocks'][number]>();
  const pins = { sources: request.pin.sources, input_version_ids: request.task.input_version_ids };
  const context = { signal: request.signal, assertActive: () => request.assertActive() };
  const call = async (call: ToolCall) => {
    const tool = allowed.find(item => item.name === call.name);
    const schema = tool === search ? query : noArguments;
    const parsed = schema.safeParse(call.arguments);
    if (!tool || !parsed.success) {
      // No model-supplied path, credential or arbitrary tool name in a refusal.
      const refusal = tool ? 'arguments_invalid' : 'unknown_tool';
      return ledger.run<string>({
        kind: 'tool', tool: tool?.tool ?? 'refused', input: { digest: digest(canonicalJson(call)) },
        evidence: 'none', idempotent: true, refusal, pins,
      }, () => ({}), async () => { throw denied(); });
    }
    await request.progress(tool.tool);
    if (tool === search) {
      const found = await ToolGateway.callRegistered(ledger, context,
        { tool: tool.tool, input: parsed.data, pins, evidence: 'source' }, signal => {
          onCall();
          return invoke(findSources, { request, signal }, parsed.data, context.assertActive);
        });
      for (const block of found.blocks) excerpts.set(block.source_block_id, block);
      return JSON.stringify(found);
    }
    if (!csv) throw denied();
    const output = await ToolGateway.callRegistered(ledger, context,
      { tool: tool.tool, input: {}, pins, evidence: 'none' }, signal => {
        onCall();
        return invoke({
          ...stats, schema: noArguments,
          async run(file: Input) {
            signal.throwIfAborted();
            const text = statistics(file);
            if (Buffer.byteLength(text) > 16_384) throw taskError('tool_result_too_large');
            return { version_id: file.version.id, statistics: JSON.parse(text) as unknown };
          },
        }, csv, parsed.data, context.assertActive);
      });
    computed = true;
    return JSON.stringify(output);
  };

  const finish = async (text: string): Promise<AgentResult> => {
    await request.assertActive();
    if (csv && !computed) throw taskError('missing_tool_result');
    if (!selected.includes('library.search')) return { text };
    const answer = parseModelJson(text, answerSchema);
    const ids = [...new Set(answer.source_block_ids)];
    // Never look up a model-invented ID, even if the same user can read it.
    if (ids.some(id => !excerpts.has(id))) throw taskError('model_invalid_citation');
    const { rows } = await db.query<SourceBlock>(`SELECT id,document_id,revision_id,text,locator,content_hash
      FROM source_blocks WHERE id=ANY($1::uuid[])`, [ids]);
    const exact = rows.map(block => {
      const seen = excerpts.get(block.id)!;
      if (block.document_id !== seen.document_id || block.revision_id !== seen.revision_id ||
          block.content_hash !== seen.content_hash || canonicalJson(block.locator) !== canonicalJson(seen.locator)
          || !block.text.startsWith(seen.quote)) {
        throw new HttpError(409, 'source_index_changed', '检索内容已变化，请重新选择资料');
      }
      return { ...block, text: seen.quote };
    });
    const citations = citedEvidence(answer, exact).map(item => ({ ...item, locator: { ...item.locator } }));
    return { text: answer.answer, citations };
  };

  return { tools, call, finish, csv };
}
