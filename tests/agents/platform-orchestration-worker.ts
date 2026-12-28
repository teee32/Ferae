/** Runs only in a disposable subprocess spawned by the orchestration test. */
import assert from 'node:assert/strict';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import type { AgentHost, AgentReport } from '../../server/platform/orchestration/types.js';

requireDisposableDatabase();
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
const origin = process.env.FERAE_AGENT_TEST_ORIGIN!;
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const { db } = await import('../../server/db.js');
const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
const host: AgentHost = {
  async pin() { throw new Error('The run must already be pinned'); },
  async authorize() {},
  async execute(request) {
    const response = await fetch(origin + '/' + request.run_id, { method: 'POST', signal: request.signal });
    assert.equal(response.status, 200);
    await response.text();
    // The external operation has committed. Die without returning the receipt
    // to the worker so that restart has to query by the very same run_id.
    process.exit(75);
  },
  async lookup(request) {
    const response = await fetch(origin + '/' + request.run_id, { signal: request.signal });
    assert.equal(response.status, 200);
    return await response.json() as AgentReport;
  },
};
assert.equal(await processAgentTask(host), true);
await db.end();
