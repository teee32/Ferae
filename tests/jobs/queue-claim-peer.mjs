// A separate process has its own pool and no in-memory dispatcher state.
// Exit without finishing a successful claim to model a lost worker.
import assert from 'node:assert/strict';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

requireDisposableDatabase();
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
const options = new URL(process.env.DATABASE_URL).searchParams.get('options');
assert.match(options, /^-csearch_path=domain_[0-9a-f]{32},public$/u);
const { db } = await import('../../server/db.ts');
try {
  const { claimJob } = await import('../../server/research/jobs.ts');
  const row = await claimJob('batch');
  process.stdout.write(JSON.stringify(row?.id ?? null));
} finally { await db.end(); }
