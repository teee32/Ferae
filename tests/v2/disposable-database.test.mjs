import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireDisposableDatabase } from './disposable-database.mjs';

test('integration suites refuse databases that are not named as disposable', () => {
  for (const url of ['postgresql://vibe_test:secret@127.0.0.1:55432/vibe_test', 'postgresql://vibe_test@db/vibe_e2e?options=-csearch_path%3Dx']) requireDisposableDatabase(url);
  for (const url of ['postgresql://vibe:secret@db:5432/vibe', 'postgresql://vibe@db/vibe_test_copy', 'postgresql://vibe@db/', 'postgresql://vibe@db/prod?name=vibe_test']) {
    assert.throws(() => requireDisposableDatabase(url), /refusing/u);
  }
  assert.throws(() => requireDisposableDatabase(''), /explicit disposable/u);
  assert.throws(() => requireDisposableDatabase('not a url'), /not a valid/u);
  // Never include a connection string, decoded path or password in diagnostics.
  assert.throws(() => requireDisposableDatabase('postgresql://vibe:hunter2@db/vibe'), (error) => !String(error).includes('hunter2'));
});

test('integration suites refuse ambiguous database selection and inherited production files', () => {
  for (const url of [
    'https://host/db_test',
    'postgresql://host/db_test?database=other',
    'postgresql://host/db_e2e?host=other',
    'postgres://host/db%2Fother_test',
    'postgres://host/db_test?dbName=other',
  ]) assert.throws(() => requireDisposableDatabase(url), /refusing/);
  for (const key of ['DATABASE_URL_FILE', 'DATA_DIR_FILE', 'MASTER_KEY_FILE', 'BOOTSTRAP_TOKEN_FILE']) {
    const before = process.env[key];
    try {
      process.env[key] = '/never/read/a/real/file';
      assert.throws(() => requireDisposableDatabase('postgres://host/db_test'), /file overrides/);
    } finally {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    }
  }
});
