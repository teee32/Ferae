import test from 'node:test';
import assert from 'node:assert/strict';
import { getEncoding } from 'js-tiktoken';
import { compactionBoundary, estimateTokens, historyPrompt, outputBudget } from '../../server/research/threads-context.js';

test('thread compaction retains the last two complete turns and original input', () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({ sequence: index + 1, role: index % 2 ? 'assistant' as const : 'user' as const, content: `Message ${index}` }));
  const original = JSON.stringify(messages);
  assert.equal(compactionBoundary(messages.slice(0, 4)), null);
  assert.equal(compactionBoundary(messages), 4);
  assert.equal(JSON.stringify(messages), original);
  const prompt = historyPrompt(messages.slice(4), 'Earlier discussion');
  assert.equal(prompt.length, 5);
  assert.equal(prompt[0]!.role, 'system');
  assert.equal(prompt[1]!.content, 'Message 4');
});

test('context estimates include output reservation and accept token-looking untrusted text', () => {
  const content = '中文科学文献 <|endoftext|> with English sources';
  const count = estimateTokens([{ content }]);
  assert.ok(count > 10);
  assert.equal(estimateTokens([{ content }], 2048), count + 2048);
  assert.equal(outputBudget({ context_window: null, max_output_tokens: null }), 4096);
  assert.equal(outputBudget({ context_window: 4096, max_output_tokens: 8000 }), 1024);
  assert.equal(outputBudget({ context_window: 100000, max_output_tokens: 256 }), 256);
});

test('the standalone rank table preserves the complete cl100k_base prompt count', () => {
  const reference = getEncoding('cl100k_base');
  const messages = ['中文科研札记，\n第二段 📔', 'const f = (x) => x ** 2;', '<|endoftext|>', '', 'Å e\u0301 १२'].map(content => ({ content }));
  const expected = messages.reduce((sum, { content }) => sum + 6 + reference.encode(content, [], []).length, 3);
  assert.equal(estimateTokens(messages), expected);
  assert.equal(estimateTokens(messages, 257), expected + 257);
});
