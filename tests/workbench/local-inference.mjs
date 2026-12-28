// Optional local inference for the two smoke clients. Use synthetic data only.
// Run from the repo root after installing node-llama-cpp under work/inference.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const [path] = process.argv.slice(2);
if (!path) throw Error('Pass a local GGUF file');
const require = createRequire(resolve('work/inference/package.json'));
const { getLlama, LlamaChatSession } = await import(pathToFileURL(require.resolve('node-llama-cpp')).href);
const llama = await getLlama({ gpu: false, build: 'never' });
const model = await llama.loadModel({ modelPath: resolve(path) });
const threads = Number(process.env.TEST_MODEL_THREADS ?? 3);
if (!Number.isInteger(threads) || threads <= 0) throw Error('Invalid thread count');
const context = await model.createContext({ contextSize: 4096, threads });

// This small model does not implement native tool calls. Translate constrained
// model output into Chat Completions for the text-vs-syntax selection test.
// No expected answer, file bytes or workspace handle are provided by this host.
async function decide(session, messages, tools) {
  const goal = messages.find((m) => m.role === 'user').content;
  // For a host with only no-argument actions, let the model choose the
  // requested action or decline. Derive the choices solely from the API.
  if (tools.every(t => Object.keys(t.function.parameters.properties ?? {}).length === 0)) {
    const choices = tools.map(t => t.function.name);
    const grammar = await llama.createGrammarForJsonSchema({
      type: 'object', properties: { action: { enum: [...choices, 'decline'] } },
    });
    const prompt = [
      'Select the available tool that performs the request, or decline if none applies.',
      ...tools.map(t => t.function.name + ': ' + t.function.description),
      'User request: ' + goal, 'Return a JSON object containing the action.',
    ].join('\n');
    const choice = grammar.parse(await session.prompt(prompt, { grammar, maxTokens: 96, temperature: 0, seed: 86 }));
    if (choice.action === 'decline') return { role: 'assistant', content: 'decline' };
    return { role: 'assistant', content: null, tool_calls: [{
      type: 'function', id: randomUUID(), function: { name: choice.action, arguments: '{}' },
    }] };
  }
  const user = JSON.parse(goal);
  const available = tools.map((t) => t.function.name);
  const last = messages.at(-1);
  const schema = {
    type: 'object',
    properties: { action: { enum: [...available, 'answer'] }, value: { type: 'string' } },
  };
  const grammar = await llama.createGrammarForJsonSchema(schema);
  const prompt =
    last.role === 'tool'
      ? `You have already read the file. The request was: ${user.goal}
File contents: ${JSON.parse(last.content).observation}
Return a JSON object with "action": "answer" and "value" containing just your answer.`
      : `Choose the next action based on the input, user request and observations.
Choose read_text to open a text file, set value to the filename exactly.
Choose check_javascript to validate JS source syntax.
Choose answer to answer based on the tool result, set value to your final response.
If no tool result yet, use the most useful tool now. After getting a result answer directly.
Input filenames: ${user.files.join(', ')}
User request: ${user.goal}
No tool results yet.
Return only the next action and value in JSON.`;
  const raw = await session.prompt(prompt, { grammar, maxTokens: 128, temperature: 0, seed: 86 });
  const { action, value } = grammar.parse(raw);
  return action === 'answer'
    ? { role: 'assistant', content: value }
    : {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            type: 'function',
            id: randomUUID(),
            function: {
              name: action,
              arguments: JSON.stringify(action === 'read_text' ? { name: value } : {}),
            },
          },
        ],
      };
}
const server = createServer(async (req, res) => {
  try {
    if (
      req.method !== 'POST' ||
      req.url !== '/v1/chat/completions' ||
      !req.headers['content-type']?.startsWith('application/json')
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 100000) throw Error();
      chunks.push(chunk);
    }
    const { messages, tools } = JSON.parse(Buffer.concat(chunks));
    const started = Date.now();
    const sequence = context.getSequence();
    const session = new LlamaChatSession({ contextSequence: sequence });
    try {
      const message = tools
        ? await decide(session, messages, tools)
        : {
            role: 'assistant',
            content: await session.prompt(messages.at(-1).content, {
              maxTokens: 180,
              temperature: 0.55,
              seed: 922,
            }),
          };
      if (process.env.TEST_MODEL_TIMING === '1') {
        console.log({ elapsedMs: Date.now() - started, toolCall: Boolean(message.tool_calls), messages: messages.length });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message }] }));
    } finally {
      session.dispose();
      sequence.dispose();
    }
  } catch {
    res.writeHead(500);
    res.end();
  }
});
server.listen(Number(process.env.TEST_MODEL_PORT || 4499), '127.0.0.1', () =>
  console.log('Inference ready on loopback', server.address().port),
);
