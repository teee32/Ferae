// Deliberately isolated from production. This HTTP fixture exercises real provider clients.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readingModelOutput } from '../reading/reading-model-output.mjs';

function embedding(text) {
  const vector = new Array(32).fill(0);
  for (const token of text.toLowerCase().match(/[a-z]+|[\u4e00-\u9fff]/gu) || []) vector[createHash('sha256').update(token).digest()[0] % 32] += 1;
  const norm = Math.hypot(...vector) || 1;
  return vector.map(n => n / norm);
}
export function createModelFixture({ key = 'test-model-secret', onInput } = {}) {
  return createServer(async (req, res) => {
    const send = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.headers.authorization !== 'Bearer ' + key) return send(401, { error: { message: 'Fixture key rejected' } });
    if (req.url === '/v1/models') return send(200, { data: [{ id: 'fixture-chat', object: 'model' }, { id: 'fixture-embedding', object: 'model' }] });
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    onInput?.(body);
    if (req.url === '/v1/embeddings') {
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return send(200, { object: 'list', model: body.model, data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: embedding(text) })), usage: { prompt_tokens: inputs.length * 20, total_tokens: inputs.length * 20 } });
    }
    if (req.url === '/v1/chat/completions') {
      if (body.model === 'fixture-fail-chat') return send(400, { error: { message: 'Protocol fixture rejected request' } });
      if (body.model === 'fixture-platform-skill') {
        const data = JSON.parse(body.messages.find(item => item.role === 'user').content);
        if (body.tools || data.files.length || data.upstream.length || !data.skill?.includes('Style: spring') ||
            !data.skill.includes('[shell command execution disabled by policy]') || /FORBIDDEN|RUN_COMMAND/.test(JSON.stringify(body))) {
          return send(400, { error: { message: 'Expected only the reviewed text skill' } });
        }
        return send(200, { id: body.model, object: 'chat.completion', model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Verified the selected spring style' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 234, completion_tokens: 6, total_tokens: 240 } });
      }
      if (body.model === 'fixture-platform-selected') {
        const data = JSON.parse(body.messages.find(item => item.role === 'user').content);
        if (data.excerpts?.length !== 1 || !data.excerpts[0].quote.startsWith('Frostwell selected') ||
            data.evidence?.length || data.handoff?.version !== 1 || data.handoff.decisions !== 'Use trial 82' ||
            Object.keys(data.handoff).length !== 2 || JSON.stringify(body).includes('withheld')) {
          return send(400, { error: { message: 'Expected the approved excerpt and handoff decision only' } });
        }
        return send(200, { id: body.model, object: 'chat.completion', model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Verified trial 82 input' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 305, completion_tokens: 6, total_tokens: 311 } });
      }
      if (body.model === 'fixture-platform-readonly') {
        const envelope = { id: body.model, object: 'chat.completion', model: body.model,
          usage: { prompt_tokens: 101, completion_tokens: 27, total_tokens: 128 } };
        const fail = () => send(400, { error: { message: 'Expected only selected tools and computed values' } });
        if (body.tools?.map(tool => tool.function.name).join() !== 'library_search,csv_stats' ||
          JSON.stringify(body.messages).includes('private-raw-row')) return fail();
        const results = body.messages.filter(item => item.role === 'tool');
        if (!results.length) {
          const tool_calls = [
            { id: 'search', type: 'function', function: { name: 'library_search', arguments: '{"query":"cooling"}' } },
            { id: 'stats', type: 'function', function: { name: 'csv_stats', arguments: '{}' } },
          ];
          return send(200, { ...envelope, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls },
            finish_reason: 'tool_calls' }] });
        }
        if (results.map(result => result.tool_call_id).join() !== 'search,stats') return fail();
        const block = JSON.parse(results[0].content)?.blocks?.[0];
        const mean = JSON.parse(results[1].content)?.statistics?.columns?.[1]?.mean;
        if (!block?.source_block_id || !Number.isFinite(mean)) return fail();
        const content = JSON.stringify({ answer: 'Observed average = ' + mean, source_block_ids: [block.source_block_id] });
        return send(200, { ...envelope, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
      }
      if (body.model === 'fixture-platform-planner') {
        // Protocol-only planner for the collaboration browser test. Echo only
        // the four public proposal fields. Files, credentials and private task
        // configuration must not appear in the set of candidate roles.
        let request;
        try { request = JSON.parse(body.messages.at(-1).content); }
        catch { return send(400, { error: { message: 'Expected a planning request' } }); }
        if (!Array.isArray(request?.agents) || !request.agents.length || request.agents.some(role =>
          !role || Object.keys(role).some(key => !['key', 'goal', 'depends_on', 'share_from'].includes(key)))) {
          return send(400, { error: { message: 'Expected scoped candidate roles' } });
        }
        const content = JSON.stringify(request.agents.map(({ key, goal, depends_on, share_from }) =>
          ({ key, goal, depends_on, share_from })));
        return send(200, { id: 'fixture-platform-planner', object: 'chat.completion', model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 171, completion_tokens: 92, total_tokens: 263 } });
      }
      if (body.model === 'fixture-tools') {
        const transcript = body.messages.map(message => message.content).join('\n');
        if (transcript.includes('[require-skill]') && (!transcript.includes('Review marker: blade case')
          || !transcript.includes('[shell command execution disabled by policy]') || transcript.includes('fixture-shell-marker'))) {
          return send(400, { error: { message: 'Expected activated, sanitized skill' } });
        }
        const result = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'search-1');
        const usage = { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 };
        const envelope = { id: 'fixture-tools', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model, usage };
        if (!body.tools?.some(tool => tool.function.name === 'library_search')) return send(400, { error: { message: 'Missing search tool' } });
        if (!result) {
          const tool = { id: 'search-1', type: 'function', function: { name: 'library_search', arguments: JSON.stringify({ query: 'turbine' }) } };
          return send(200, { ...envelope, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [tool] }, finish_reason: 'tool_calls' }] });
        }
        if (body.tools.some(tool => tool.function.name === 'edit_propose')) {
          const path = 'task-evidence.md';
          const context = body.messages.find(m => m.tool_call_id === 'context-1');
          const proposed = body.messages.find(m => m.tool_call_id === 'propose-1');
          const invoke = (id, name, args) => send(200, { ...envelope, choices: [{ index: 0,
            message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function',
              function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] });
          if (!context) return invoke('context-1', 'edit_context', { path });
          if (!proposed) {
            const data = JSON.parse(JSON.parse(context.content).data.text);
            const paragraphs = data.objects.filter(o => o.kind === 'paragraph');
            if (paragraphs.length !== 2 || data.boundaries[0]?.object_id !== paragraphs[0].object_id) {
              return send(400, { error: { message: 'Expected protected opening' } });
            }
            const groups = paragraphs.map(({ kind, object_id }, i) => ({
              id: i ? 'draft' : 'opening', changes: [{ path, kind, object_id, replacement: i ? 'Revised draft.' : 'Changed opening.' }],
            }));
            return invoke('propose-1', 'edit_propose', { groups: JSON.stringify(groups) });
          }
        }
        const source = JSON.parse(result.content);
        const block = source.evidence === 'source' && source.data.blocks[0];
        if (!block?.id) return send(400, { error: { message: 'Expected a retrieved source' } });
        const content = JSON.stringify({ answer: 'Turbine cooling protects the blades.', source_block_ids: [block.id] });
        return send(200, { ...envelope, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
      }
      // The cancellation test types a draft before pressing Stop. Hold the response until the client aborts.
      if (body.model === 'fixture-await-cancel') return;
      if (body.model === 'fixture-workspace-slow') await new Promise(resolve => setTimeout(resolve, 2500));
      const prompt = body.messages?.map(m => m.content).join('\n') || '';
      const evidence = [...prompt.matchAll(/"id":"([0-9a-f-]{36})","document_id"/g)].map(m => m[1]);
      const ids = [...new Set(evidence)];
      let content = 'OK';
      // Thread checkpoints have their own response schema. Source IDs in
      // this request are strings, and older turns can contain arbitrary text.
      const first = body.messages?.[0];
      if (first?.role === 'system' && first.content.startsWith('将历史对话压缩为')) {
        content = JSON.stringify({ summary: 'Historical research context (protocol fixture).' });
      } else if (ids.length) {
        const reading = readingModelOutput(prompt, ids);
        if (reading) content = JSON.stringify(reading);
        else if (prompt.includes('"nodes"')) content = JSON.stringify({ nodes: [{ id: 'root', title: 'Gas turbine', summary: 'Thermal efficiency is supported by the source.', source_block_ids: ids.slice(0, 2) }] });
        else if (prompt.includes('"concepts"')) content = JSON.stringify({ concepts: [{ name: 'Thermal efficiency', definition: 'Useful work divided by heat input.', source_block_ids: ids.slice(0, 1) }] });
        else if (prompt.includes('"translation"')) content = JSON.stringify({ translation: '燃气轮机研究', target_language: '中文', source_block_ids: ids.slice(0, 1) });
        else if (prompt.includes('"summary"') && !prompt.includes('"answer"')) content = JSON.stringify({ summary: 'The source discusses gas turbine efficiency.', source_block_ids: ids.slice(0, 2) });
        else content = JSON.stringify({ answer: 'Gas turbine efficiency depends on pressure ratio and turbine inlet temperature. This answer cites the supplied source passages.', source_block_ids: ids.slice(0, 3) });
      }
      return send(200, { id: 'fixture-completion', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 } });
    }
    return send(404, { error: { message: 'Unknown test fixture endpoint' } });
  });
}
