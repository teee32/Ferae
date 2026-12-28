import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('threads: persistent multi-turn, idempotency, source integrity, compaction and capability metadata', { skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000 }, async t => {
  requireDisposableDatabase();
  const originalUrl = process.env.DATABASE_URL;
  if (!originalUrl) throw new Error('Thread tests require an explicit disposable DATABASE_URL');
  const admin = new pg.Client({ connectionString: originalUrl }); await admin.connect();
  const schema = `thread_test_${randomUUID().replaceAll('-', '')}`;
  await admin.query('BEGIN');
  try {
    await admin.query('SELECT pg_advisory_xact_lock(7631001)');
    await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query('COMMIT');
  } catch (error) { await admin.query('ROLLBACK'); await admin.end(); throw error; }
  const isolated = new URL(originalUrl); isolated.searchParams.set('options', `-csearch_path=${schema},public`); process.env.DATABASE_URL = isolated.href;
  const [{ db, migrate, closeDb }, { createApp }, { registerThreadRoutes }, threads, { hashToken }, { sealExecutionKey }, { config }, capabilities] = await Promise.all([
    import('../../server/db.js'), import('../../server/app.js'), import('../../server/research/threads-routes.js'), import('../../server/research/threads.js'), import('../../server/auth.js'), import('../../server/credentials/store.js'), import('../../server/config.js'), import('../../server/credentials/model-capabilities.js'),
  ]);
  const calls: { messages: { role: string; content: string }[]; max_tokens?: number }[] = [];
  let metadataCalls = 0; let hold: Promise<void> | undefined; let release: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/models') { metadataCalls++; response.end(JSON.stringify({ data: [{ id: 'thread-fixture', context_window: 32768, max_output_tokens: 2048, modalities: { input: ['text','image'] } }] })); return; }
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as typeof calls[number]; calls.push(body);
    if (hold) await hold;
    const prompt = body.messages.at(-1)!.content;
    const result = body.messages[0]!.content.includes('压缩为')
      ? { summary: '已讨论燃气轮机的热效率，继续核对原文。' }
      : prompt.includes('secondary-cue') ? { answer: 'Derived from both sources', source_block_ids: [block] }
      : { answer: `燃气轮机依据原文。轮次 ${calls.length}`, source_block_ids: (JSON.parse(prompt.slice(prompt.lastIndexOf('证据：') + 3)) as { id: string }[]).map(entry => entry.id) };
    response.end(JSON.stringify({ id: 'test-thread', object: 'chat.completion', created: 1, model: 'thread-fixture', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(result) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No fixture address');
  const origin = `http://127.0.0.1:${address.port}`;
  const previousOrigins = process.env.MODEL_ALLOWED_ORIGINS; process.env.MODEL_ALLOWED_ORIGINS = origin;
  await migrate();
  const app = await createApp({ logger: false });
  if (!app.hasRoute({ method: 'GET', url: '/api/v1/threads' })) await registerThreadRoutes(app);
  await app.ready();
  const workspace = randomUUID(); const project = randomUUID(); const otherProject = randomUUID();
  const alice = { id: randomUUID(), workspace_id: workspace, name: 'Thread Alice', role: 'member' as const };
  const bob = { id: randomUUID(), workspace_id: workspace, name: 'Thread Bob', role: 'member' as const };
  const doc = randomUUID(); const revision = randomUUID(); const block = randomUUID();
  const profile = randomUUID(); const providerRevision = randomUUID(); const vault = randomUUID(); const grant = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const api = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown, key?: string) => app.inject({ method, url: `/api/v1${path}`, headers: { cookie: `ferae_session=${token}`, origin: config.publicOrigin, ...(key ? { 'idempotency-key': key } : {}) }, ...(payload === undefined ? {} : { payload: payload as object }) });
  async function complete(threadId: string, messageId: string) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const item = (await db.query<import('../../server/research/threads.js').ThreadMessage>('SELECT * FROM research_messages WHERE id=$1 AND thread_id=$2', [messageId, threadId])).rows[0]!;
      if (item.status !== 'running') return item;
      await delay(10);
    }
    throw new Error('Fixture generation did not finish');
  }
  async function newThread() {
    const thread = await threads.createThread(alice, { project_id: project, title: 'Research' });
    await threads.updateThread(alice, thread.id, { version: thread.version, provider_id: profile });
    return thread;
  }
  async function send(threadId: string, question = '燃气轮机') {
    const message = await threads.queueThreadMessage(alice, threadId, { question }, randomUUID());
    const result = await complete(threadId, message.id); assert.equal(result.status, 'succeeded', result.error ?? ''); return result;
  }
  try {
    await db.query('INSERT INTO workspaces(id,name) VALUES($1,$2)', [workspace, 'Thread fixture']);
    for (const user of [alice,bob]) await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [user.id, workspace, user.name, user.role]);
    for (const id of [project,otherProject]) await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'Thread project','private')", [id, workspace, alice.id]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [project,bob.id]);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Turbine','markdown')", [doc,workspace,bob.id]);
    await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status) VALUES($1,$2,'test','test.md','text/markdown','/test-only-nonexistent',20,'ready')", [revision,doc]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [doc,revision]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project,doc]);
    await db.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version)
      VALUES($1,$2,$3,0,'燃气轮机热效率 depends on pressure ratio.','燃气轮机热效率 depends on pressure ratio.',to_tsvector('simple','燃气轮机 turbine'),'Turbine',$4,'test','fixture')`, [block,doc,revision,JSON.stringify({ type:'markdown',revision_id:revision,path:'test.md',start_line:1,end_line:1 })]);
    await db.query("INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count,warnings) VALUES($1,'fixture','test',1,'[]')", [revision]);
    await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Thread fixture','personal')", [vault,workspace,alice.id]);
    await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'Thread fixture','personal')", [profile,workspace,alice.id,vault]);
    await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,'openai',$3,'thread-fixture','chat','{}')", [providerRevision,profile,`${origin}/v1`]);
    await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [profile,providerRevision]);
    await db.query("INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key) VALUES($1,$2,$3,$4,'full',$5)", [grant,profile,providerRevision,alice.id,JSON.stringify(sealExecutionKey('fixture-key',grant))]);
    await db.query("INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(),hashToken(token),alice.id]);

    const thread = await newThread();
    await t.test('private threads, optimistic drafts and source scopes are enforced', async () => {
      await assert.rejects(threads.getThread(bob,thread.id));
      const saved = await threads.saveThreadDraft(alice,thread.id,{draft:'未发送草稿',draft_version:1}); assert.equal(saved.draft_version,2);
      await assert.rejects(threads.saveThreadDraft(alice,thread.id,{draft:'stale',draft_version:1}), /草稿/u);
      const result = await api('POST',`/threads/${thread.id}/messages`,{question:'x',document_ids:[randomUUID()]},randomUUID()); assert.equal(result.statusCode,403);
      assert.equal((await api('POST',`/threads/${thread.id}/messages`,{question:'x'})).statusCode,400);
    });
    await t.test('idempotent requests persist, preserve drafts and include real conversation history', async () => {
      const key = randomUUID(); const first = await api('POST',`/threads/${thread.id}/messages`,{question:'燃气轮机'},key); assert.equal(first.statusCode,202,first.body);
      const initial = await complete(thread.id,first.json().id); assert.equal(initial.status,'succeeded',initial.error ?? '');
      const count = calls.length;
      const again = await api('POST',`/threads/${thread.id}/messages`,{question:'燃气轮机'},key); assert.equal(again.json().id,initial.id); assert.equal(calls.length,count);
      assert.equal((await api('POST',`/threads/${thread.id}/messages`,{question:'changed'},key)).statusCode,409);
      await send(thread.id,'为什么？');
      assert.ok(calls.at(-1)!.messages.some(item => item.role==='assistant' && item.content===initial.content));
      assert.equal((await threads.getThread(alice,thread.id)).draft,'未发送草稿');
      assert.ok(!JSON.stringify((await api('GET',`/threads/${thread.id}`)).json()).includes('fixture-key'));
    });
    await t.test('manual compression keeps original messages and recent turns', async () => {
      await send(thread.id);
      const before = Number((await db.query('SELECT count(*) FROM research_messages WHERE thread_id=$1 AND kind=$2',[thread.id,'message'])).rows[0].count);
      const compact = await threads.queueThreadMessage(alice,thread.id,{},randomUUID(),'compaction');
      const result = await complete(thread.id,compact.id); assert.equal(result.status,'succeeded',result.error ?? '');
      const detail = await threads.threadDetail(alice,thread.id); assert.equal(detail.checkpoints.length,1); assert.equal(detail.checkpoints[0]!.through_sequence,2);
      assert.equal(Number((await db.query('SELECT count(*) FROM research_messages WHERE thread_id=$1 AND kind=$2',[thread.id,'message'])).rows[0].count),before);
      await send(thread.id); assert.ok(calls.at(-1)!.messages.some(item=>item.content.includes('压缩摘要')));
    });
    await t.test('model metadata is explicit, revision scoped, and overrides can be cleared', async () => {
      assert.equal((await capabilities.getModelCapabilities(alice,profile)).context_window,null); assert.equal(metadataCalls,0);
      const discovered = await capabilities.refreshModelCapabilities(alice,profile); assert.equal(discovered.context_window,32768); assert.equal(discovered.vision,true); assert.equal(discovered.source,'provider');
      const manual = await capabilities.setModelCapabilities(alice,profile,{context_window:5000,vision:false}); assert.equal(manual.vision,false); assert.equal(manual.source,'manual');
      assert.equal((await capabilities.setModelCapabilities(alice,profile,{})).source,'provider');
      assert.deepEqual(capabilities.parseModelCapabilities({id:'vision-128k'}),{});
      // Magpie's current /v1/models contract uses modalities.input/output:
      // https://github.com/yetone/magpie/blob/main/internal/gateway/plugin_modalities_test.go
      assert.deepEqual(capabilities.parseModelCapabilities({ id:'relay/model', context_window:131072, max_output_tokens:16384, modalities:{input:['text','image','audio'],output:['text']}, reasoning:true }), {context_window:131072,max_output_tokens:16384,vision:true});
      assert.deepEqual(capabilities.parseModelCapabilities({modalities:{input:['text'],output:['image']}}),{vision:false});
      await assert.rejects(capabilities.setModelCapabilities(alice,profile,{context_window:1000}));
    });
    await t.test('automatic compression triggers once and preserves the latest two turns', async () => {
      await capabilities.setModelCapabilities(alice,profile,{context_window:5000,max_output_tokens:512});
      const auto = await newThread(); const current = await threads.getThread(alice,auto.id); await threads.updateThread(alice,auto.id,{version:current.version,compact_threshold:1});
      for (let n=0;n<4;n++) await send(auto.id);
      const detail = await threads.threadDetail(alice,auto.id); assert.equal(detail.checkpoints.length,1); assert.equal(detail.checkpoints[0]!.through_sequence,2); assert.equal(detail.messages.filter(item=>item.role==='user').length,4);
    });
    await t.test('a selected book supports a first general question with an explicitly bounded excerpt', async () => {
      const selected=await newThread();
      const message=await threads.queueThreadMessage(alice,selected.id,{question:'请介绍这本书',document_ids:[doc]},randomUUID());
      assert.equal((await complete(selected.id,message.id)).status,'succeeded');
      assert.ok(calls.at(-1)!.messages.at(-1)!.content.includes('开头片段'));
    });
    await t.test('cancel and changed source prevent late answer publication', async () => {
      const separate = await newThread();
      hold = new Promise<void>(resolve=>{release=resolve;});
      const start = calls.length; const message = await threads.queueThreadMessage(alice,separate.id,{question:'燃气轮机'},randomUUID());
      for(let n=0;n<100 && calls.length===start;n++) await delay(10);
      await threads.cancelThreadMessage(alice,separate.id,message.id); release!(); hold=undefined;
      assert.equal((await complete(separate.id,message.id)).status,'cancelled');
      hold = new Promise<void>(resolve=>{release=resolve;});
      const count=calls.length; const changed = await threads.queueThreadMessage(alice,separate.id,{question:'燃气轮机'},randomUUID());
      for(let n=0;n<100 && calls.length===count;n++) await delay(10);
      await db.query("UPDATE source_blocks SET text='changed' WHERE id=$1",[block]); release!(); hold=undefined;
      const failed=await complete(separate.id,changed.id); assert.equal(failed.status,'failed'); assert.equal(failed.error_code,'source_index_changed');
      await db.query("UPDATE source_blocks SET text='燃气轮机热效率 depends on pressure ratio.' WHERE id=$1",[block]);
    });
    await t.test('expired execution is marked interrupted without automatically issuing a paid request', async () => {
      const separate = await newThread(); const count=calls.length;
      const stale=randomUUID(); await db.query("INSERT INTO research_messages(id,thread_id,sequence,role,kind,status,lease_owner,lease_until) VALUES($1,$2,1,'assistant','message','running',$3,now()-interval '1 second')",[stale,separate.id,randomUUID()]);
      await db.query('UPDATE research_threads SET next_sequence=2 WHERE id=$1',[separate.id]);
      const detail=await threads.threadDetail(alice,separate.id); assert.equal(detail.messages[0]!.status,'interrupted'); assert.equal(calls.length,count);
    });
    await t.test('revoking source access redacts old answers and compression summaries', async () => {
      const prior=(await threads.threadDetail(alice,thread.id)).messages.find(item=>item.role==='assistant' && item.kind==='message')!;
      await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2',[project,doc]);
      const detail=await threads.threadDetail(alice,thread.id);
      assert.ok(detail.messages.filter(item=>item.role==='assistant' && item.kind==='message').every(item=>item.unavailable && item.content===''));
      assert.equal(detail.checkpoints.length,0);
      const cancelled=await threads.cancelThreadMessage(alice,thread.id,prior.id); assert.equal(cancelled.content,''); assert.deepEqual(cancelled.citations,[]);
      await assert.rejects(threads.queueThreadMessage(alice,thread.id,{question:'燃气轮机'},prior.request_key!));
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)',[project,doc]);
    });
    await t.test('a second project cannot restore removed thread evidence, checkpoints or replay receipts', async () => {
      const path = '/threads/' + thread.id;
      const prior = (await threads.threadDetail(alice, thread.id)).messages.find(item => item.role === 'assistant')!;
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [otherProject, doc]);
      await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, doc]);
      try {
        assert.equal((await api('GET', '/documents/' + doc)).statusCode, 200);
        const detail = (await api('GET', path)).json();
        assert.deepEqual(detail.checkpoints, []);
        assert.ok(detail.messages.length > 0);
        for (const item of detail.messages) {
          assert.equal(item.unavailable, true);
          assert.equal(item.content, '');
          assert.deepEqual(item.citations, []);
        }
        const receipt = (await api('POST', path + '/messages/' + prior.id + '/cancel')).json();
        assert.equal(receipt.unavailable, true);
        assert.equal(receipt.content, '');
        const replay = await api('POST', path + '/messages', { question: '燃气轮机' }, prior.request_key!);
        assert.equal(replay.statusCode, 403);
        assert.equal(replay.json().error.code, 'source_unavailable');
      } finally {
        await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, doc]);
        await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [otherProject, doc]);
      }
      assert.equal((await threads.threadDetail(alice, thread.id)).checkpoints.length, 1);
    });
    await t.test('single-turn history checks the original project, its readable descendants and all cited documents', async () => {
      const root = randomUUID();
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Parent')", [root, workspace, bob.id]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [root, alice.id]);
      await db.query('UPDATE projects SET parent_id=$2 WHERE id=$1', [otherProject, root]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [otherProject, doc]);
      const ask = async (project_id?: string) => {
        const response = await api('POST', '/conversations', { project_id, provider_id: profile,
          question: '燃气轮机', retrieval_mode: 'fulltext', document_ids: [doc] });
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().citations[0].source_block_id, block);
        return response.json().id as string;
      };
      const history = async (projectId?: string) => {
        const response = await api('GET', '/conversations' + (projectId ? '?project_id=' + projectId : ''));
        assert.equal(response.statusCode, 200, response.body);
        return response.json().items.map((item: { id: string }) => item.id) as string[];
      };
      const privateAnswer = await ask();
      const scoped = await ask(root);
      assert.deepEqual(await history(root), [scoped]);
      assert.deepEqual(new Set(await history()), new Set([privateAnswer, scoped]));
      await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [otherProject, doc]);
      assert.deepEqual(await history(root), []);
      assert.deepEqual(await history(), [privateAnswer]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [otherProject, doc]);
      assert.deepEqual(await history(root), [scoped]);
      // More than one page of recently revoked answers must not hide an older readable one.
      await db.query(`INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,provider_revision_id)
        SELECT gen_random_uuid(),user_id,project_id,question,answer,citations,provider_revision_id
        FROM research_conversations CROSS JOIN generate_series(1,50) WHERE id=$1`, [scoped]);
      await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [root, alice.id]);
      assert.equal((await api('GET', '/conversations?project_id=' + root)).statusCode, 404);
      assert.deepEqual(await history(), [privateAnswer]);
    });
    await t.test('project deletion preserves single-turn scope and rechecks references and authority after a lock wait', async () => {
      const create = async () => (await api('POST', '/projects', { title: 'Single-turn project' })).json().id as string;
      const remove = (id: string) => api('DELETE', '/projects/' + id);
      const existing = await remove(project);
      assert.equal(existing.statusCode, 409);
      assert.equal(existing.json().error.code, 'PROJECT_HAS_CONVERSATIONS');
      assert.deepEqual((await remove(await create())).json(), { deleted: true });
      const race = async (id: string, write: (client: pg.PoolClient) => Promise<unknown>) => {
        const client = await db.connect();
        try {
          await client.query('BEGIN');
          await write(client);
          const pending = Promise.resolve(remove(id));
          const signal = AbortSignal.timeout(5000);
          while (!(await client.query(`SELECT 1 FROM pg_locks WHERE NOT granted
              AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount) {
            await delay(10, undefined, { signal });
          }
          await client.query('COMMIT');
          return pending;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      };
      const incoming = await create();
      const saved = randomUUID();
      const refused = await race(incoming, client => client.query(`INSERT INTO research_conversations
        (id,user_id,project_id,question,answer,citations,provider_revision_id)
        VALUES($1,$2,$3,'First question','First answer','[]',$4)`, [saved, alice.id, incoming, providerRevision]));
      assert.equal(refused.statusCode, 409);
      assert.equal(refused.json().error.code, 'PROJECT_HAS_CONVERSATIONS');
      assert.equal((await db.query('SELECT project_id FROM research_conversations WHERE id=$1', [saved])).rows[0].project_id, incoming);
      // A deliberate retry after that concurrent answer settled preserves
      // the public DELETE contract. Direct and agent answers both retain the
      // project boundary, even if the document is readable somewhere else.
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [incoming, doc]);
      const legacy = randomUUID(), shared = randomUUID();
      const refs = JSON.stringify([{ document_id: doc }]);
      await db.query(`INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,
          provider_revision_id,context_document_ids,context_project_id) VALUES
          ($1,$3,$4,'Scoped','Legacy',$5,$6,NULL,NULL),($2,$3,$4,'Scoped','Current',$5,$6,ARRAY[$7::uuid],$4),
          (gen_random_uuid(),$3,NULL,'Orphan','Bad ID','[{"document_id":"broken"}]',$6,NULL,NULL),
          (gen_random_uuid(),$3,NULL,'Orphan','Bad revision',$8,$6,NULL,NULL),
          (gen_random_uuid(),$3,NULL,'Orphan','Bad shape','{}',$6,NULL,NULL)`,
      [legacy, shared, alice.id, incoming, refs, providerRevision, doc,
        JSON.stringify([{ document_id: doc, revision_id: 'broken' }])]);
      const visible = async () => {
        const answer = await api('GET', '/conversations');
        assert.equal(answer.statusCode, 200, answer.body);
        assert.ok(!answer.body.includes('Orphan'));
        return answer.json().items.map((item: { id: string }) => item.id);
      };
      const before = await visible();
      assert.ok(before.includes(legacy) && before.includes(shared));
      assert.deepEqual((await remove(incoming)).json(), { deleted: true });
      const retained = await db.query(`SELECT project_id,context_project_id FROM research_conversations
        WHERE id=ANY($1::uuid[])`, [[legacy, shared, saved]]);
      assert.equal(retained.rowCount, 3);
      for (const row of retained.rows) assert.deepEqual(row, { project_id: null, context_project_id: incoming });
      assert.deepEqual(await visible(), before.filter((id: string) => id !== shared && id !== legacy));
      const transferred = await create();
      const lost = await race(transferred, client => client.query('UPDATE projects SET owner_id=$2 WHERE id=$1', [transferred, bob.id]));
      assert.equal(lost.statusCode, 404);
      assert.equal((await db.query('SELECT owner_id FROM projects WHERE id=$1', [transferred])).rows[0].owner_id, bob.id);
    });
    await t.test('uncited model inputs remain access dependencies without becoming public citations', async t => {
      const child = randomUUID(), second = randomUUID(), rev = randomUUID(), source = randomUUID();
      const secret = 'secondary-cue';
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,parent_id) VALUES($1,$2,$3,'Child',$4)",
        [child,workspace,bob.id,project]);
      const allow = () => db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')",
        [child,alice.id]);
      const revoke = () => db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [child,alice.id]);
      await allow();
      await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Second','markdown')",
        [second,workspace,bob.id]);
      await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
        VALUES($1,$2,'second','second.md','text/markdown','/test-only-nonexistent',20,'ready')`, [rev,second]);
      await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [second,rev]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [child,second]);
      await db.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version)
        VALUES($1,$2,$3,0,$4,$4,to_tsvector('simple','燃气轮机 turbine'),'Second',$5,'second','fixture')`,
      [source,second,rev,'燃气轮机 ' + secret, JSON.stringify({ type:'markdown',revision_id:rev,path:'second.md',start_line:1,end_line:1 })]);
      await db.query("INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count,warnings) VALUES($1,'fixture','second',1,'[]')", [rev]);
      const question = '燃气轮机';
      const request = { project_id: project, question, provider_id: profile, retrieval_mode: 'fulltext' as const };
      const ask = () => api('POST', '/conversations', request);
      const history = async () => (await api('GET', '/conversations?project_id=' + project)).json().items;
      try {
        await t.test('only the first source is cited, both are required to view the answer', async () => {
          const single = await ask();
          assert.equal(single.statusCode, 200, single.body);
          assert.ok(calls.at(-1)!.messages.at(-1)!.content.includes(secret));
          assert.deepEqual(single.json().citations.map((c: { source_block_id: string }) => c.source_block_id), [block]);
          assert.equal(single.json().answer, 'Derived from both sources');
          assert.ok(!single.body.includes(second));
          assert.ok(JSON.stringify(await history()).includes(single.json().id));
          assert.ok(!JSON.stringify(await history()).includes(second));
          const privateContext = (await db.query(`SELECT context_project_id,context_document_ids,input_dependencies
            FROM research_conversations WHERE id=$1`, [single.json().id])).rows[0];
          assert.equal(privateContext.context_project_id, project);
          assert.deepEqual(new Set(privateContext.context_document_ids), new Set([doc, second]));
          assert.ok(privateContext.input_dependencies.some((p: { revision_id: string }) => p.revision_id === rev));
          // A platform-only writer has whole-context IDs but no block pins.
          const platform = randomUUID();
          await db.query(`INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,
            provider_revision_id,context_document_ids,context_project_id)
            SELECT $1,user_id,project_id,question,answer,citations,provider_revision_id,
              context_document_ids,context_project_id FROM research_conversations WHERE id=$2`,
          [platform, single.json().id]);
          assert.ok(JSON.stringify(await history()).includes(platform));
          const questions = '/projects/' + project + '/science/questions';
          const titles = async () => (await api('GET', questions)).json().items.map((row: { id: string }) => row.id);
          for (const id of [platform, single.json().id]) {
            assert.ok((await titles()).includes(id));
            assert.equal((await api('GET', questions + '/' + id)).json().answer, single.json().answer);
          }
          await revoke();
          try {
            assert.ok(!JSON.stringify(await history()).includes(single.json().id));
            assert.ok(!JSON.stringify(await history()).includes(platform));
            for (const id of [platform, single.json().id]) {
              assert.ok(!(await titles()).includes(id));
              assert.equal((await api('GET', questions + '/' + id)).statusCode, 404);
            }
          } finally { await allow(); }
        });
        await t.test('a thread cannot replay or reuse an answer after losing its uncited input', async () => {
          const other = await newThread();
          const key = randomUUID();
          const path = '/threads/' + other.id + '/messages';
          const post = () => api('POST', path, { question }, key);
          const message = await post();
          const done = await complete(other.id, message.json().id);
          assert.equal(done.status, 'succeeded', done.error ?? '');
          assert.equal(done.content, 'Derived from both sources');
          assert.equal(done.citations.length, 1);
          assert.equal(done.citations[0]!.source_block_id, block);
          await revoke();
          try {
            const detail = await threads.threadDetail(alice, other.id);
            assert.equal(detail.messages.length, 2);
            assert.ok(detail.messages.every(item => item.unavailable && !item.content && !item.citations.length));
            assert.equal((await post()).statusCode, 403);
            await send(other.id);
            const prompt = JSON.stringify(calls.at(-1));
            assert.ok(!prompt.includes(secret));
            assert.ok(!prompt.includes('Derived from both sources'));
          } finally { await allow(); }
        });
        await t.test('a revocation after retrieval prevents sending an uncited block to a model', async () => {
          const { converse } = await import('../../server/research/conversations.js');
          const count = calls.length;
          try {
            await assert.rejects(converse(alice, request, undefined, async stage => {
              if (stage === 'generating') await revoke();
            }), { code: 'scope_changed' });
            assert.equal(calls.length, count);
          } finally { await allow(); }
        });
        await t.test('a changed uncited block or execution grant invalidates a late reply', async () => {
          const { converse } = await import('../../server/research/conversations.js');
          const before = await history();
          try {
            await assert.rejects(converse(alice, request, undefined, async stage => {
              if (stage === 'validating') await db.query("UPDATE source_blocks SET heading='changed' WHERE id=$1", [source]);
            }), { code: 'source_index_changed' });
            await assert.rejects(converse(alice, request, undefined, async stage => {
              if (stage === 'validating') await db.query('UPDATE execution_grants SET revoked_at=now() WHERE id=$1', [grant]);
            }), { code: 'authorization_required' });
          } finally {
            await db.query("UPDATE source_blocks SET heading='Second' WHERE id=$1", [source]);
            await db.query('UPDATE execution_grants SET revoked_at=NULL WHERE id=$1', [grant]);
          }
          assert.deepEqual(await history(), before);
        });
        await t.test('a revocation during inference prevents publication even for implicit scopes', async () => {
          const { converse } = await import('../../server/research/conversations.js');
          const before = await history();
          try {
            await assert.rejects(converse(alice, request, undefined, async stage => {
              if (stage === 'validating') await revoke();
            }), { code: 'scope_changed' });
          } finally { await allow(); }
          assert.deepEqual(await history(), before);
        });
      } finally { await revoke(); }
    });
    await t.test('long uncompressed histories remain paginatable when their context estimate is unavailable', async () => {
      const long=await newThread();
      await db.query(`INSERT INTO research_messages(id,thread_id,sequence,role,kind,status,content)
        SELECT gen_random_uuid(),$1,n,CASE WHEN n%2=0 THEN 'assistant' ELSE 'user' END,'message','succeeded','test-only historical message' FROM generate_series(1,402) n`,[long.id]);
      await db.query('UPDATE research_threads SET next_sequence=403 WHERE id=$1',[long.id]);
      const detail=await threads.threadDetail(alice,long.id,undefined,20); assert.equal(detail.messages.length,20); assert.equal(detail.has_more,true); assert.equal(detail.context.percent,null); assert.equal(detail.context.estimate_complete,false);
      const older=await threads.threadDetail(alice,long.id,detail.messages[0]!.sequence,20); assert.equal(older.messages.at(-1)!.sequence,detail.messages[0]!.sequence-1);
    });
    await t.test('shutdown ends an open queued-job SSE and interrupts background turns before database closure', async () => {
      const { enqueueParse } = await import('../../server/research/enqueue.js');
      const queued = await enqueueParse(doc,revision,alice.id);
      const origin = await app.listen({host:'127.0.0.1',port:0});
      const response = await fetch(`${origin}/api/v1/jobs/${queued}/events`,{headers:{cookie:`ferae_session=${token}`}});
      assert.equal(response.status,200);
      const reader=response.body!.getReader();
      const first=await reader.read(); assert.ok(new TextDecoder().decode(first.value).includes('event: job'));
      const separate=await newThread(); const count=calls.length;
      hold=new Promise<void>(resolve=>{release=resolve;});
      const message=await threads.queueThreadMessage(alice,separate.id,{question:'燃气轮机'},randomUUID());
      for(let n=0;n<100 && calls.length===count;n++) await delay(10);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([app.close(),new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Shutdown waited for the open SSE')),2000);})]);
        assert.equal((await complete(separate.id,message.id)).status,'interrupted');
        const end=await reader.read(); assert.equal(end.done,true);
      } finally {
        if(timer) clearTimeout(timer);
        await reader.cancel().catch(()=>{}); release!(); hold=undefined;
      }
    });
  } finally {
    release?.(); hold=undefined;
    await app.close(); await closeDb();
    server.closeAllConnections(); await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    process.env.DATABASE_URL=originalUrl;
    if(previousOrigins===undefined) delete process.env.MODEL_ALLOWED_ORIGINS; else process.env.MODEL_ALLOWED_ORIGINS=previousOrigins;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});
