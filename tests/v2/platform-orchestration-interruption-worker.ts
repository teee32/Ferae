import assert from 'node:assert/strict';
import { registerReceiptFixture } from './platform-orchestration-interruption-adapter.mjs';

assert.match(new URL(process.env.DATABASE_URL!).searchParams.get('options')!, /^-csearch_path=domain_[a-f0-9]{32},public$/);
assert.ok(process.connected && process.send, 'Only the owning test process can launch this worker');
process.once('disconnect', () => process.exit(1));
registerReceiptFixture();
const { readingHost } = await import('../../server/platform/reading.js');
const { startAgentWorker } = await import('../../server/platform/orchestration/worker.js');

// The test will terminate this process while a status RPC is in flight.
// A different process must recover using only the committed job and receipt.
startAgentWorker(readingHost([]), { concurrency: 4, pollMs: 50 });
process.send('ready');
