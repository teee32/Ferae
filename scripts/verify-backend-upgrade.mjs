// Optional three-release smoke test. Invoke with the roots of three built checkouts.
// No URL is accepted. Both database and files live under a new private directory.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve, join, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.ok(process.platform === 'linux' && process.getuid() !== 0, 'Use an ordinary Linux account.');
const roots = process.argv.slice(2).map((path) => resolve(path));
assert.equal(new Set(roots).size, 3, 'Supply three distinct roots.');
assert.equal(roots.length, 3, 'Pass the three checkout roots: main, integration, combined trial.');
const paths = roots.map((root) =>
  readdirSync(join(root, 'dist-server/migrations'))
    .filter((x) => x.endsWith('.sql'))
    .sort(),
);
assert.ok(
  paths[0].at(-1).startsWith('021-') &&
    paths[1].includes('041-project-handoff.sql') &&
    paths[2].includes('041-project-handoff.sql'),
  'Use a 021 installation, then two checkouts with the project handoff migrations.',
);
for (let i = 1; i < paths.length; i++) {
  for (const name of paths[i - 1]) {
    const sql = (root) => readFileSync(join(root, 'dist-server/migrations', name));
    assert.ok(sql(roots[i - 1]).equals(sql(roots[i])), 'Published migration changed: ' + name);
  }
}
for (const k of Object.keys(process.env)) {
  if (!['PATH', 'HOME', 'LD_LIBRARY_PATH'].includes(k)) delete process.env[k];
}
const exec = (program, args) =>
  execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
try {
  process.env.PATH = exec('pg_config', ['--bindir']).trim() + delimiter + process.env.PATH;
} catch {}
const revisions = roots.map((root) => exec('git', ['-C', root, 'rev-parse', 'HEAD']).trim());
// Two independently shipped lines share these prefixes. The exact file
// names are their ledger identities. Reject other collisions or renamed SQL.
const pairs = {
  '042': ['042-external-clients.sql', '042-local-execution.sql'],
  '043': ['043-index-publisher.sql', '043-project-constraints.sql'],
  '044': ['044-project-knowledge.sql', '044-run-environment.sql'],
};
for (const [i, root] of roots.entries()) {
  const release = JSON.parse(readFileSync(join(root, 'dist-server/release.json'), 'utf8'));
  assert.equal(release.dirty, false, 'Build in a clean checkout.');
  assert.equal(release.git_sha, revisions[i], 'Rebuild the checkout with npm run build.');
  for (const name of paths[i]) {
    const sql = (folder) => readFileSync(join(root, folder, 'migrations', name));
    assert.ok(sql('server').equals(sql('dist-server')), 'Mismatched release SQL: ' + name);
  }
  const grouped = Object.groupBy(paths[i], (name) => name.split('-')[0]);
  for (const [prefix, names] of Object.entries(grouped)) {
    if (names.length > 1) assert.deepEqual(names, pairs[prefix], 'Unexpected migration collision: ' + prefix);
  }
  if (i === 2) for (const [prefix, pair] of Object.entries(pairs)) assert.deepEqual(grouped[prefix], pair);
}
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
listener.close();
await once(listener, 'close');
process.umask(0o077);
const { client, sha } = await import(pathToFileURL(join(roots.at(-1), 'scripts/work-client.mjs')));
const tmp = mkdtempSync('/tmp/release-test-');
const pg = join(tmp, 'postgres');
const dbURL = (name) => 'postgresql://backend_test@127.0.0.1:' + port + '/' + name;
const project_id = randomUUID(),
  owner = randomUUID(),
  editor = randomUUID();
const workspace = randomUUID(),
  oldJob = randomUUID();
const input = [Buffer.from('item,count\nA,4\nB,14\n'), Buffer.from('item,count\nA,4\nB,54\n')];
const path = '/projects/' + project_id + '/handoff';
const target = (kind, previous) => ({
  project_id,
  kind,
  ...(previous ? { artifact_id: previous.artifact_id, expected_version_id: previous.id } : {}),
});
const pin = (v) => ({ artifact_id: v.artifact_id, version_id: v.id });
let history = [],
  handoff,
  v1,
  graph1,
  note,
  v2,
  graph2,
  edit,
  byUser;
async function phase(i) {
  const name = i === 2 ? 'restore_test' : 'source_test';
  process.env.DATABASE_URL = dbURL(name);
  process.env.DATA_DIR = join(tmp, 'files-' + i);
  mkdirSync(process.env.DATA_DIR);
  const load = (file) => import(pathToFileURL(join(roots[i], 'dist-server', file + '.js')));
  const { db, migrate } = await load('db');
  let app;
  try {
    const ledger = async () =>
      (await db.query('SELECT name,applied_at::text FROM schema_migrations ORDER BY name')).rows;
    if (i > 0) assert.deepEqual(await ledger(), history);
    await migrate();
    const after = await ledger();
    for (const row of history)
      assert.deepEqual(
        after.find((x) => x.name === row.name),
        row,
      );
    history = after;
    assert.deepEqual(
      history.map((x) => x.name),
      paths[i],
    );
    await migrate();
    assert.deepEqual(await ledger(), history);
    const vector = (await db.query("SELECT extversion FROM pg_extension WHERE extname='vector'")).rows[0]
      .extversion;
    console.log(JSON.stringify({ sha: revisions[i], migrations: history.length, vector, repeat: 'unchanged' }));
    if (i === 0) {
      await db.query("INSERT INTO workspaces(id,name) VALUES ($1,'Example')", [workspace]);
      await db.query(
        "INSERT INTO users(id,workspace_id,name,role) VALUES ($1,$3,'One','member'),($2,$3,'Two','member')",
        [owner, editor, workspace],
      );
      await db.query(
        "INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES ($1,$2,$3,'Synthetic','private')",
        [project_id, workspace, owner],
      );
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'editor')", [
        project_id,
        editor,
      ]);
      await db.query(
        `INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,status,error_code)
        VALUES ($1,$2,$3,$4,'suggestions','batch','failed','sample')`,
        [oldJob, owner, workspace, project_id],
      );
      return;
    }
    const { createApp } = await load('app');
    const { hashToken } = await load('auth');
    const { projectExecutors } = await load('handoff/domains');
    app = await createApp({ logger: false, executors: projectExecutors() });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const login = async (id) => {
      const token = randomUUID();
      await db.query(
        "INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes')",
        [randomUUID(), id, hashToken(token)],
      );
      return client(origin, token, process.env.PUBLIC_ORIGIN);
    };
    const alice = await login(owner),
      bob = await login(editor);
    // Older failed jobs have no event history. The new migration must backfill the last known failure.
    const old = (await db.query('SELECT status,error_code FROM job_outcomes WHERE job_id=$1', [oldJob])).rows;
    assert.deepEqual(old, [{ status: 'failed', error_code: 'sample' }]);
    async function run(api, tool, kind, inputs, previous) {
      const j = await api.submit({
        ...target(kind, previous),
        input_version_ids: inputs.map((v) => v.id),
        tool,
        version: '1',
        environment: 'local',
      });
      const end = (await Array.fromAsync(api.watch(j.id, j.event_cursor, AbortSignal.timeout(30000)))).at(-1);
      assert.equal(end.status, 'succeeded', end.error_code);
      const out = await api.get('/artifact-versions/' + end.result.version_id);
      assert.equal(out.run_id, j.id);
      return out;
    }
    if (i === 1) {
      v1 = await alice.save(target('csv'), input[0]);
      graph1 = await run(alice, 'plot_csv', 'svg', [v1]);
      const draft = await bob.save(target('draft'), Buffer.from('# Example'));
      note = await run(bob, 'markdown_note', 'markdown', [draft, v1, graph1]);
      const body = Buffer.from(await (await bob.content(note.id)).arrayBuffer());
      assert.ok(body.includes(graph1.id) && body.includes(v1.id));
      edit = await bob.save(
        { ...target('markdown', note), input_version_ids: note.input_version_ids },
        Buffer.concat([body, Buffer.from('\nManual revision')]),
      );
      const write = (version, decisions, graph) =>
        bob
          .request(path, {
            method: 'PUT',
            data: {
              version,
              decisions,
              todos: 'Check units',
              suggestions: ['Check label'],
              selected: [pin(graph), pin(edit)],
            },
          })
          .then((x) => x.json());
      await write(0, 'First', graph1);
      v2 = await alice.save(target('csv', v1), input[1]);
      graph2 = await run(alice, 'plot_csv', 'svg', [v2], graph1);
      handoff = await write(1, 'Corrected', graph2);
      const saved = [v1, graph1, note, edit, v2, graph2];
      byUser = await Promise.all(
        saved.map(async (v) => [
          await alice.get('/artifact-versions/' + v.id),
          sha(Buffer.from(await (await bob.content(v.id)).arrayBuffer())),
        ]),
      );
      await db.query('DELETE FROM sessions WHERE user_id=ANY($1::uuid[])', [[owner, editor]]);
      return;
    }
    assert.equal(handoff.version, 2);
    assert.deepEqual(handoff.selected, [pin(graph2), pin(edit)]);
    assert.deepEqual(await bob.get(path), handoff);
    assert.deepEqual((await bob.get(path + '?version=1')).selected[0], pin(graph1));
    for (const [v, digest] of byUser) {
      assert.deepEqual(await bob.get('/artifact-versions/' + v.id), v);
      const data = Buffer.from(await (await bob.content(v.id)).arrayBuffer());
      assert.equal(digest, v.sha256);
      assert.equal(sha(data), digest);
      if (v.run_id) {
        const terminal = (await Array.fromAsync(bob.watch(v.run_id, '1', AbortSignal.timeout(5000)))).at(-1);
        assert.equal(terminal.status, 'succeeded');
        assert.equal(terminal.result.version_id, v.id);
      }
    }
    assert.equal(graph2.parent_id, graph1.id);
    assert.equal(v2.parent_id, v1.id);
    assert.equal(edit.parent_id, note.id);
    assert.deepEqual(graph2.input_version_ids, [v2.id]);
    const guarded = paths[i].includes('029-artifact-edit-boundaries.sql');
    const endpoint = '/artifacts/' + edit.artifact_id + (guarded ? '/edit-context' : '');
    const head = await bob.get(endpoint);
    assert.equal(guarded ? head.version_id : head.id, edit.id);
    await assert.rejects(bob.save(target('csv', v1), input[0]), { code: 'version_conflict' });
    await db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2', [editor, project_id]);
    for (const resource of [
      path,
      endpoint,
      '/runs/' + graph1.run_id,
      '/artifact-versions/' + note.id,
      '/artifact-versions/' + graph2.id + '/content',
    ]) {
      await assert.rejects(bob.request(resource), { status: 404 });
      const authorized = await alice.request(resource);
      assert.equal(authorized.ok, true);
      await authorized.arrayBuffer();
    }
    console.log(
      'PASS: 6 restored versions with content, 3 terminal replays, 2 handoffs, conflict and 5 revoked links.',
    );
  } finally {
    try {
      await app?.close();
    } finally {
      await db.end();
    }
  }
}
try {
  Object.assign(process.env, {
    PGUSER: 'backend_test',
    PGHOST: '127.0.0.1',
    PGPORT: String(port),
    PGPASSWORD: randomBytes(24).toString('hex'),
    LANG: 'C.UTF-8',
    NODE_ENV: 'test',
    VIBE_INTEGRATION_TESTS: '1',
    PUBLIC_ORIGIN: 'http://127.0.0.1:4317',
    WEBAUTHN_RP_ID: '127.0.0.1',
    MASTER_KEY: randomBytes(32).toString('base64'),
    DATABASE_POOL_SIZE: '3',
    VIBE_PROCESSING_SLOTS: '1',
    TZ: 'UTC',
  });
  const pw = join(tmp, 'password');
  writeFileSync(pw, process.env.PGPASSWORD + '\n');
  exec('initdb', ['-D', pg, '-U', 'backend_test', '-A', 'scram-sha-256', '--pwfile=' + pw, '--encoding=UTF8']);
  exec('pg_ctl', [
    '-D',
    pg,
    '-l',
    join(tmp, 'server.log'),
    '-o',
    '-h 127.0.0.1 -p ' + port + ' -k ' + tmp,
    '-w',
    'start',
  ]);
  for (const name of ['source_test', 'restore_test']) exec('createdb', [name]);
  await phase(0);
  await phase(1);
  const archive = join(tmp, 'snapshot.dump');
  exec('pg_dump', ['-Fc', '-f', archive, 'source_test']);
  exec('pg_restore', ['--exit-on-error', '-d', 'restore_test', archive]);
  await phase(2);
} finally {
  if (existsSync(join(pg, 'postmaster.pid'))) exec('pg_ctl', ['-D', pg, '-w', '-m', 'fast', 'stop']);
  rmSync(tmp, { recursive: true, force: true });
}
