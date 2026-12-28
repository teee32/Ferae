// Real Ferae worker for the dedicated, disposable Linux handoff test.
import assert from 'node:assert/strict';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(process.connected && process.send, 'The owning test must supply an IPC channel');
assert.match(new URL(process.env.DATABASE_URL).searchParams.get('options'), /^-csearch_path=domain_[a-f0-9]{32},public$/u);
assert.equal(process.env.FERAE_PLUGIN_REMOTE_MODES, 'workspace');
assert.ok(process.env.FERAE_EXECUTION_SOCKET);
assert.equal(process.env.FERAE_PLUGIN_SANDBOX, undefined);

const { closeDb } = await import('../../server/db.ts');
const { readingHost } = await import('../../server/platform/reading.ts');
const { startAgentWorker } = await import('../../server/platform/orchestration/worker.ts');
const stop = startAgentWorker(readingHost([]), { concurrency: 1, pollMs: 100 });
process.once('disconnect', async () => {
  await stop();
  await closeDb();
});
process.send('ready');
