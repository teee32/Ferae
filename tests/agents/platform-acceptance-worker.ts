/** Child of platform-acceptance.test.ts. A fresh process has no in-memory grants. */
import assert from 'node:assert/strict';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.match(process.env.MODEL_ALLOWED_ORIGINS!, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.match(new URL(process.env.DATABASE_URL!).searchParams.get('options')!, /^-csearch_path=domain_[a-f0-9]{32},public$/);
const { closeDb } = await import('../../server/db.js');
const { readingHost } = await import('../../server/platform/reading.js');
const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
const host = readingHost([]);
try {
  assert.equal(await processAgentTask(host), true);
  assert.equal(await processAgentTask(host), true);
  assert.equal(await processAgentTask(host), false);
} finally {
  await closeDb();
}
