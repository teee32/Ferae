import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { createPdfServer } from '../../deploy/pdf/service.mjs';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { poppler } from './poppler.mjs';

export async function pdfDatabase(t: TestContext) {
  requireDisposableDatabase();
  assert(poppler, 'Install Poppler (pdfinfo, pdftoppm, pdftotext) before the PDF integration suite');
  const originalUrl = process.env.DATABASE_URL;
  assert(originalUrl, 'Explicit disposable DATABASE_URL required');
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const admin = new pg.Client({ connectionString: originalUrl });
  await admin.connect();
  cleanup.defer(() => admin.end());
  const schema = 'pdf_' + randomUUID().replaceAll('-', '');
  await admin.query('BEGIN');
  await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query('COMMIT');
  cleanup.defer(async () => { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); });
  const url = new URL(originalUrl);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const directory = await mkdtemp(join(tmpdir(), 'ferae-pdf-'));
  cleanup.defer(() => rm(directory, { recursive: true, force: true }));
  const token = randomBytes(32).toString('base64url');
  const service = await createPdfServer({ token, dataDir: join(directory, 'sidecar'), minFreeBytes: 1, binaries: poppler });
  cleanup.defer(() => service.stop());
  await new Promise<void>((resolve, reject) => {
    service.once('error', reject);
    service.listen(0, '127.0.0.1', resolve);
  });
  const env = { DATABASE_URL: url.href, DATA_DIR: directory, PDF_SERVICE_TOKEN_FILE: undefined,
    PDF_SERVICE_TOKEN: token, PDF_SERVICE_URL: 'http://127.0.0.1:' + service.address().port };
  const set = (key: string, value?: string) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    cleanup.defer(() => set(key, previous));
    set(key, value);
  }
  const { db, migrate, closeDb } = await import('../../server/db.js');
  cleanup.defer(closeDb);
  await migrate();
  return { db, directory, token, cleanup };
}
