import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sha } from '../work-client.mjs';
import { client } from './memory-upgrade-client.mjs';

const bytes = 'Cooling protects turbine blades.';
const nonce = () => ({ 'idempotency-key': randomUUID() });
const opaque = () => ({ version: 1, iv: randomBytes(12).toString('base64url'), ciphertext: randomBytes(48).toString('base64url') });
const question = 'Cooling turbine blades';

async function waitFor(read) {
  const deadline = Date.now() + 15_000;
  do {
    const row = await read();
    const status = row.parse_status ?? row.status;
    if (['succeeded', 'ready'].includes(status)) return row;
    assert.ok(['running', 'queued'].includes(status), 'Unexpected job status: ' + status + ' ' + row.error_code);
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the previous server');
}

// Five explicit chat requests in the old application, one explicit embedding
// request after opt-in. No transport is available outside those windows.
export function modelFixture() {
  let allowed = false, calls = 0;
  globalThis.fetch = async (url, options) => {
    calls++;
    if (allowed === 'embedding') {
      assert.equal(String(url), 'https://fixture.invalid/v1/embeddings');
      const { input, model } = JSON.parse(options.body);
      assert.deepEqual(input, ['Use millimeters']);
      return Response.json({ object: 'list', model, usage: { prompt_tokens: 3, total_tokens: 3 },
        data: [{ object: 'embedding', index: 0, embedding: [0.125, 0.25, 0.5] }] });
    }
    assert.ok(allowed && String(url) === 'https://fixture.invalid/v1/chat/completions');
    const { messages, model } = JSON.parse(options.body);
    const prompt = messages.at(-1).content;
    let result;
    if (messages[0].content.includes('压缩为')) {
      result = { summary: 'Cooling evidence discussed.' };
    } else {
      const [block] = JSON.parse(prompt.split('检索证据：').at(-1));
      assert.equal(block.text, bytes);
      result = { answer: bytes, source_block_ids: [block.id] };
    }
    return Response.json({ id: 'fixture', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(result) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 } });
  };
  return { permit: value => { allowed = value; }, count: () => calls };
}

async function upload(api, project_id, body, previous) {
  const data = Buffer.from(body), sha256 = sha(data);
  const target = { project_id, kind: 'csv', byte_size: data.length, sha256,
    ...previous && { artifact_id: previous.artifact_id, expected_version_id: previous.id } };
  const { id } = await api.post('/artifact-uploads', target, nonce());
  await api.send('PUT', '/artifact-uploads/' + id + '/chunks/0', data, { 'x-chunk-sha256': sha256 });
  return api.post('/artifact-uploads/' + id + '/complete');
}

export async function seed(socket, fixture) {
  const admin = client(socket), api = client(socket);
  const owner = await admin.register({ name: 'Manager', bootstrap_token: process.env.BOOTSTRAP_TOKEN });
  const invitation = await admin.post('/invitations', { role: 'member' });
  const member = await api.register({ name: 'Researcher', invitation_token: invitation.token });
  const { id: project_id } = await admin.post('/projects', { title: 'Turbines', visibility: 'private' });
  const base = '/projects/' + project_id;
  await admin.post(base + '/members', { user_id: member.user.id, role: 'editor' });
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: 'text/markdown' }), 'study.md');
  const { id: document_id, revision_id } = await api.post('/documents?project_id=' + project_id, form);
  const doc = '/documents/' + document_id;
  await waitFor(() => api.get(doc));
  const locator = { type: 'markdown', start_line: 1, revision_id };
  const first = { revision_id, locator, version: 0, progress: 0.8, operation_id: randomUUID() };
  await api.put(doc + '/position', first);
  await api.put(doc + '/position', { ...first, version: 1, progress: 0.2, operation_id: randomUUID() });
  const note = { revision_id, locator, kind: 'note', quote: bytes, note: 'Private historical note' };
  await api.post(doc + '/annotations', note, nonce());
  const removed = await api.post(doc + '/annotations', { ...note, note: 'Retired note' }, nonce());
  await api.send('DELETE', '/annotations/' + removed.id + '?version=1');

  const vault = await api.post('/vaults', { name: 'Private', scope: 'personal',
    envelopes: [{ id: randomUUID(), kind: 'recovery', user_id: member.user.id, ...opaque() }] });
  const register = purpose => api.post('/providers', { name: 'Test ' + purpose, scope: 'personal', vault_id: vault.id,
    protocol: 'openai', base_url: 'https://fixture.invalid/v1', model: 'fixture-' + purpose, purpose, secret: opaque() });
  const profile = await register('chat');
  const embedding = await register('embedding');
  const embeddingGrant = await api.post('/providers/' + embedding.id + '/grants',
    { mode: 'full', api_key: randomBytes(24).toString('hex') });
  const provider = '/providers/' + profile.id;
  const key = randomBytes(32).toString('hex');
  const full = await api.post(provider + '/grants', { mode: 'full', api_key: key });
  await api.put('/provider-defaults', { scope: 'personal', purpose: 'chat', provider_id: profile.id });
  const thread = await api.post('/threads', { project_id, title: 'Turbine history' });
  const path = '/threads/' + thread.id;
  const turn = { question, retrieval_mode: 'fulltext', document_ids: [document_id] };
  fixture.permit(true);
  const answer = await api.post('/conversations', { ...turn, project_id });
  for (const body of [turn, turn, turn, {}]) {
    const message = await api.post(path + (body.question ? '/messages' : '/compact'), body, nonce());
    await waitFor(async () => (await api.get(path)).messages.find(m => m.id === message.id));
  }
  fixture.permit(false);
  assert.equal(fixture.count(), 5);
  const { draft_version } = (await api.get(path)).thread;
  await api.put(path + '/draft', { draft_version, draft: 'Private draft' });
  const temporary = await api.post(provider + '/grants', { mode: 'temporary', api_key: randomBytes(24).toString('hex') });

  const knowledge = base + '/knowledge';
  const article = { title: 'Turbines', scope: 'engineering', content: bytes };
  const proposal = await api.post(knowledge, article);
  await admin.post(knowledge + '/' + proposal.entry_id + '/review', { action: 'approve', expected_version: 1 });
  await api.post(knowledge, { ...article, entry_id: proposal.entry_id, expected_version: 1, content: 'Pending change' });
  const plans = base + '/visual-workflows';
  const visual = { concurrency: 1, nodes: ['input', 'report'].map((kind, i) =>
    ({ id: 'n' + (i + 1), x: i * 100, y: 0, op: { kind } })), edges: [{ source: 'n1', target: 'n2' }] };
  const template = await api.post(plans, { name: 'Measurements', visual });
  await api.put(plans + '/' + template.id, { name: 'Revised', visual, version: 1 });
  const workflow = await api.post(plans + '/runs', { template_id: template.id, version: 1,
    bindings: [{ node: 'n1', kind: 'input', value: 17 }] }, nonce());
  await waitFor(() => api.get('/jobs/' + workflow.id));
  const memory = await api.post(base + '/workflow-memory', {
    title: 'Measurements', method: 'Verify inputs before reporting', source_job_id: workflow.id,
  });
  await api.put(base + '/workflow-memory/' + memory.id, { action: 'adopt', version: 1 });

  const v1 = await upload(api, project_id, 'day,reading\n1,1\n2,4\n');
  const v2 = await upload(api, project_id, 'day,reading\n1,2\n2,4\n', v1);
  const { id } = await api.post(base + '/agent-groups', { goal: 'Check readings',
    tasks: [{ kind: 'tool', key: 'stats', goal: 'Calculate averages', tool: 'csv.stats', input_version_ids: [v2.id] }] }, nonce());
  const group = await waitFor(() => api.get('/agent-groups/' + id));
  const task = group.tasks[0];
  const pin = version => ({ artifact_id: version.artifact_id, version_id: version.id });
  const decisions = { decisions: 'Verify units', todos: 'Review results', suggestions: [] };
  await api.put(base + '/handoff', { ...decisions, version: 0, selected: [pin(v1)] });
  await api.put(base + '/handoff', { ...decisions, version: 1, selected: [pin(v2)] });
  return {
    owner, member, base, project_id, doc, first, provider, revision: profile.revision_id, full: full.id,
    embedding: embedding.revision_id, embeddingGrant: embeddingGrant.id,
    keyHash: sha(key), temporary: temporary.id, answer, path, knowledge, template, workflow: workflow.id, memory,
    v1, v2, group: group.id, run: task.run_id, output: task.result.version_id,
  };
}

export async function verifyHistory(socket, s, runtime, phase) {
  const api = client(socket, s.member.session), admin = client(socket, s.owner.session);
  assert.deepEqual((await api.get('/auth/me')).user, s.member.user);
  assert.deepEqual((await admin.get('/auth/me')).user, s.owner.user);
  assert.equal((await api.get(s.base)).title, 'Turbines');
  assert.equal(sha(await api.file(s.doc + '/file')), sha(bytes));
  const annotations = s.doc + '/annotations';
  assert.deepEqual((await api.get(annotations)).items.map(item => item.note), ['Private historical note']);
  assert.equal((await api.get(annotations + '?include_deleted=true')).items.filter(item => item.deleted_at).length, 1);
  assert.deepEqual((await admin.get(annotations)).items, []);
  assert.equal((await api.put(s.doc + '/position', s.first)).progress, 0.8);
  const position = await api.get(s.doc + '/position');
  assert.equal(position.progress, 0.2);
  assert.equal(position.version, 2);
  assert.equal(position.revision_id, s.first.revision_id);

  const resolved = await runtime.resolveProvider(s.member.user.id, { grant_id: s.full });
  assert.equal(resolved.revision_id, s.revision);
  assert.equal((await api.get(s.provider)).revision_id, s.revision);
  assert.ok(sha(resolved.api_key) === s.keyHash, 'Original Full grant must still decrypt');
  const grants = (await api.get('/grants')).items;
  assert.ok(grants.find(row => row.id === s.full && !row.expires_at && row.active));
  assert.equal(grants.find(row => row.id === s.temporary).active, phase === 'previous');
  await admin.denied(s.provider);
  const history = (await api.get('/conversations?project_id=' + s.project_id)).items;
  assert.equal(history[0].id, s.answer.id);
  assert.deepEqual(history[0].citations, s.answer.citations);
  const thread = await api.get(s.path);
  assert.equal(thread.thread.draft, 'Private draft');
  assert.equal(thread.messages.length, 7);
  assert.ok(thread.messages.every(m => !m.unavailable && !m.stale && m.status === 'succeeded'));
  assert.equal(thread.messages[1].citations[0].source_block_id, s.answer.citations[0].source_block_id);
  assert.equal(thread.checkpoints[0].summary, 'Cooling evidence discussed.');
  await admin.denied(s.path);
  assert.deepEqual((await admin.get('/conversations?project_id=' + s.project_id)).items, []);

  const [shared] = (await admin.post(s.knowledge + '/search', { q: 'Cooling' })).items;
  assert.equal(shared.version, 1);
  assert.equal(shared.content, bytes);
  assert.equal((await api.get(s.base + '/visual-workflows/' + s.template.id)).version, 2);
  assert.deepEqual(await api.get(s.base + '/visual-workflows/' + s.template.id + '?version=1'), s.template);
  assert.equal((await api.get('/jobs/' + s.workflow)).status, 'succeeded');
  const [procedure] = (await api.get(s.base + '/workflow-memory')).items;
  assert.equal(procedure.state, 'adopted');
  assert.deepEqual(procedure.visual, s.memory.visual);
  assert.deepEqual((await admin.get(s.base + '/workflow-memory')).items, []);

  const group = '/agent-groups/' + s.group;
  assert.equal((await api.get(group)).tasks[0].run_id, s.run);
  await admin.denied(group);
  const artifact = '/artifact-versions/';
  assert.equal((await api.get(artifact + s.output)).run_id, s.run);
  assert.equal((await admin.get(artifact + s.output)).run_id, null);
  assert.equal(JSON.parse(await api.file(artifact + s.output + '/content')).columns[1].mean, 3);
  assert.equal((await api.get(artifact + s.v2.id)).parent_id, s.v1.id);
  for (const [index, version] of [s.v1, s.v2].entries()) {
    assert.equal(sha(await admin.file(artifact + version.id + '/content')), version.sha256);
    const handoff = await admin.get(s.base + '/handoff?version=' + (index + 1));
    assert.equal(handoff.selected[0].version_id, version.id);
  }
}
