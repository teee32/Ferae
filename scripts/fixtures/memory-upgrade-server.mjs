// Launched only by verify-memory-upgrade.mjs. Do not read deployment settings.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha } from '../work-client.mjs';
import { verifyDeferred } from './memory-upgrade-deferred.mjs';
import { client } from './memory-upgrade-client.mjs';
import { modelFixture, seed, verifyHistory } from './memory-upgrade-history.mjs';

assert.ok(process.send && process.env.NODE_ENV === 'test');
const [{ phase, database, previous, expected: names }] = await once(process, 'message');
const scratch = process.env.PGHOST;
assert.match(scratch, /^\/tmp\/ferae-memory-test-[0-9A-Za-z]{6}$/u);
assert.match(database, /^[a-z_]+_test$/u);
assert.equal(process.env.DATABASE_URL, `postgresql://ferae_test@localhost/${database}?host=${encodeURIComponent(scratch)}`);
const fixture = modelFixture();
const directory = join(process.cwd(), 'server');
const load = file => import(pathToFileURL(join(directory, file + '.ts')));
const { db, migrate } = await load('db');
const rows = async (sql, args) => (await db.query(sql, args)).rows;
const ledger = () => rows('SELECT name,applied_at::text FROM schema_migrations ORDER BY name');
const seedHistory = phase === 'previous';
const old = seedHistory || phase === 'rollback';

// Include timestamp precision, bytea, job payloads, evidence and references.
// A snapshot contains only counts and digests, never raw table contents.
async function snapshot(memory) {
  const tables = await rows(`SELECT tablename FROM pg_tables WHERE schemaname='public'
    AND tablename<>'schema_migrations' AND (left(tablename,7)='memory_')=$1 ORDER BY tablename`, [memory]);
  const result = {};
  for (const { tablename } of tables) {
    assert.match(tablename, /^[a-z0-9_]+$/u);
    const data = await rows(`SELECT to_jsonb(t)::text COLLATE "C" AS body FROM "${tablename}" t ORDER BY 1`);
    if (data.length || memory) result[tablename] = { count: data.length, hash: sha(JSON.stringify(data)) };
  }
  return result;
}

async function scans() {
  // No other application or worker is running during migration. Flush this
  // backend's counters before comparing access to preexisting private history.
  await db.query('SELECT pg_stat_force_next_flush()');
  return rows(`SELECT relname,seq_scan,idx_scan FROM pg_stat_user_tables
    WHERE schemaname='public' AND relname<>'schema_migrations' AND left(relname,7)<>'memory_'
    ORDER BY relname`);
}

async function install() {
  const [server] = await rows(`SELECT current_database() AS name, inet_server_addr() IS NULL AS local,
    current_setting('data_directory') AS dir, current_setting('server_version') AS version`);
  assert.ok(server.name === database && server.local && server.dir === join(scratch, 'pg'));
  assert.match(server.version, /^17\./u);
  const files = readdirSync(join(directory, 'migrations')).filter(name => name.endsWith('.sql')).sort();
  assert.deepEqual(files, names, 'Migration set changed during the exercise');
  if (previous) assert.deepEqual(await ledger(), previous.ledger);
  const before = previous && await scans();
  await migrate();
  const applied = await ledger();
  assert.deepEqual(applied.map(row => row.name), names);
  if (previous) assert.deepEqual(applied.slice(0, previous.ledger.length), previous.ledger);
  await migrate();
  assert.deepEqual(await ledger(), applied);
  if (previous) assert.deepEqual(await scans(), before, 'Migration touched historical user tables');
  const extensions = await rows("SELECT extname,extversion FROM pg_extension WHERE extname IN ('vector','pg_trgm') ORDER BY extname");
  assert.deepEqual(extensions.map(row => row.extname), ['pg_trgm', 'vector']);
  if (old) {
    assert.deepEqual(await snapshot(true), {});
    if (seedHistory) console.log('PostgreSQL', server.version, extensions);
  } else {
    const memory = await snapshot(true);
    assert.ok(memory.memory_items && memory.memory_settings);
    if (previous?.memory) assert.deepEqual(memory, previous.memory);
    else assert.ok(Object.values(memory).every(value => !value.count), 'Unexpected historical import');
    const indexes = await rows(`SELECT i.indexrelid::regclass::text AS name,i.indisvalid AND i.indisready AS ready
      FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid WHERE left(c.relname,7)='memory_'`);
    assert.ok(indexes.every(row => row.ready));
    for (const name of ['memory_fts', 'memory_substring', 'memory_exact', 'memory_choice', 'memory_scope',
      'memory_jobs_claim', 'memory_jobs_restart', 'memory_activity_due', 'memory_unorganized'])
      assert.ok(indexes.some(index => index.name === name), 'Missing index: ' + name);
    console.log(phase, applied.length, 'migrations, repeated unchanged,', indexes.length, 'memory indexes ready');
  }
  if (previous) assert.deepEqual(await snapshot(false), previous.history);
  return applied;
}

async function verifyDefaults(api) {
  const settings = await api.get('/memory/settings');
  assert.equal(settings.version, 0);
  assert.deepEqual(settings.provider_revision_ids, []);
  for (const key of ['enabled', 'auto_capture', 'background', 'learn_from_tasks', 'across_projects', 'include_shared'])
    assert.equal(settings[key], false, key);
}

async function exercise() {
  const applied = await install();
  const socket = join(scratch, 'api.sock');
  const { createApp } = await load('app');
  const { projectExecutors } = await load('handoff/domains');
  const { startResearchWorker } = await load('research/worker');
  const runtime = await load('credentials/runtime');
  const executors = projectExecutors();
  const app = await createApp({ logger: false, agentWorker: true, executorWorker: true, executors });
  let stop;
  try {
    // Unix sockets have no IP. Count every request in one loopback rate-limit bucket.
    app.server.on('connection', peer => Object.defineProperty(peer, 'remoteAddress', { value: '127.0.0.1' }));
    await app.listen({ path: socket });
    // Run the standard worker set. A mistakenly scheduled historical task
    // leaves a durable job even if the consumer has already finished it.
    stop = await startResearchWorker(executors);
    if (phase === 'deferred_restore') {
      // install() has already compared every table against the quiescent
      // post-withdrawal snapshot, including the original deferred timestamp.
      const { state } = previous;
      const browser = client(socket);
      assert.equal((await browser.login(state.member.device)).user.id, state.member.user.id);
      await verifyDeferred(browser, client(socket, state.owner.session), state, rows, true);
      return { restored: true };
    }
    if (phase === 'fresh') {
      const first = client(socket);
      assert.equal((await first.get('/system/status')).initialized, false);
      assert.deepEqual(await snapshot(false), {});
      await first.register({ name: 'Fresh owner', bootstrap_token: process.env.BOOTSTRAP_TOKEN });
      await verifyDefaults(first);
      return { installed: true };
    }
    const state = seedHistory ? await seed(socket, fixture) : previous.state;
    await verifyHistory(socket, state, runtime, phase);
    let history = await snapshot(false);
    if (previous) assert.deepEqual(history, previous.history);
    assert.equal(history.model_usage.count, previous?.memory ? 6 : 5);
    if (seedHistory) console.log('previous:', Object.keys(history).length, 'populated tables, five explicit protocol fixture calls');
    else console.log(phase, 'historical HTTP reads, Full grant and temporary grant expiration verified');
    if (!old) {
      const api = client(socket, state.member.session);
      if (!previous.memory) {
        await verifyDefaults(api);
        assert.deepEqual((await api.post('/memory/search', {})).items, []);
        assert.deepEqual((await api.get('/memory/uses/conversation/' + state.answer.id)).items, []);
        assert.deepEqual((await api.get('/memory/uses/agent_job/' + state.run)).items, []);
        assert.ok(Object.values(await snapshot(true)).every(value => !value.count));
      }
      if (phase !== 'legacy_restore') {
        const { verifyMemory } = await import('./memory-upgrade-indexes.mjs');
        await verifyMemory(db, api, state, phase, fixture);
        if (phase === 'upgrade') {
          // The user's one indexing request creates an embedding space and
          // usage receipt. The other historical tables must remain unchanged.
          const after = await snapshot(false);
          const { embedding_spaces, model_usage, ...rest } = after;
          assert.deepEqual({ ...rest, model_usage: history.model_usage }, history);
          assert.equal(embedding_spaces.count, 1);
          assert.equal(model_usage.count, 6);
          history = after;
          console.log('upgrade: one explicit embedding protocol request after opt-in');
        }
      }
    }
    if (['memory_restore', 'legacy_restore', 'rollback'].includes(phase)) {
      const browser = client(socket);
      const signedIn = await browser.login(state.member.device);
      assert.equal(signedIn.user.id, state.member.user.id);
      if (phase === 'memory_restore') {
        const item = '/memory/items/' + state.item.id;
        const linked = '/memory/items/' + state.linked.id;
        const shared = '/memory/items/' + state.shared.id;
        const admin = client(socket, state.owner.session);
        await admin.denied(item);
        await admin.denied(linked);
        await admin.denied('/memory/items/' + state.privateNote.id);
        assert.equal((await admin.get(shared)).scope, 'shared');
        await browser.post(shared + '/share', { expected_version: state.shared.version, action: 'withdraw' });
        await admin.denied(shared);
        assert.deepEqual(await browser.get(item), state.item);
        assert.deepEqual(await browser.get(linked), state.linked);
        // Withdraw only the project link, after verifying the restored data.
        await admin.send('DELETE', state.base + state.doc);
        await browser.denied(linked);
        assert.deepEqual((await browser.post('/memory/search', { project_id: state.project_id, q: 'Cooling' })).items, []);
        assert.deepEqual(await browser.get(item), state.item);
        const edited = await browser.patch(item, { expected_version: state.item.version, content: 'Use micrometers' });
        assert.equal(edited.indexed, false);
        assert.deepEqual(await rows('SELECT item_id FROM memory_embeddings'), []);
        await verifyDeferred(browser, admin, state, rows, false);
        history = await snapshot(false);
      }
      console.log(phase, 'original passkey accepted by a new session');
    }
    if (!old) assert.deepEqual(await rows(`SELECT (SELECT count(*)::int FROM memory_jobs) AS jobs,
      (SELECT count(*)::int FROM memory_activity) AS activity`), [{ jobs: phase === 'memory_restore' ? 1 : 0, activity: 0 }]);
    const usage = await rows(`SELECT revision_id,grant_id,purpose,status,count(*)::int AS calls FROM model_usage
      GROUP BY revision_id,grant_id,purpose,status ORDER BY calls DESC`);
    const expected = [{ revision_id: state.revision, grant_id: state.full, purpose: 'chat', status: 'success', calls: 5 }];
    if (phase === 'upgrade' || previous?.memory)
      expected.push({ revision_id: state.embedding, grant_id: state.embeddingGrant, purpose: 'embedding', status: 'success', calls: 1 });
    assert.deepEqual(usage, expected);
    return { state, ledger: applied, history, ...!old && { memory: await snapshot(true) } };
  } finally {
    await stop?.();
    await app.close();
  }
}

try {
  const result = await exercise();
  assert.equal(fixture.count(), seedHistory ? 5 : phase === 'upgrade' ? 1 : 0, 'Unexpected model or network activity');
  process.send(result);
} finally {
  await db.end();
  process.disconnect();
}
