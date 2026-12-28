#!/usr/bin/env node
// Fresh Compose project and credentials for every run. Never consume a parent
// DATABASE_URL, NODE_OPTIONS, PG service, key, .env or test state directory.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { testFiles } from './test-files.mjs';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

const { values } = parseArgs({ options: {
  full: { type: 'boolean' }, browser: { type: 'boolean' }, codex: { type: 'boolean' }, editors: { type: 'boolean' },
  'document-tools': { type: 'boolean' }, 'previous-worker': { type: 'string' }, 'released-worker': { type: 'string' }, 'published-pdfs': { type: 'string' },
  'db-port': { type: 'string', default: '55463' },
} });
const port = Number(values['db-port']);
assert(Number.isInteger(port) && port > 1023 && port <= 65535);
assert(!values.browser || !(values.full || values.codex || values['document-tools'] || values['previous-worker'] || values['released-worker'] || values['published-pdfs']),
  'Run the platform browser matrix separately');
const base = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test' };
for (const key of ['XDG_RUNTIME_DIR', 'LD_LIBRARY_PATH', 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH', 'VIMRUNTIME', 'CI'])
  if (process.env[key]) base[key] = process.env[key];
const project = 'ferae-test-' + randomUUID();
const state = await mkdtemp(join(tmpdir(), project + '-'));
// The disposable root can be reached via /var or /tmp aliases on macOS.
// All descendants must see the same physical path during locator checks.
if (process.platform === 'darwin') base.TMPDIR = await realpath(state);
const dbEnv = { ...base, FERAE_TEST_PROJECT: project, FERAE_TEST_STATE_DIR: state, FERAE_TEST_DB_PORT: String(port) };
const file = join(state, '.env');
const stop = new AbortController();
const interrupt = () => stop.abort();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, interrupt);
async function execute(args, env, cleanup = false) {
  if (!cleanup) stop.signal.throwIfAborted();
  const child = spawn(process.execPath, args, { stdio: 'inherit', env });
  const end = () => child.kill('SIGTERM');
  if (!cleanup) stop.signal.addEventListener('abort', end, { once: true });
  try {
    const [status, reason] = await once(child, 'close');
    if (status !== 0) throw new Error('Verification failed (' + (reason ?? status) + ')');
  } finally { stop.signal.removeEventListener('abort', end); }
}
const database = ['scripts/test-database.mjs'];
try {
  await mkdir('work', { recursive: true });
  await execute(database, dbEnv);
  const settings = parseEnv(await readFile(file, 'utf8'));
  requireDisposableDatabase(settings.DATABASE_URL);
  const db = new URL(settings.DATABASE_URL);
  assert.equal(db.hostname, '127.0.0.1');
  assert.equal(db.port, String(port));
  assert.equal(db.pathname, '/ferae_test');
  assert.equal(settings.DATA_DIR, join(state, 'data'));
  const env = { ...base, FERAE_INTEGRATION_TESTS: '1' };
  const boot = ['--env-file=' + file, '--import', './scripts/env-test.mjs', '--import', 'tsx'];
  const flags = [...boot, '--test', '--test-concurrency=1'];
  if (values.editors && !values.browser) env.FERAE_REAL_EDITORS = '1';
  if (values['document-tools']) {
    const tools = process.env.FERAE_TOOLS_DIR;
    await execute([...flags, 'tests/reading/native-document-tools.test.ts'], { ...env, FERAE_NATIVE_DOCUMENT_TESTS: '1',
      ...(tools && { FERAE_TOOLS_DIR: resolve(tools) }) });
  }
  if (values.browser) {
    if (values.editors) {
      await execute([...flags, 'tests/reading/native-roundtrip.test.ts'], { ...env, FERAE_REAL_EDITORS: '1' });
    }
    for (const scene of ['graph', 'roles', 'correct', 'append']) {
      await execute([...flags, 'tests/browser/platform-live-browser.mjs'], { ...env, FERAE_TEST_BROWSER_FIXTURE: scene });
    }
    await execute([...flags, 'tests/browser/platform-extension-browser.mjs'], env);
    // This one consumer installs its own packed SDK in a temporary directory.
    // Honor a user-local npm cache without forwarding registry credentials,
    // npm startup flags, or the parent application environment to any job.
    const cache = process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE;
    await execute(['--test', 'tests/domain/platform-isolation.mjs'], {
      ...base, ...(cache && { npm_config_cache: resolve(cache) }),
    });
    await execute([...boot, 'scripts/verify-backend-events.mjs'], { ...env, FERAE_TEST_HANDOFF_CLI: '1' });
  } else if (!values['document-tools'] || values.full || values.editors || values.codex || values['previous-worker'] || values['released-worker'] || values['published-pdfs']) {
    const suites = testFiles();
    const files = [...suites.server, ...suites.domain].sort();
    assert(files.includes('tests/database/ferae-upgrade.test.mjs') && files.includes('tests/domain/handoff.test.ts'));
    if (values.full) {
      files.push('execution/check-runs.mjs');
      // On hosts with a user-local toolchain, pass only the install prefix.
      const ngspice = process.env.FERAE_DOMAIN_NGSPICE_ROOT;
      if (ngspice) env.FERAE_DOMAIN_NGSPICE_ROOT = resolve(ngspice);
      Object.assign(env, {
        FERAE_PG_RESTORE_TESTS: '1', FERAE_PLATFORM_MIGRATION_TESTS: '1', FERAE_NGSPICE_TESTS: '1',
        FERAE_DOMAIN_EDITOR_TESTS: '1', FERAE_DOMAIN_SSH_TESTS: '1', FERAE_NATIVE_SSH: '1',
        FERAE_PLUGIN_REQUIRE_SANDBOX: '1', FERAE_EXECUTION_WORKER: resolve('execution/worker.py'),
        FERAE_RUST_TESTS: '1', FERAE_PROCESSING_WORKER: resolve('dist-server/native/ferae-processing-worker'),
        FERAE_RUST_PDF_TESTS: '1', FERAE_RUST_PDF_BINARY: resolve('dist-server/native/ferae-pdf-service'),
        FERAE_TEST_LINUX_AGENT_ROOT: process.cwd(), FERAE_TEST_EXECUTION_IMAGE: 'ferae-linux:local',
      });
    }
    if (values.codex) env.FERAE_CODEX_TESTS = '1';
    if (values['released-worker']) env.FERAE_RELEASED_WORKER = resolve(values['released-worker']);
    if (values['previous-worker']) env.FERAE_PROCESSING_OLD_WORKER = resolve(values['previous-worker']);
    if (values['published-pdfs']) env.FERAE_PUBLISHED_PDF_DIR = resolve(values['published-pdfs']);
    await execute([...flags, ...files.filter(file => file !== 'tests/reading/native-document-tools.test.ts')], env);
  }
  stop.signal.throwIfAborted();
} finally {
  await execute([...database, '--down'], dbEnv, true);
  await rm(state, { recursive: true, force: true });
}
