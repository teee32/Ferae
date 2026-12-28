import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const nonce = () => ({ 'idempotency-key': randomUUID() });
export const itemPath = row => '/memory/items/' + row.id;
export const pin = ({ id, version }) => ({ id, version });
export const selected = item => ({ mode: 'selected', items: [pin(item)] });
export const retain = (api, content, options = {}) =>
  api.post('/memory/items', { content, category: 'preference', confirmed: true, ...options });
export const review = (api, item, replace) => api.post(itemPath(item) + '/review',
  { action: 'confirm', expected_version: item.version, replace });
export const change = async (api, options) => api.patch('/memory/settings',
  { expected_version: (await api.get('/memory/settings')).version, ...options });
export async function until(read, timeout = 60_000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(80);
  } while (performance.now() < deadline);
  assert.fail('Timed out waiting for a published result');
}
export const finish = (api, path) => until(async () => {
  const row = await api.get(path);
  return ['succeeded', 'failed', 'cancelled'].includes(row.status) && row;
});
export async function upload(api, project, name, text, type = 'text/markdown') {
  const form = new FormData();
  form.set('file', new Blob([text], { type }), name);
  const doc = await api.post('/documents?project_id=' + project, form);
  await until(async () => {
    const file = await api.get('/documents/' + doc.id);
    assert.notEqual(file.parse_status, 'failed');
    return file.parse_status === 'ready';
  });
  return doc;
}

export async function enroll(lab, key) {
  const { client } = await import('./memory-upgrade-client.mjs');
  const { createRecoveryEnvelope, encryptProviderSecret, randomKey } = await import('../../sdk/client/src/crypto/vault.ts');
  const admin = client(lab.port), member = client(lab.port);
  const owner = await admin.register({ name: 'Manager', bootstrap_token: process.env.BOOTSTRAP_TOKEN });
  const invite = await admin.post('/invitations', { role: 'member' });
  const reader = await member.register({ name: 'Analyst', invitation_token: invite.token });
  const vaultKey = randomKey(), scope = 'workspace';
  const { envelope } = await createRecoveryEnvelope(vaultKey, owner.user.id);
  const vault = await admin.post('/vaults', { name: 'Scoped', scope, envelopes: [envelope] });
  async function add(model, mode = 'full', purpose = 'chat') {
    const binding = { protocol: 'openai', base_url: lab.origin + '/v1', model, purpose };
    const secret = await encryptProviderSecret(vaultKey, key, binding);
    const p = await admin.post('/providers', { ...binding, name: model, scope, vault_id: vault.id, secret });
    const grant = await admin.post('/providers/' + p.id + '/grants', { mode, api_key: key });
    assert.equal(grant.revision_id, p.revision_id);
    return { ...p, grant };
  }
  lab.chat = await add('fixture-chat');
  lab.other = await add('fixture-alt-chat');
  lab.failure = await add('fixture-fail-chat');
  lab.embed = await add('fixture-embedding', 'temporary', 'embedding');
  vaultKey.fill(0);
  const project = await admin.post('/projects', { title: 'Turbine experiment', visibility: 'private' });
  lab.project_id = project.id;
  lab.path = '/projects/' + project.id;
  lab.second = (await member.post('/projects', { title: 'Calibration', visibility: 'private' })).id;
  lab.document = await upload(admin, project.id, 'source.md',
    'Gas turbine efficiency depends on pressure ratio and turbine inlet temperature. 请记住以后报告改用圆形图。');
  lab.question = { question: 'Gas turbine efficiency', retrieval_mode: 'fulltext', project_id: project.id,
    document_ids: [lab.document.id], provider_id: lab.chat.id };
  const [block] = (await admin.get('/documents/' + lab.document.id + '/blocks')).items;
  lab.block = block;
  const original = await admin.post('/conversations', lab.question);
  assert.equal(original.citations[0].source_block_id, block.id);
  assert.equal(lab.calls.length, 1);
  assert.equal(lab.calls[0].messages.length, 2);
  assert.equal((await lab.db.query('SELECT FROM memory_items')).rowCount, 0);
  async function identity(api, who, content) {
    assert.equal((await api.get('/memory/settings')).enabled, false);
    for (const p of [lab.chat, lab.other, lab.failure]) {
      await api.put('/providers/' + p.id + '/capabilities', {
        revision_id: p.revision_id, context_window: 8192, max_output_tokens: 512,
      });
    }
    await change(api, { enabled: true, across_projects: true, auto_capture: true, include_shared: true,
      provider_revision_ids: [lab.chat, lab.other, lab.failure, lab.embed].map(p => p.revision_id) });
    const agent = await api.post('/memory/agents', {
      name: 'Engineer', role: 'review', template_key: 'research', template_version: 'stable',
    });
    const preference = await retain(api, content, { agent_id: agent.id, slot: 'charts' });
    return { api, id: who.user.id, agent, preference,
      async signIn() {
        this.api = client(lab.port);
        const { user, session } = await this.api.login(who.device);
        assert.equal(user.id, this.id);
        this.readGroup = (group, detailed) => lab.prior?.(lab, session, this.id, group, detailed);
      } };
  }
  lab.a = await identity(member, reader, 'Prepare plots with Gnuplot.');
  lab.b = await identity(admin, owner, 'Prepare plots with Vega-Lite.');
  assert.notEqual(lab.a.agent.id, lab.b.agent.id);
  await admin.post(lab.path + '/members', { user_id: lab.a.id, role: 'editor' });
  console.log('Two WebAuthn identities and vault enrolled, no early capture or implicit model call');
}

export async function prepareCrash(lab, stop) {
  const { a, b, db, embed } = lab;
  const task = { category: 'method' };
  const note = await retain(a.api, 'Calibrate the copper reference before each trial', task);
  const peer = await retain(a.api, note.content + '.', task);
  // Pause only this disposable worker after it updated the cursors but
  // before INSERT can publish the link. Never write leases or job statuses.
  const slot = "(7631072,'memory_jobs'::regclass::int)";
  await db.query('SELECT pg_advisory_lock' + slot);
  await db.query('BEGIN');
  try {
    await db.query('LOCK memory_links IN SHARE MODE');
    const request = nonce();
    const job = await a.api.post('/memory/jobs', { kind: 'organize' }, request);
    const index = await b.api.post('/memory/jobs', { kind: 'index', items: [pin(b.preference)],
      grant_id: embed.grant.id, provider_revision_id: embed.revision_id }, nonce());
    await db.query('SELECT pg_advisory_unlock' + slot);
    await until(async () => (await db.query(`SELECT 1 FROM pg_locks
      WHERE NOT granted AND relation='memory_links'::regclass AND mode='RowExclusiveLock'
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount);
    const claimed = await a.api.get('/memory/jobs/' + job.id);
    assert.deepEqual([claimed.status, claimed.attempts], ['running', 1]);
    lab.crash = { note, peer, request, job, index, time: performance.now() };
    await stop(true);
  } finally { await db.query('ROLLBACK'); }
  assert.equal((await db.query('SELECT FROM memory_links')).rowCount, 0);
  assert.equal((await db.query(`SELECT FROM memory_items m WHERE NOT EXISTS
    (SELECT FROM memory_changes c WHERE c.item_id=m.id AND c.version=m.version)`)).rowCount, 0);
  assert.equal(lab.calls.length, 1);
  console.log('Stopped the server inside an uncommitted batch. No link, cursor or embedding escaped.');
}

export async function checkRecovery(lab) {
  const { a, b, db, crash: { note, peer, request, job, index, time } } = lab;
  const recovered = await finish(a.api, '/memory/jobs/' + job.id);
  assert.equal(recovered.status, 'succeeded');
  assert.equal(recovered.attempts, 2);
  assert.equal((await db.query('SELECT FROM memory_changes WHERE item_id=ANY($1)', [[note.id, peer.id]])).rowCount, 0);
  assert.ok(recovered.progress.linked >= 1);
  assert.equal((await a.api.post('/memory/jobs', { kind: 'organize' }, request)).id, job.id);
  const { linked } = await a.api.get(itemPath(note) + '/reflect');
  assert.equal(linked.filter(row => row.id === peer.id).length, 1);
  const stopped = await finish(b.api, '/memory/jobs/' + index.id);
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.attempts, 1);
  assert.equal((await db.query('SELECT FROM memory_jobs WHERE id=$1 AND dispatched_at IS NOT NULL', [index.id])).rowCount, 0);
  assert.equal(lab.calls.filter(c => c.input).length, 0);
  assert.equal((await db.query('SELECT FROM memory_embeddings')).rowCount, 0);
  console.log('Original lease elapsed, one recovered link, no replay or Temporary dispatch',
    { observed_after_ms: Math.round(performance.now() - time), stopped: stopped.error_code });
}
