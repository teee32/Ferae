import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { localWorkspace } from '../../server/native-editor/workspace.js';

const real = process.env.FERAE_REAL_EDITORS === '1';
test('authenticated source API with provider, reconnect, race, revocation and optional real editors',
  { skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 360000 }, async t => {
    requireDisposableDatabase();
    const root = await mkdtemp(join(tmpdir(), 'native-lab-'));
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    const schema = 'native_' + randomUUID().replaceAll('-', '');
    await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await admin.query('CREATE SCHEMA ' + schema);
    await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('options', '-csearch_path=' + schema + ',public');
    process.env.DATABASE_URL = url.href;
    let latestBoundaries: { id: string }[] = [];
    const book = JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {
      custom: { keep: 17 }, kernelspec: { display_name: 'Python 3 (ipykernel)', language: 'python', name: 'python3' },
    }, cells: [
      { cell_type: 'code', id: 'run', metadata: { custom: true }, source: ['x = 1'], execution_count: null, outputs: [] },
      { cell_type: 'markdown', id: 'note', metadata: {}, source: ['![pic](attachment:pic.txt)'], attachments: { 'pic.txt': { 'text/plain': 'abc' } } },
    ] });
    const prompts: string[] = [];
    let beforeReply: (() => Promise<void>) | undefined;
    const model = createServer(async (request, response) => {
      const buffers: Buffer[] = [];
      for await (const chunk of request) buffers.push(chunk);
      const input = JSON.parse(JSON.parse(Buffer.concat(buffers).toString()).messages.at(-1).content);
      const notebook = input.filename.endsWith('.ipynb');
      if (input.source) {
        prompts.push(input.source);
        latestBoundaries = input.boundaries;
      }
      const result = input.source ? { edits: notebook ? [{ find: 'x = 1 + 2', replace: 'x = 1 + 2 + 3' }]
        : [{ find: 'Human saved', replace: 'Human saved\nAgent continued' }] } : { source: notebook ? book : '# Agent created\n' };
      await beforeReply?.();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: 'stop' }] }));
    });
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
    const address = model.address();
    assert.ok(address && typeof address !== 'string');
    process.env.MODEL_ALLOWED_ORIGINS = 'http://127.0.0.1:' + address.port;
    const { createApp } = await import('../../server/app.js');
    const { db, migrate, closeDb } = await import('../../server/db.js');
    const { hashToken } = await import('../../server/auth.js');
    const { config } = await import('../../server/config.js');
    const { sealExecutionKey } = await import('../../server/credentials/store.js');
    await migrate();
    const owner = randomUUID(), user = randomUUID(), workspace = randomUUID(), project = randomUUID(), token = randomUUID();
    const vault = randomUUID(), provider = randomUUID(), revision = randomUUID(), grant = randomUUID();
    const app = await createApp({ logger: false, editorWorkspace: localWorkspace(root) });
    t.after(async () => {
      await app.close(); model.close(); await closeDb();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();
      await rm(root, { recursive: true, force: true });
    });
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'native')", [workspace]);
    for (const id of [owner, user]) await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,'owner')", [id, workspace, id]);
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'native')", [project, workspace, owner]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, user]);
    await db.query("INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), hashToken(token), user]);
    await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'native','personal')", [vault, workspace, user]);
    await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'native','personal')", [provider, workspace, user, vault]);
    await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,'openai',$3,'native','chat','{}')", [revision, provider, process.env.MODEL_ALLOWED_ORIGINS + '/v1']);
    await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, revision]);
    await db.query("INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key) VALUES($1,$2,$3,$4,'full',$5)", [grant, provider, revision, user, JSON.stringify(sealExecutionKey('fixture', grant))]);
    await db.query("INSERT INTO provider_defaults(scope_key,scope,user_id,workspace_id,purpose,provider_id) VALUES($1,'personal',$2,$3,'chat',$4)", ['personal:' + user + ':-:chat', user, workspace, provider]);
    const api = async (path: string, payload?: object, status = 200) => {
      const result = await app.inject({ method: payload ? 'POST' : 'GET', url: '/api/v1/native-sources' + path,
        headers: { cookie: 'ferae_session=' + token, origin: config.publicOrigin }, payload });
      assert.equal(result.statusCode, status, result.body);
      return result.headers['content-type'] === 'application/octet-stream' ? result.rawPayload : result.json();
    };
    const agent = (target: object) => api('/agent', { project_id: project, target, instruction: 'Edit source' });
    const create = (filename: string) => agent({ filename });
    const handoff = (id: string, version: number, channel = 'workspace') => api('/' + id + '/handoffs', { version, channel });
    const session = (record: { artifact_id: string; id: string }) => '/' + record.artifact_id + '/handoffs/' + record.id;
    const drivers = real ? await import('./native-editors.js') : null;
    let original = '';
    for (const filename of ['note.md', 'test.ipynb']) await t.test(filename, async () => {
      const first = await create(filename);
      const id = first.artifact_id;
      original = id;
      const edit = await handoff(id, 1);
      const next = async () => {
        const saved = await readFile(edit.location);
        const candidate = await api(session(edit) + '/save');
        assert.ok(candidate.changes.includes(filename === 'note.md' ? 'text' : 'code'));
        await api(session(edit) + '/return', { sha256: first.sha256 }, 409);
        const ret = await api(session(edit) + '/return', { sha256: candidate.sha256 });
        assert.equal(ret.version, 2);
        assert.deepEqual(await api('/' + id + '/versions/2'), saved);
        const answer = await agent({ artifact_id: id, version: 2 });
        assert.equal(answer.version, 3);
        assert.equal(prompts.at(-1), saved.toString());
        const file = await handoff(id, 3);
        if (filename === 'test.ipynb') {
          const value = JSON.parse(await readFile(file.location, 'utf8'));
          assert.equal(value.metadata.custom.keep, 17);
          assert.deepEqual(value.cells.map((c: { id: string }) => c.id), ['run', 'note']);
          assert.deepEqual(value.cells[1].attachments, JSON.parse(saved.toString()).cells[1].attachments);
          assert.equal([value.cells[1].attachments['pic.txt']['text/plain']].flat().join(''), 'abc');
          assert.equal(await readFile(file.location, 'utf8'), saved.toString().replace('x = 1 + 2', 'x = 1 + 2 + 3'));
          assert.equal(value.cells[0].source.join(''), 'x = 1 + 2 + 3');
        }
        return file.location;
      };
      if (filename === 'note.md') {
        if (drivers) await drivers.vim(edit.location, true);
        else await writeFile(edit.location, '# Agent created\nHuman saved\n');
        const path = await next();
        if (drivers) await drivers.vim(path, false);
        else assert.match(await readFile(path, 'utf8'), /Human saved\nAgent continued/);
      } else if (drivers) await drivers.jupyter(root, edit.location, next);
      else { await writeFile(edit.location, book.replace('x = 1', 'x = 1 + 2')); await next(); }
    });
    await t.test('resume offline with pinned baseline, keep both branches', async () => {
      const { artifact_id: id } = await create('offline.md');
      const manual = await handoff(id, 1, 'manual');
      const bytes = await api('/' + id + '/versions/1');
      const recovered = (await api('/' + id)).handoffs[0];
      assert.equal(recovered.id, manual.id);
      const send = (key: string, content: string) => api(key + '/return', { filename: 'offline.md', content_base64: Buffer.from(content).toString('base64') });
      const race = await handoff(id, 1, 'agent');
      assert.equal((await send(session(recovered), bytes + 'offline')).version, 2);
      assert.equal((await send(session(race), bytes + 'agent')).outcome, 'conflict');
      assert.equal((await api('/' + id + '/versions/3')).toString(), bytes + 'agent');
      assert.equal((await api('/' + id + '/versions/2')).toString(), bytes + 'offline');
    });
    await t.test('a human return during the model request retains the late model reply as a conflict', async () => {
      const filename = 'race.md';
      const { artifact_id } = await api('', { project_id: project, filename, channel: 'manual',
        content_base64: Buffer.from('Human saved').toString('base64') });
      const manual = await handoff(artifact_id, 1, 'manual');
      beforeReply = async () => {
        await api(session(manual) + '/return', { filename, content_base64: Buffer.from('Second human edit').toString('base64') });
      };
      try {
        const response = await agent({ artifact_id, version: 1 });
        assert.equal(response.outcome, 'conflict');
        assert.equal(response.head, 2);
        assert.equal((await api('/' + artifact_id + '/versions/2')).toString(), 'Second human edit');
        assert.equal((await api('/' + artifact_id + '/versions/3')).toString(), 'Human saved\nAgent continued');
      } finally { beforeReply = undefined; }
    });
    for (const action of ['revoke', 'cancel', 'expire'] as const) {
      await t.test('a native Agent write rolls back after a lock wait: ' + action, async () => {
        const { agentEdit } = await import('../../server/native-editor/agent.js');
        const { temporaryKeys, userById } = await import('../../server/credentials/store.js');
        const actor = await userById(user);
        const filename = action + '.md';
        const original = action === 'expire' ? undefined : await api('', { project_id: project, filename,
          channel: 'manual', content_base64: Buffer.from('Human saved').toString('base64') });
        const target = original ? { artifact_id: original.artifact_id, version: 1 } : { filename };
        // The original full grant remains valid. Losing this particular grant
        // must not silently select that other grant to finish the publication.
        const selected = randomUUID();
        await db.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,expires_at)
          VALUES($1,$2,$3,$4,'temporary',clock_timestamp()+interval '1 hour')`, [selected,provider,revision,user]);
        temporaryKeys.set(selected, { key: 'fixture', expires: Date.now() + 3600000 });
        const controller = new AbortController();
        const requested = Promise.withResolvers<void>(), respond = Promise.withResolvers<void>();
        beforeReply = async () => { requested.resolve(); await respond.promise; };
        const blocker = await db.connect();
        const result = agentEdit(actor, project, 'Edit source', target, controller.signal)
          .then(() => null, error => error);
        try {
          // Install the lock after checkout so it fences the write, not the
          // earlier read of the source or its edit boundaries.
          await Promise.race([requested.promise, result.then(error => { throw error ?? Error('No model call'); })]);
          await blocker.query('BEGIN');
          if (action === 'expire') {
            // The new source has no existing row to lock. Block its version
            // insert in this test's private schema after the artifact insert.
            await blocker.query('LOCK TABLE native_versions IN SHARE MODE');
          } else if (action === 'cancel') {
            const handoff = await blocker.query("SELECT 1 FROM native_handoffs WHERE artifact_id=$1 AND channel='agent' FOR UPDATE",
              [original.artifact_id]);
            assert.equal(handoff.rowCount, 1);
          } else {
            await blocker.query('SELECT 1 FROM native_artifacts WHERE id=$1 FOR UPDATE', [original.artifact_id]);
          }
          respond.resolve();
          const signal = AbortSignal.timeout(5000);
          while (!(await blocker.query(`SELECT 1 FROM pg_locks WHERE NOT granted
              AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount) {
            await delay(10, undefined, { signal });
          }
          assert.equal((await db.query('SELECT 1 FROM model_usage WHERE grant_id=$1', [selected])).rowCount, 1);
          if (action === 'cancel') controller.abort();
          else if (action === 'expire') {
            // The write transaction started before this timestamp. Testing
            // now() in that transaction instead of clock_timestamp() is unsafe.
            await db.query('UPDATE execution_grants SET expires_at=clock_timestamp() WHERE id=$1', [selected]);
          } else await db.query('UPDATE execution_grants SET revoked_at=clock_timestamp() WHERE id=$1', [selected]);
        } finally {
          beforeReply = undefined;
          respond.resolve();
          try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
          await result;
          temporaryKeys.delete(selected);
        }
        const failure = await result;
        if (action === 'cancel') assert.equal(failure, controller.signal.reason);
        else assert.equal(failure?.code, 'authorization_required');
        if (original) {
          const history = await api('/' + original.artifact_id);
          assert.equal(history.head, 1);
          assert.deepEqual(history.versions.map((v: { version_id: string }) => v.version_id), [original.version_id]);
          assert.equal(history.handoffs.length, 1);
          assert.equal(history.handoffs[0].result_version, null);
          assert.equal(history.handoffs[0].outcome, null);
        } else {
          assert.equal((await db.query('SELECT 1 FROM native_artifacts WHERE project_id=$1 AND filename=$2',
            [project, filename])).rowCount, 0);
        }
      });
    }
    const host = await app.listen({ host: '127.0.0.1', port: 0 });
    await t.test('a native save, live protection, a concurrent human save and re-login keep exact private versions', async () => {
      const { client, sha } = await import('../../scripts/work-client.mjs');
      const filename = 'continue.md';
      const first = await api('', { project_id: project, filename, channel: 'manual',
        content_base64: Buffer.from('Keep this.\n\nDraft.\n').toString('base64') });
      const id = first.artifact_id, path = '/' + id, resource = '/native-sources' + path;
      const opened = await handoff(id, 1);
      if (drivers) await drivers.vim(opened.location, true);
      else await writeFile(opened.location, 'Keep this.\n\nDraft.\nHuman saved\n');
      const bytes = await readFile(opened.location);
      const saved = await api(session(opened) + '/return', { sha256: sha(bytes) });
      assert.equal(saved.version, 2);
      assert.equal(saved.sha256, sha(bytes));
      const previous = client(host, token, config.publicOrigin);
      const context = await previous.get(resource + '/edit-context');
      assert.equal(context.version_id, saved.version_id);
      const paragraphs = context.objects.filter((o: { kind: string }) => o.kind === 'paragraph');
      assert.equal(paragraphs.length, 2);
      const protect = (index: number) => previous.post(resource + '/edit-boundaries', {
        version_id: saved.version_id, kind: 'paragraph', object_id: paragraphs[index].object_id,
      });
      const keep = (await protect(0)).boundaries[0];
      const send = (version: number) => previous.post('/native-sources/agent',
        { project_id: project, instruction: 'Continue', target: { artifact_id: id, version } });
      beforeReply = async () => { await protect(1); };
      try {
        await assert.rejects(send(2), { status: 409, code: 'edit_blocked' });
      } finally { beforeReply = undefined; }
      assert.deepEqual(latestBoundaries.map(rule => rule.id), [keep.id]);
      assert.equal((await previous.get(resource)).head, 2);
      const guarded = await previous.get(resource + '/edit-context');
      const late = guarded.boundaries.find((rule: { id: string }) => rule.id !== keep.id);
      await (await previous.request(resource + '/edit-boundaries/' + late.id, { method: 'DELETE' })).json();
      const continued = await send(2);
      assert.equal(continued.version, 3);
      assert.equal(prompts.at(-1), bytes.toString());
      const third = bytes.toString().replace('Human saved', 'Human saved\nAgent continued');
      assert.equal(continued.sha256, sha(Buffer.from(third)));
      const pending = await handoff(id, 3, 'manual');
      const manual = third + 'Second human edit.\n';
      beforeReply = async () => {
        await api(session(pending) + '/return', { filename, content_base64: Buffer.from(manual).toString('base64') });
      };
      try {
        const conflict = await send(3);
        assert.equal(conflict.outcome, 'conflict');
        assert.equal(conflict.head, 4);
        assert.equal(conflict.version, 5);
      } finally { beforeReply = undefined; }
      const history = await previous.get(resource);
      const calls = prompts.length;
      await assert.rejects(send(2), { status: 409, code: 'SOURCE_CHANGED' });
      assert.equal(prompts.length, calls);
      assert.equal((await previous.get(resource)).handoffs.length, history.handoffs.length);
      const key = randomUUID();
      await db.query("INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [randomUUID(), hashToken(key), user]);
      const next = client(host, key, config.publicOrigin);
      assert.deepEqual(await next.get(resource), history);
      assert.equal(history.head, 4);
      const [branch, head] = history.versions;
      assert.equal(branch.conflict, true);
      assert.equal(branch.base_version, 3);
      assert.equal(head.base_version, 3);
      assert.equal((await next.get(resource + '/edit-context')).version_id, head.version_id);
      const read = async (version: number) => (await next.request(resource + '/versions/' + version)).text();
      assert.equal(await read(2), bytes.toString());
      assert.equal(await read(3), third);
      assert.equal(await read(4), manual);
      assert.equal(await read(5), third.replace('Human saved', 'Human saved\nAgent continued'));
      await db.query('DELETE FROM sessions WHERE token_hash=$1', [hashToken(key)]);
      await assert.rejects(next.get(resource), { status: 401 });
    });
    await t.test('third-party editor client downloads and returns via authenticated HTTP', async () => {
      const { edit } = await import('../../scripts/native-vim.mjs');
      const note = await create('external.md');
      const result = await edit(host, token, note.artifact_id, join(root, 'adapter'),
        (path: string) => drivers ? drivers.vim(path, true) : writeFile(path, 'Human saved'), config.publicOrigin);
      assert.equal(result.version, 2);
      assert.match((await api('/' + note.artifact_id + '/versions/2')).toString(), /Human saved/);
    });
    if (app.hasRoute({ method: 'GET', url: '/api/v1/artifact-versions/:id' })) await t.test('public versions retain IDs, pins and both racing edits', async () => {
      const { checkoutProject, returnProject } = await import('../../scripts/native-artifacts.ts');
      const { client } = await import('../../scripts/work-client.mjs');
      const publicApi = client(host, token, config.publicOrigin);
      const csv = await publicApi.save({ project_id: project, kind: 'csv' }, Buffer.from('x,y\n1,2'));
      const note = await publicApi.save({ project_id: project, kind: 'markdown', input_version_ids: [csv.id] }, Buffer.from('# Original'));
      const { receipt, source } = await checkoutProject(publicApi, note.id);
      assert.equal(source.toString(), '# Original');
      const file = join(root, receipt.filename);
      await writeFile(file, source);
      if (drivers) await drivers.vim(file, true);
      else await writeFile(file, '# Original\nHuman saved\n');
      const userBytes = await readFile(file);
      assert.match(userBytes.toString(), /Human saved/);
      const edited = await returnProject(publicApi, receipt, userBytes);
      assert.equal(edited.head.artifact_id, note.artifact_id);
      assert.deepEqual(edited.head.input_version_ids, [csv.id]);
      assert.equal((await returnProject(publicApi, receipt, userBytes)).outcome, 'unchanged');
      const race = await returnProject(publicApi, { ...receipt, id: randomUUID() }, Buffer.from('# Agent'));
      assert.equal(race.outcome, 'conflict');
      assert.equal(race.head.id, edited.head.id);
      assert.deepEqual((await checkoutProject(publicApi, edited.head.id)).source, userBytes);
      assert.equal((await checkoutProject(publicApi, note.id)).source.toString(), '# Original');
      if (app.hasRoute({ method: 'GET', url: '/api/v1/threads/:id/handoff' })) {
        const login = async () => {
          const key = randomUUID(), id = randomUUID();
          await db.query("INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [id, hashToken(key), user]);
          return { id, api: client(host, key, config.publicOrigin) };
        };
        const previous = await login();
        const path = '/projects/' + project + '/handoff';
        const selected = [{ artifact_id: note.artifact_id, version_id: edited.head.id }];
        const saved = await previous.api.request(path, { method: 'PUT', data: { version: 0, selected, decisions: 'Keep edits', todos: 'Check axes', suggestions: [] } });
        assert.deepEqual((await saved.json()).selected, selected);
        await db.query('DELETE FROM sessions WHERE id=$1', [previous.id]);
        await assert.rejects(previous.api.get(path), { status: 401 });
        const fresh = await login();
        const thread = await fresh.api.post('/threads', { project_id: project, title: 'Continue' });
        const record = await fresh.api.get('/threads/' + thread.id + '/handoff');
        assert.deepEqual(record.selected, selected);
        assert.equal(record.todos, 'Check axes');
        const resumed = await checkoutProject(fresh.api, record.selected[0].version_id);
        assert.deepEqual(resumed.source, userBytes);
        assert.equal(resumed.receipt.artifact_id, note.artifact_id);
      }
    });
    await t.test('unknown fields, raw bytes, invalid and duplicate uploads', async () => {
      const custom = { ...JSON.parse(book), vendor: { unknown: ['untouched'] } };
      custom.cells[0].vendor = { flag: false };
      const bytes = Buffer.from(JSON.stringify(custom, null, 2) + '\r\n');
      const { artifact_id: id } = await api('', { project_id: project, filename: 'custom.ipynb', channel: 'manual', content_base64: bytes.toString('base64') });
      const manual = await handoff(id, 1, 'manual');
      const endpoint = session(manual) + '/return';
      const upload = { filename: 'custom.ipynb', content_base64: bytes.toString('base64') };
      await api(endpoint, { ...upload, filename: 'custom-checkpoint.ipynb' }, 400);
      await api(endpoint, { ...upload, content_base64: bytes.subarray(0, -4).toString('base64') }, 422);
      assert.equal((await api(endpoint, upload)).outcome, 'unchanged');
      assert.deepEqual(await api('/' + id + '/versions/1'), bytes);
      const saved = Buffer.from(bytes.toString().replace('x = 1', 'x = 1 + 2'));
      const local = await handoff(id, 1, 'manual');
      const accepted = await api(session(local) + '/return', { ...upload, content_base64: saved.toString('base64') });
      assert.equal(accepted.version, 2);
      assert.deepEqual(await api('/' + id + '/versions/2'), saved);
      await api(session(local) + '/return', upload, 409);
      assert.deepEqual((await api('/' + id)).versions[0].changes, ['code']);
    });
    await t.test('the model sees live protections and returning a whole agent file uses the same guard', async () => {
      const file = (text: string) => ({ filename: 'boundary.md', content_base64: Buffer.from(text).toString('base64') });
      const first = await api('', { project_id: project, channel: 'manual', ...file('Human saved\n\nDraft.') });
      const id = first.artifact_id, root = '/' + id;
      const before = await api(root + '/edit-context');
      const locked = await api(root + '/edit-boundaries', { version_id: first.version_id, kind: 'paragraph',
        object_id: before.objects[1].object_id });
      assert.equal(locked.boundaries[0].status, 'protected');
      const blocked = await api('/agent', { project_id: project, target: { artifact_id: id, version: 1 }, instruction: 'Edit' }, 409);
      assert.equal(blocked.error.code, 'edit_blocked');
      assert.equal(latestBoundaries[0].id, locked.boundaries[0].id);
      const automatic = await handoff(id, 1, 'agent');
      await api(session(automatic) + '/return', file('Changed.'), 409);
      assert.equal((await api(root)).head, 1);
      const accepted = await api(session(automatic) + '/return', file('Human saved\n\nNew draft.'));
      const manual = await handoff(id, accepted.version, 'manual');
      await api(session(manual) + '/return', file('Manual replacement.'));
      assert.equal((await api(root + '/edit-context')).boundaries[0].status, 'needs_confirmation');
      const removed = await app.inject({ method: 'DELETE', headers: { cookie: 'ferae_session=' + token, origin: config.publicOrigin },
        url: '/api/v1/native-sources' + root + '/edit-boundaries/' + locked.boundaries[0].id });
      assert.deepEqual(removed.json().boundaries, []);
    });
    const pending = await handoff(original, 3, 'manual');
    await db.query('DELETE FROM project_members WHERE user_id=$1', [user]);
    await api(session(pending) + '/return', { filename: 'test.ipynb', content_base64: Buffer.from(book).toString('base64') }, 404);
    await api('/' + original + '/versions/1', undefined, 404);
    await api('/' + original, undefined, 404);
    await api('/' + original + '/edit-context', undefined, 404);
  });
