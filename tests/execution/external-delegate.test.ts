import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { HttpError } from '../../server/errors.js';
import { mcpAgentExecutor } from '../../server/external/delegate.js';
import { DispatchRefused } from '../../server/runs/dispatch-refusal.js';
import type { Dispatch } from '../../server/runs/executor.js';
import { digest } from '../../server/research/text.js';
import { delegatedMcpFixture } from '../plugins/mcp-fixture.js';

async function fixture(t: TestContext, enabled = () => true) {
  const remote = await delegatedMcpFixture(t);
  const binding = { user_id: randomUUID(), project_id: randomUUID() };
  const tool = { tool: 'review', version: '1', environment: 'remote' };
  const input = Buffer.from('example input');
  const version = randomUUID();
  const request: Dispatch = {
    ...binding, run_id: randomUUID(), signal: new AbortController().signal, external_id: null,
    input: { ...tool, project_id: binding.project_id, input_version_ids: [version], kind: 'report', artifact_id: null, expected_version_id: null },
    describe: async id => ({
      id, artifact_id: randomUUID(), project_id: binding.project_id, author_id: binding.user_id,
      kind: 'model', parent_id: null, input_version_ids: [], run_id: null,
      sha256: digest(input), byte_size: input.length, sealed_at: new Date(), created_at: new Date(), received_chunks: [0], chunk_bytes: 8 * 1024 * 1024,
    }),
    async *read(id) { assert.equal(id, version); yield input; },
    async authorize() {},
  };
  const agent = mcpAgentExecutor({
    binding, ...tool, remoteTool: 'approved_review', enabled,
    async connection() { return { url: remote.url, headers: {} }; },
  });
  const reply = (data: Record<string, unknown>) => {
    remote.reply = { content: [{ type: 'text', text: JSON.stringify({ task_id: request.run_id, ...data }) }] };
  };
  return { request, agent, reply, remote, input, version };
}

test('outbound MCP agent uses approved HTTPS, pinned inputs, lookup, verified output and explicit cancellation', async t => {
  const { request, agent, reply, remote, input, version } = await fixture(t);
  assert.equal(agent.idempotent, false);
  reply({ status: 'running' });
  const submitted = await agent.submit(request);
  assert.deepEqual(submitted, { status: 'running', external_id: request.run_id });
  assert.equal(remote.requests.at(-1)?.params.name, 'approved_review');
  assert.deepEqual(remote.requests.at(-1)?.params.arguments, {
    task_id: request.run_id, action: 'submit', output_kind: request.input.kind,
    files: [{ version_id: version, kind: 'model', sha256: digest(input), data_base64: input.toString('base64') }],
  });
  const result = Buffer.from('review complete');
  reply({ status: 'succeeded', data_base64: result.toString('base64'), sha256: digest(result) });
  const report = await agent.lookup(request);
  assert.equal(report.status, 'succeeded');
  assert.deepEqual(Buffer.concat(await Array.fromAsync(report.bytes)), result);
  assert.deepEqual(remote.requests.at(-1)?.params.arguments, { action: 'lookup', task_id: request.run_id });
  reply({ status: 'cancelled' });
  await agent.cancel({ ...request, authorize: undefined });
  assert.deepEqual(remote.requests.at(-1)?.params.arguments, { action: 'cancel', task_id: request.run_id });
});

test('disabling an MCP delegate refuses further lookups but still allows cancelling the same task', async t => {
  let enabled = true;
  const { request, agent, reply, remote } = await fixture(t, () => enabled);
  reply({ status: 'running' });
  const running = await agent.submit(request);
  assert.equal(running.status, 'running');
  const handle = { ...request, external_id: running.external_id ?? null };
  const sent = remote.requests.length;
  enabled = false;
  await assert.rejects(agent.lookup(handle),
    error => error instanceof DispatchRefused && error.code === 'tool_unavailable');
  assert.equal(remote.requests.length, sent);
  reply({ status: 'cancelled' });
  await agent.cancel({ ...handle, authorize: undefined });
  assert.deepEqual(remote.requests.at(-1)?.params.arguments, { action: 'cancel', task_id: request.run_id });
});

test('outbound checks binding and revocation after reading inputs, before any network exchange', async t => {
  const { request, agent, remote, input } = await fixture(t);
  await assert.rejects(agent.submit({ ...request, project_id: randomUUID() }), { code: 'agent_binding' });
  let staged = false;
  await assert.rejects(agent.submit({
    ...request, async *read() { yield input; staged = true; },
    async authorize() {
      assert.ok(staged);
      throw new HttpError(403, 'external_denied', 'revoked');
    },
  }), { code: 'external_denied' });
  assert.ok(staged);
  assert.equal(remote.requests.length, 0);
});

test('outbound never accepts a mismatched task, unverified bytes or uncertain cancellation', async t => {
  const { request, agent, reply } = await fixture(t);
  reply({ status: 'missing', task_id: randomUUID() });
  assert.equal((await agent.lookup(request)).status, 'unknown');
  reply({ status: 'missing' });
  assert.equal((await agent.submit(request)).status, 'unknown');
  assert.equal((await agent.lookup(request)).status, 'missing');
  // A missing reply to an early cancel must leave the durable retry pending.
  await assert.rejects(agent.cancel(request), { code: 'cancel_unknown' });
  reply({ status: 'cancelled' });
  await agent.cancel(request);
  reply({ status: 'succeeded', data_base64: 'YQ==', sha256: digest('b') });
  await assert.rejects(agent.lookup(request), { code: 'invalid_output' });
  reply({ status: 'running' });
  await assert.rejects(agent.cancel(request), { code: 'cancel_unknown' });
});
