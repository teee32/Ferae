// Optional compatibility run against a hash-checked offline Qwen model.
// Only the standalone Workbench and synthetic inputs are used.
// No Reading environment, stored credentials or PostgreSQL connection is needed.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { plannerModel } from '../agents/platform-acceptance-local-runtime.mjs';

const browser = fileURLToPath(new URL('./browser.ts', import.meta.url));
const tools = fileURLToPath(new URL('./live-model.ts', import.meta.url));
const checksum = value => createHash('sha256').update(value).digest('hex');

const runTool = process.env.FERAE_WORKBENCH_LIVE_TOOL === '1';
const task = runTool ? 'answers from the latest approved file via read_text' : 'reviews and exports two endings';
test(`a separate SQLite Workbench ${task} with live CPU inference`, async t => {
  assert.equal(process.env.NODE_ENV, 'test');
  const writing = !runTool && process.env.FERAE_WORKBENCH_GREEDY !== '1';
  const model = await plannerModel(t, { writing });
  const env = {
    WORKBENCH_MODEL_URL: model.origin + '/v1',
    WORKBENCH_MODEL: model.model,
    WORKBENCH_MODEL_KEY: model.token,
    NODE_ENV: 'test',
  };
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH', 'FERAE_DOMAIN_NGSPICE_ROOT']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const args = runTool ? [tools] : [browser, '--live'];
  // Keep provider responses, the child's environment and the browser's
  // authenticated state out of the test log even if a model echoes its input.
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', ...args], { env, signal: t.signal }).catch(error => {
      const stdout = String(error.stdout ?? '');
      const number = stdout.match(/edited: (\d{4}),/)?.[1];
      const answer = stdout.match(/answer: '([^']*)'/)?.[1];
      t.diagnostic(JSON.stringify({
        model: model.model, writing, status: error.code,
        ...(runTool && { readText: stdout.includes("'read_text'"),
          succeeded: stdout.includes("status: 'succeeded'"),
          exact: !!number && answer?.trim() === number, contained: !!number && !!answer?.includes(number) }),
        rejectedEcho: error.stdout?.includes('回显了原文或连续重复'),
        samples: model.calls.map(turn => ({
          ms: turn.end && Math.round(turn.end - turn.start),
          bytes: Buffer.concat(turn.response).length,
        })),
      }));
      throw Error('The unmodified Workbench acceptance script failed');
    });
  if (runTool) {
    assert.match(stdout, /status: 'succeeded'/);
    assert.ok(model.calls.length >= 2 && model.calls.length <= 4);
    const requests = model.calls.map(turn => JSON.parse(Buffer.concat(turn.request).toString()));
    assert.ok(requests.every(request => request.model === model.model));
    assert.ok(requests[0].tools.some(tool => tool.function.name === 'read_text'));
    assert.ok(!JSON.stringify(requests[0]).includes('The train departs at platform'));
    const receipt = requests.at(-1).messages.find(message => message.role === 'tool');
    assert.ok(receipt);
    const value = JSON.parse(receipt.content).observation;
    const number = /^The train departs at platform ([1-9]\d{3})\.$/.exec(value)?.[1];
    assert.ok(number);
    const result = JSON.parse(Buffer.concat(model.calls.at(-1).response).toString());
    assert.equal(result.choices[0].message.content.trim(), number);
    assert.equal(result.choices[0].finish_reason, 'stop');
    const totals = await model.counters();
    const turns = model.calls.map(turn => JSON.parse(Buffer.concat(turn.response).toString()).usage);
    assert.equal(totals.prompt, turns.reduce((sum, turn) => sum + turn.prompt_tokens, 0));
    assert.equal(totals.generated, turns.reduce((sum, turn) => sum + turn.completion_tokens, 0));
    assert.ok(totals.prompt > 0 && totals.generated > 0);
    t.diagnostic(JSON.stringify({ model: model.model, totals, turns: requests.length }));
    return;
  }
  assert.ok(stdout.includes('Live manuscript review and export passed ' + model.model));
  assert.ok(stdout.includes('Browser checks passed'));
  assert.ok(!stdout.includes('SKIP'), 'Supply ngspice for the other Workbench domain');
  assert.equal(model.calls.length, 2);
  const samples = [];
  for (const turn of model.calls) {
    const request = JSON.parse(Buffer.concat(turn.request).toString());
    const response = JSON.parse(Buffer.concat(turn.response).toString());
    assert.equal(request.model, model.model);
    assert.equal(request.messages.length, 1);
    assert.equal(request.messages[0].role, 'user');
    assert.ok(request.messages[0].content.includes('不，我要等到落潮。'));
    assert.ok(!request.messages[0].content.includes('我们走吧'));
    assert.equal(response.model, model.model);
    const choice = response.choices[0];
    assert.equal(choice.finish_reason, 'stop');
    const text = choice.message.content.trim();
    assert.ok(text && !text.includes(model.token));
    const { prompt_tokens, completion_tokens } = response.usage;
    assert.ok(prompt_tokens > 0 && completion_tokens > 0);
    assert.equal(response.timings.prompt_n, prompt_tokens);
    assert.equal(response.timings.predicted_n, completion_tokens);
    samples.push({
      prompt: prompt_tokens, generated: completion_tokens, ms: Math.round(turn.end - turn.start),
      prompt_sha256: checksum(request.messages[0].content), output_sha256: checksum(text),
    });
  }
  assert.notEqual(samples[0].prompt_sha256, samples[1].prompt_sha256);
  assert.notEqual(samples[0].output_sha256, samples[1].output_sha256);
  const totals = await model.counters();
  for (const key of ['prompt', 'generated']) assert.equal(totals[key], samples[0][key] + samples[1][key]);
  t.diagnostic(JSON.stringify({ model: model.model, writing, totals, samples }));
});
