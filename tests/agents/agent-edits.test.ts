import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { zipSync } from 'fflate';
import { digest } from '../../server/research/text.js';
import { answer, call, modelFixture, taskDatabase, tools } from './tool-task-fixture.js';

test('agent source edits through Fastify, durable jobs and immutable source revisions', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90000,
}, async t => {
  let stop = async () => {};
  t.after(() => stop());
  const model = await modelFixture(t);
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  process.env.INDEX_ENRICHMENT_ENABLED = 'false';
  const data = join(process.env.DATA_DIR!, randomUUID());
  process.env.DATA_DIR = data;
  t.after(() => rm(data, { recursive: true, force: true }));
  const db = await taskDatabase(t);
  const { createApp } = await import('../../server/app.js');
  const { config } = await import('../../server/config.js');
  const { hashToken } = await import('../../server/auth.js');
  const { sealExecutionKey } = await import('../../server/credentials/store.js');
  const { startResearchWorker } = await import('../../server/research/worker.js');
  const app = await createApp({ logger: false });
  await app.ready();
  t.after(() => app.close());
  stop = await startResearchWorker();

  const workspace = randomUUID(), project = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'edits')", [workspace]);
  async function session(id: string) {
    const token = randomBytes(32).toString('hex');
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), id, hashToken(token)]);
    return { cookie: 'ferae_session=' + token, origin: config.publicOrigin };
  }
  const owner = randomUUID(), editor = randomUUID();
  for (const id of [owner,editor]) {
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,'member')", [id,workspace,id]);
  }
  const author = await session(owner), second = await session(owner), collaborator = await session(editor);
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Project')", [project,workspace,owner]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project,editor]);

  const vault = randomUUID(), provider = randomUUID(), revision = randomUUID(), grant = randomUUID();
  await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Task','personal')", [vault,workspace,owner]);
  await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'Task','personal')",
    [provider,workspace,owner,vault]);
  await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
    VALUES($1,$2,'openai',$3,'fixture','chat','{}')`, [revision,provider,model.origin + '/v1']);
  await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider,revision]);
  await db.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key)
    VALUES($1,$2,$3,$4,'full',$5)`, [grant,provider,revision,owner,sealExecutionKey(randomBytes(24).toString('hex'),grant)]);

  const request = (method: 'GET'|'POST'|'PUT'|'DELETE', path: string, payload?: object, headers = author) =>
    app.inject({ method, url: '/api/v1' + path, headers, ...(payload && { payload }) });
  async function api(...args: Parameters<typeof request>) {
    const response = await request(...args);
    assert.ok(response.statusCode < 300, args[1] + ' ' + response.body);
    return response.json();
  }
  await api('PUT', '/providers/' + provider + '/capabilities', { tools: true });
  async function wait(id: string) {
    for (let i = 0; i < 240; i++) {
      const job = await api('GET', '/jobs/' + id);
      if (!['queued','running'].includes(job.status)) return job;
      await delay(50);
    }
    throw new Error('job timeout');
  }
  async function upload(name: string, bytes: Uint8Array) {
    const form = new FormData();
    form.append('project_id', project);
    form.append('file', new Blob([Uint8Array.from(bytes)]), name);
    const body = new Response(form);
    const response = await app.inject({ method: 'POST', url: '/api/v1/documents',
      headers: { ...author, 'content-type': body.headers.get('content-type')! }, payload: Buffer.from(await body.arrayBuffer()) });
    assert.equal(response.statusCode, 201, response.body);
    const doc = response.json();
    assert.equal((await wait(doc.job_id)).status, 'succeeded');
    return '/documents/' + doc.id;
  }
  async function task(doc: string, path: string, mode: 'review'|'apply', submission: ReturnType<typeof call>,
    beforeFinish?: () => Promise<void>) {
    const { revision_id, items } = await api('GET', doc + '/blocks');
    model.replies.push(tools(call('library_read', { source_block_id: items[0].id }), call('edit_context', { path })),
      tools(submission), answer(items[0].id));
    if (beforeFinish) model.hooks.push(async () => {}, async () => {}, beforeFinish);
    const job = await api('POST', '/jobs', { kind: 'research_task', provider_id: provider, project_id: project,
      document_id: doc.split('/').at(-1), revision_id, payload: { edit_mode: mode, question: 'Edit the draft only.' } });
    return wait(job.id);
  }

  await t.test('author moves final paragraph, reviews model diff, accepts only draft, then reconfirms after rewrite', async () => {
    const path = 'book.md', text = '# 第一章\n\n定稿。\n\n草稿。';
    const doc = await upload(path, Buffer.from(text));
    const inspect = () => api('GET', doc + '/edit-context?path=' + path);
    const original = await inspect();
    const target = { path, kind: 'paragraph', object_id: digest('定稿。') };
    const { id } = await api('POST', doc + '/edit-boundaries', { revision_id: original.revision_id, target });
    const remove = doc + '/edit-boundaries/' + id;
    assert.equal((await request('POST', doc + '/edit-boundaries', { revision_id: original.revision_id, target })).statusCode, 409);
    assert.equal((await request('DELETE', remove, undefined, collaborator)).statusCode, 403);
    const moved = '前言。\n\n' + text;
    const saved = await api('PUT', doc + '/source', { revision_id: original.revision_id, path, content: moved });
    assert.equal((await wait(saved.job_id)).status, 'succeeded');
    const rule = (await inspect()).boundaries[0];
    assert.equal(rule.locations[0].start, moved.indexOf('定稿。'));
    const groups = [
      { id: 'final', changes: [{ ...target, replacement: '改动定稿。' }] },
      { id: 'draft', changes: [{ ...target, object_id: digest('草稿。'), replacement: '完善草稿。' }] },
    ];
    const job = await task(doc, path, 'review', call('edit_propose', { groups: JSON.stringify(groups) }));
    assert.equal(job.status, 'succeeded', JSON.stringify(job));
    assert.ok(model.turns[1].messages.some(m => m.role === 'tool' && m.content.includes(id)));
    const proposal = doc + '/edit-proposals/' + job.result.edit.proposal_id;
    const review = await api('GET', proposal);
    assert.equal(review.revision_id, saved.revision_id);
    assert.equal(review.groups[0].conflicts[0].boundary_id, id);
    assert.equal(review.groups[1].changes[0].before, '草稿。');
    assert.equal(review.groups[1].selectable, true);
    assert.equal((await request('POST', proposal + '/accept', { groups: ['draft','final'] })).statusCode, 409);
    const scoped = await api('POST', doc + '/edit-boundaries', { revision_id: saved.revision_id,
      target: { ...target, object_id: digest('草稿。') }, job_id: job.id });
    assert.equal((await api('GET', doc + '/edit-context?job_id=' + job.id)).boundaries.length, 2);
    assert.equal((await request('POST', proposal + '/accept', { groups: ['draft'] })).statusCode, 409);
    const independent = await api('POST', doc + '/edit-proposals', { revision_id: saved.revision_id, groups });
    assert.equal(independent.groups[1].selectable, true);
    await api('DELETE', doc + '/edit-boundaries/' + scoped.id);
    const link = '/projects/' + project + doc;
    await api('DELETE', link);
    assert.equal((await request('GET', proposal)).statusCode, 404);
    assert.equal((await request('POST', proposal + '/accept', { groups: ['draft'] })).statusCode, 404);
    await api('PUT', link, {});
    const accepted = await api('POST', proposal + '/accept', { groups: ['draft'] });
    assert.equal((await api('GET', doc + '/source?path=' + path)).content, moved.replace('草稿。','完善草稿。'));
    assert.equal((await api('GET', proposal)).status, 'applied');
    const changed = await api('PUT', doc + '/source', { revision_id: accepted.revision_id, path, content: '改写。\n\n新草稿。' });
    assert.equal((await inspect()).boundaries[0].status, 'needs_confirmation');
    const unresolved = await api('POST', doc + '/edit-proposals', { revision_id: changed.revision_id, groups: [
      { id: 'draft', changes: [{ ...target, object_id: digest('新草稿。'), replacement: '更新。' }] },
    ] });
    assert.equal(unresolved.groups[0].conflicts[0].reason, 'needs_confirmation');
    assert.equal((await request('POST', doc + '/edit-proposals/' + unresolved.id + '/accept', { groups: ['draft'] })).statusCode, 409);
    const updated = { ...target, object_id: digest('改写。') };
    await api('PUT', remove, { revision_id: changed.revision_id, target: updated });
    assert.equal((await inspect()).boundaries[0].status, 'protected');
    await api('DELETE', remove);
    assert.deepEqual((await inspect()).boundaries, []);
  });

  await t.test('whole-file background replacement checks protected field and input version at publication', async () => {
    const path = 'config.json', initial = '{"voltage":5,"connector":"A"}';
    const doc = await upload('project.zip', zipSync({
      'main.tex': Buffer.from('Cooling protects turbine blades.'), [path]: Buffer.from(initial), 'raw.bin': Uint8Array.of(0,1,255),
    }));
    const source = () => api('GET', doc + '/source?path=' + path);
    const target = { path, kind: 'field', object_id: '/voltage' };
    const { revision_id } = await source();
    const protect = await api('POST', doc + '/edit-boundaries', { revision_id, target });
    const run = (content: string, hook?: () => Promise<void>) => task(doc, path, 'apply', call('edit_replace', { path, content }), hook);
    const denied = await run('{"voltage":12,"connector":"B"}');
    assert.equal(denied.error_code, 'edit_blocked', JSON.stringify(denied));
    assert.equal((await source()).revision_id, revision_id);
    const latest = '{"voltage":9,"connector":"C"}';
    const stale = await run('{"voltage":5,"connector":"B"}', async () => {
      await api('PUT', doc + '/source', { path, revision_id, content: latest }, second);
    });
    assert.equal(stale.error_code, 'revision_conflict', JSON.stringify(stale));
    assert.equal((await source()).content, latest);
    const current = (await source()).revision_id;
    const groups = [{ id: 'together', changes: [
      { ...target, replacement: '12' },
      { path: 'main.tex', kind: 'file', object_id: 'file', replacement: 'Changed.' },
    ] }];
    const proposal = await api('POST', doc + '/edit-proposals', { revision_id: current, groups });
    assert.equal(proposal.groups[0].selectable, false);
    const accept = doc + '/edit-proposals/' + proposal.id + '/accept';
    assert.equal((await request('POST', accept, { groups: ['together'] })).statusCode, 409);
    assert.equal((await api('GET', doc + '/source?path=main.tex')).content, 'Cooling protects turbine blades.');
    assert.equal((await source()).content, latest);
    const parsed = (await api('GET', '/jobs')).items.find((j: { revision_id: string }) => j.revision_id === current);
    assert.equal((await wait(parsed.id)).status, 'succeeded');
    const allowed = await run('{"connector":"Z","voltage":9}');
    assert.equal(allowed.status, 'succeeded', JSON.stringify(allowed));
    assert.equal((await source()).content, '{"connector":"Z","voltage":9}');
    assert.equal((await api('GET', doc + '/edit-proposals/' + proposal.id)).status, 'stale');
    await api('DELETE', doc + '/edit-boundaries/' + protect.id);
    assert.equal((await request('POST', accept, { groups: ['together'] })).json().error.code, 'revision_conflict');
    const fresh = await api('POST', doc + '/edit-proposals', { revision_id: allowed.result.edit.revision_id, groups });
    const applied = await api('POST', doc + '/edit-proposals/' + fresh.id + '/accept', { groups: ['together'] });
    const main = await api('GET', doc + '/source?path=main.tex');
    assert.equal(main.content, 'Changed.');
    assert.equal(main.revision_id, applied.revision_id);
    assert.equal((await source()).revision_id, applied.revision_id);
    assert.equal((await source()).content, '{"connector":"Z","voltage":12}');
    const { unzipSync } = await import('fflate');
    const raw = unzipSync((await request('GET', doc + '/file')).rawPayload);
    assert.deepEqual([...raw['raw.bin']], [0,1,255]);
  });

  await t.test('a trusted extension exposes a new source suffix and guards replacements by stable setting ID', async () => {
    const { registerEditObjects } = await import('../../server/edits/objects.js');
    const path = 'device.settings', content = 'encoding=UTF-8\nmodel=abc';
    registerEditObjects({
      kind: 'example.setting', textSource: true, supports: name => name.endsWith('.settings'),
      *locate(_, text) {
        for (const match of text.matchAll(/^([a-z]+)=(.*)$/gmu)) {
          yield { object_id: match[1], start: match.index + match[1].length + 1, end: match.index + match[0].length };
        }
      },
    });
    const doc = await upload('domain.zip', zipSync({
      'main.tex': Buffer.from('Test.'), [path]: Buffer.from(content), 'raw.bin': Uint8Array.of(0,1,255),
    }));
    const { revision_id, objects, paths } = await api('GET', doc + '/edit-context?path=' + path);
    assert.ok(paths.includes(path) && !paths.includes('raw.bin'));
    assert.equal(objects[1].object_id, 'encoding');
    const target = { path, kind: 'example.setting', object_id: 'encoding' };
    const { id } = await api('POST', doc + '/edit-boundaries', { revision_id, target });
    const proposal = (replacement: string) => api('POST', doc + '/edit-proposals', {
      revision_id, groups: [{ id: 'settings', changes: [{ path, kind: 'file', object_id: 'file', replacement }] }],
    });
    const denied = await proposal('model=def\nencoding=ASCII');
    assert.equal(denied.groups[0].conflicts[0].boundary_id, id);
    const allowed = await proposal('model=def\nencoding=UTF-8');
    await api('POST', doc + '/edit-proposals/' + allowed.id + '/accept', { groups: ['settings'] });
    assert.equal((await api('GET', doc + '/source?path=' + path)).content, 'model=def\nencoding=UTF-8');
  });

  await t.test('cancellation after staging a replacement publishes neither a revision nor a proposal', async () => {
    const path = 'cancel.md', doc = await upload(path, Buffer.from('Draft.'));
    const { revision_id } = await api('GET', doc + '/edit-context');
    const job = await task(doc, path, 'apply', call('edit_replace', { path, content: 'Should never be published.' }), async () => {
      const active = (await api('GET', '/jobs')).items.find((item: { revision_id: string; kind: string }) =>
        item.kind === 'research_task' && item.revision_id === revision_id);
      await api('POST', '/jobs/' + active.id + '/cancel');
    });
    assert.equal(job.status, 'cancelled');
    assert.equal((await api('GET', doc + '/edit-context')).revision_id, revision_id);
    assert.deepEqual((await api('GET', doc + '/edit-proposals')).items, []);
  });

  await t.test('long sources expose paged objects and the same task boundaries before staging', async () => {
    const path = 'long.txt', final = 'Locked opening.';
    const text = [final, ...Array.from({ length: 1200 }, (_, i) => 'Paragraph ' + i + ' ' + '字'.repeat(20))].join('\n\n');
    const doc = await upload('long.zip', zipSync({ 'main.tex': Buffer.from('Cooling.'), [path]: Buffer.from(text) }));
    const { revision_id, items } = await api('GET', doc + '/blocks');
    const target = { path, kind: 'paragraph', object_id: digest(final) };
    const { id } = await api('POST', doc + '/edit-boundaries', { revision_id, target });
    const index = model.turns.length;
    model.replies.push(tools(call('library_read', { source_block_id: items[0].id }), call('edit_context', { path })),
      tools(call('edit_page', { path, offset: '8192' })), answer(items[0].id));
    const job = await api('POST', '/jobs', { kind: 'research_task', provider_id: provider, project_id: project,
      document_id: doc.split('/').at(-1), revision_id, payload: { edit_mode: 'review', question: 'Inspect the manuscript.' } });
    assert.equal((await wait(job.id)).status, 'succeeded');
    for (const [turn, offset] of [[index + 1,0],[index + 2,8192]]) {
      const context = JSON.parse(JSON.parse(model.turns[turn].messages.at(-1)!.content).data.text);
      assert.equal(context.boundaries[0].id, id);
      assert.equal(context.start, offset);
      assert.equal(context.content, text.slice(offset, Number(context.next_offset)));
    }
  });

  await t.test('fresh rules win after review and two concurrent sessions cannot both advance the head', async () => {
    const path = 'book.md', doc = await upload(path, Buffer.from('Draft.'));
    const { revision_id } = await api('GET', doc + '/edit-context');
    const target = { path, kind: 'file', object_id: 'file' };
    const group = { id: 'all', changes: [{ ...target, replacement: 'Proposed.' }] };
    const proposal = await api('POST', doc + '/edit-proposals', { revision_id, groups: [group] });
    assert.equal(proposal.groups[0].selectable, true);
    const accept = doc + '/edit-proposals/' + proposal.id + '/accept';
    const rule = await api('POST', doc + '/edit-boundaries', { revision_id, target }, second);
    assert.equal((await request('POST', accept, { groups: ['all'] })).statusCode, 409);
    await api('DELETE', doc + '/edit-boundaries/' + rule.id);
    const results = await Promise.all([
      request('POST', accept, { groups: ['all'] }),
      request('PUT', doc + '/source', { revision_id, path, content: 'Manual.' }, second),
      request('PUT', doc + '/source', { revision_id, path, content: 'Unauthorized.' }, collaborator),
    ]);
    assert.deepEqual(results.map(response => response.statusCode).sort(), [200,403,409]);
    assert.equal((await api('GET', doc)).revisions.length, 2);
  });
});
