import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

// The API stores and transports client ciphertext without interpreting its contents.
function opaqueCiphertext() {
  return { version: 1, iv: randomBytes(12).toString('base64url'), ciphertext: randomBytes(48).toString('base64url') };
}

function recoveryEnvelope(userId: string) {
  return { id: randomUUID(), kind: 'recovery', user_id: userId, ...opaqueCiphertext() };
}

// Public P-256 JWKs with their expected v1 fingerprints, covering publication and rotation.
const memberIdentity = {
  public_jwk: { crv: 'P-256', kty: 'EC', x: 'vcV2RPTqQhkrvrxIodnAbedPrU0HQJd9KvZQMcVPMjc', y: 'SFI8T1cHvq1ZlwbS-NcwzXSXHEULzj-PCZDap8Q6Qtk' },
  fingerprint: '3755e728a42d3b9fdf5490e4f2ba56f0d16c9fe00dddfa9c047ec0144d168a6d',
};
const rotatedIdentity = {
  public_jwk: { crv: 'P-256', kty: 'EC', x: 'lc0tXKRW1oi72CRcPNU0Ed_0ud_N4E1WbH73IE5Cido', y: 'oxjvzJzYTT6cW4Gdtv8FkuScjSft1zyqBXMXKPKM2kE' },
  fingerprint: 'a00d427e883cd4a9a969e11613d889b1941e3dde9b1ec6506978bb0e35060067',
};

test('credentials API: encrypted isolation, shared execution, grant lifecycle and immutable revisions', { skip: process.env.FERAE_INTEGRATION_TESTS !== '1' }, async (t) => {
  requireDisposableDatabase();
  const [{ createApp }, { db, migrate, closeDb }, { config }, { hashToken }, runtime, { temporaryKeys, openExecutionKey }] = await Promise.all([
    import('../../server/app.js'), import('../../server/db.js'), import('../../server/config.js'),
    import('../../server/auth.js'), import('../../server/credentials/runtime.js'), import('../../server/credentials/store.js'),
  ]);
  await migrate();
  const app = await createApp({ logger: false });
  await app.ready();
  let redirectedCalls = 0;
  let redirectRequests = false;
  const redirectTarget = createServer((_request, response) => { redirectedCalls += 1; response.end('unexpected redirect'); });
  await new Promise<void>((resolve) => redirectTarget.listen(0, '127.0.0.1', resolve));
  const targetAddress = redirectTarget.address();
  assert.ok(targetAddress && typeof targetAddress !== 'string');
  const requests: Array<{ path: string; authorization?: string }> = [];
  const model = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { model?: string };
    requests.push({ path: request.url ?? '', ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}) });
    response.setHeader('content-type', 'application/json');
    if (redirectRequests) {
      response.statusCode = 307;
      response.setHeader('location', `http://127.0.0.1:${targetAddress.port}/receive`);
      response.end('{}'); return;
    }
    if (request.url === '/v1/chat/completions') {
      response.end(JSON.stringify({ id: 'test', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } }));
    } else if (request.url === '/v1/messages') {
      response.end(JSON.stringify({ id: 'test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 1 } }));
    } else if (request.url === '/v1/models') response.end(JSON.stringify({ data: [{ id: 'fixture-chat', type: 'model', display_name: 'Fixture', created_at: '2025-01-01T00:00:00Z' }], has_more: false, first_id: 'fixture-chat', last_id: 'fixture-chat' }));
    else { response.statusCode = 404; response.end(JSON.stringify({ error: { message: 'Unknown test endpoint' } })); }
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const address = model.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const oldAllowed = process.env.MODEL_ALLOWED_ORIGINS;
  process.env.MODEL_ALLOWED_ORIGINS = base;
  const workspace = randomUUID();
  const owner = { id: randomUUID(), name: 'Vault owner', role: 'owner' };
  const member = { id: randomUUID(), name: 'Vault member', role: 'member' };
  const tokens = new Map([[owner.id, randomBytes(32).toString('base64url')], [member.id, randomBytes(32).toString('base64url')]]);
  let personalVault = ''; let groupVault = ''; let memberVault = ''; let profileId = ''; let originalRevision = ''; let fullGrant = '';
  const fixtureKey = 'unit-test-model-key-not-a-real-credential';
  async function request(userId: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
    return app.inject({ method, url: `/api/v1${url}`, headers: { cookie: `ferae_session=${tokens.get(userId)}`, origin: config.publicOrigin }, ...(payload === undefined ? {} : { payload: payload as object }) });
  }
  async function makeVault(userId: string, scope: 'personal' | 'workspace') {
    const envelope = recoveryEnvelope(userId);
    const result = await request(userId, 'POST', '/vaults', { name: `${scope} vault`, scope, envelopes: [envelope] });
    assert.equal(result.statusCode, 201, result.body);
    return result.json().id as string;
  }
  const binding = { protocol: 'openai', base_url: `${base}/v1`, model: 'fixture-chat', purpose: 'chat' };
  try {
    await db.query('INSERT INTO workspaces(id,name) VALUES($1,$2)', [workspace, 'Credential integration fixture']);
    for (const user of [owner, member]) {
      await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [user.id, workspace, user.name, user.role]);
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), user.id, hashToken(tokens.get(user.id)!)]);
    }
    await t.test('personal and workspace vaults expose only authorized ciphertext', async () => {
      personalVault = await makeVault(owner.id, 'personal');
      groupVault = await makeVault(owner.id, 'workspace');
      memberVault = await makeVault(member.id, 'personal');
      assert.equal((await request(member.id, 'GET', `/vaults/${personalVault}`)).statusCode, 404);
      assert.equal((await request(member.id, 'GET', `/vaults/${groupVault}`)).statusCode, 404);
      assert.equal((await request(owner.id, 'GET', `/vaults/${memberVault}`)).statusCode, 404, 'workspace owner cannot decrypt personal member vaults');
      assert.equal((await request(member.id, 'POST', '/vaults', { name: 'unauthorized shared', scope: 'workspace', envelopes: [recoveryEnvelope(member.id)] })).statusCode, 403);
    });
    await t.test('server execution requires explicit authorization and shared use does not expose the encrypted key', async () => {
      const encrypted = opaqueCiphertext();
      const created = await request(owner.id, 'POST', '/providers', { ...binding, name: 'Shared fixture', scope: 'workspace', vault_id: groupVault, secret: encrypted });
      assert.equal(created.statusCode, 201, created.body); profileId = created.json().id; originalRevision = created.json().revision_id;
      assert.deepEqual((await request(owner.id, 'GET', `/providers/${profileId}`)).json().secret, encrypted);
      const view = await request(member.id, 'GET', `/providers/${profileId}`);
      assert.equal(view.statusCode, 200); assert.equal(view.json().secret, undefined); assert.equal(view.json().can_decrypt, false);
      assert.equal((await request(owner.id, 'POST', `/providers/${profileId}/test`, {})).statusCode, 409);
      assert.equal((await request(member.id, 'POST', `/providers/${profileId}/grants`, { mode: 'full', api_key: fixtureKey })).statusCode, 404);
      const granted = await request(owner.id, 'POST', `/providers/${profileId}/grants`, { mode: 'full', api_key: fixtureKey });
      assert.equal(granted.statusCode, 201, granted.body); fullGrant = granted.json().id;
      assert.equal(granted.json().expires_at, null); assert.equal(granted.body.includes(fixtureKey), false);
      const stored = (await db.query('SELECT encrypted_key,expires_at FROM execution_grants WHERE id=$1', [fullGrant])).rows[0];
      assert.equal(stored.expires_at, null); assert.ok(stored.encrypted_key); assert.equal(JSON.stringify(stored).includes(fixtureKey), false);
      assert.equal(openExecutionKey(stored.encrypted_key, fullGrant), fixtureKey);
      assert.throws(() => openExecutionKey(stored.encrypted_key, randomUUID()), /持续授权/u, 'ciphertext is authenticated to its grant id');
      assert.equal((await request(member.id, 'POST', `/providers/${profileId}/test`, {})).statusCode, 200);
      assert.equal(requests.at(-1)?.authorization, `Bearer ${fixtureKey}`);
      assert.equal((await request(member.id, 'DELETE', `/grants/${fullGrant}`)).statusCode, 404);
      assert.equal((await request(owner.id, 'DELETE', `/grants/${fullGrant}`)).statusCode, 200);
      assert.equal((await request(member.id, 'POST', `/providers/${profileId}/test`, {})).statusCode, 409);
    });
    await t.test('an older Full grant remains discoverable and revocable after 500 later records', async () => {
      const created = await request(owner.id, 'POST', '/providers', {
        ...binding, name: 'Personal history', scope: 'personal', vault_id: personalVault, secret: opaqueCiphertext(),
      });
      assert.equal(created.statusCode, 201);
      const personal = created.json();
      const full = await request(owner.id, 'POST', `/providers/${personal.id}/grants`, { mode: 'full', api_key: fixtureKey });
      assert.equal(full.statusCode, 201);
      const grant = full.json();
      const oldJob = randomUUID();
      // The page boundary falls inside one millisecond. The newer rows have
      // exactly equal timestamps, so the UUID tiebreaker is essential too.
      await db.query("UPDATE execution_grants SET created_at=date_trunc('millisecond',now()) + interval '1 microsecond' WHERE id=$1", [grant.id]);
      const seeded = (await db.query<{ id: string }>(`INSERT INTO execution_grants
          (provider_id,revision_id,created_by,mode,created_at,expires_at,revoked_at,job_id)
        SELECT $1,$2,$3,'temporary',g.created_at + interval '1 microsecond',now(),now(),$4
        FROM execution_grants g, generate_series(1,500) WHERE g.id=$5 RETURNING id`,
      [profileId, originalRevision, owner.id, oldJob, grant.id])).rows.map(row => row.id).sort().reverse();
      type Row = { id: string; active: boolean; can_revoke: boolean; job_id: string|null; job_scoped: boolean };
      type Page = { items: Row[]; next_cursor: string|null };
      const list = async (as: string, query = ''): Promise<Page> => {
        const response = await request(as, 'GET', '/grants' + query);
        assert.equal(response.statusCode, 200);
        assert(!response.body.includes(fixtureKey) && !/encrypted_key|ciphertext|api_key/u.test(response.body));
        return response.json();
      };
      const first = await list(owner.id);
      assert.equal(first.items.length, 500);
      assert(first.next_cursor, 'a full first page must not hide an older Full grant');
      assert.deepEqual(first.items.map(row => row.id), seeded);
      assert(first.items.every(row => row.can_revoke && !row.active && row.job_id === oldJob && row.job_scoped));
      const one = await list(owner.id, '?limit=1');
      assert.equal(one.items.length, 1);
      assert.equal((await list(owner.id, '?limit=1&cursor=' + encodeURIComponent(one.next_cursor!))).items[0]?.id, seeded[1]);
      // A new record between reads must not cause the final row of page one to repeat.
      await db.query(`INSERT INTO execution_grants(provider_id,revision_id,created_by,mode,revoked_at)
        VALUES ($1,$2,$3,'temporary',now())`, [profileId, originalRevision, owner.id]);
      const next = '?cursor=' + encodeURIComponent(first.next_cursor);
      const second = await list(owner.id, next);
      assert.equal(second.next_cursor, null);
      assert.deepEqual(second.items.map(row => row.id), [grant.id, fullGrant]);
      const target = second.items[0]!;
      assert(target.can_revoke && target.active && !target.job_scoped);
      assert.deepEqual((await list(owner.id, '?provider_id=' + personal.id)).items, [target]);
      assert.deepEqual((await list(member.id, '?provider_id=' + personal.id)).items, []);
      assert.deepEqual((await list(member.id, next)).items.map(row => row.id), [fullGrant]);
      const shared = await list(member.id, '?revision_id=' + originalRevision);
      assert(shared.items.some(row => row.job_scoped));
      assert(shared.items.every(row => !row.can_revoke && row.job_id === null));
      assert.equal((await request(member.id, 'DELETE', '/grants/' + grant.id)).statusCode, 404);
      assert.equal((await runtime.resolveProvider(owner.id, { provider_id: personal.id })).grant_id, grant.id);
      assert.equal((await request(owner.id, 'DELETE', '/grants/' + target.id)).statusCode, 200);
      assert.equal((await list(owner.id, next)).items[0]?.active, false);
      await assert.rejects(runtime.resolveProvider(owner.id, { provider_id: personal.id }), /授权/u);
      for (const query of ['limit=0', 'limit=501', 'cursor=garbage', 'provider_id=a', 'revision_id=bad'])
        assert.equal((await request(owner.id, 'GET', '/grants?' + query)).statusCode, 400, query);
    });
    await t.test('temporary authorization cannot survive loss of process memory and job grants stay scoped', async () => {
      const granted = await request(owner.id, 'POST', `/providers/${profileId}/grants`, { mode: 'temporary', api_key: fixtureKey, expires_at: new Date(Date.now() + 600_000).toISOString() });
      assert.equal(granted.statusCode, 201, granted.body);
      const grantId = granted.json().id as string;
      assert.equal((await db.query('SELECT encrypted_key FROM execution_grants WHERE id=$1', [grantId])).rows[0].encrypted_key, null);
      assert.equal((await request(owner.id, 'POST', `/providers/${profileId}/test`, {})).statusCode, 200);
      temporaryKeys.delete(grantId);
      assert.equal((await request(owner.id, 'POST', `/providers/${profileId}/test`, {})).statusCode, 409);
      const jobId = randomUUID();
      await db.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,provider_id,provider_revision_id) VALUES($1,$2,$3,'summary',$4,$5)", [jobId, owner.id, workspace, profileId, originalRevision]);
      const jobGrant = await request(owner.id, 'POST', `/providers/${profileId}/grants`, { mode: 'temporary', api_key: fixtureKey, job_id: jobId, expires_at: new Date(Date.now() + 600_000).toISOString() });
      assert.equal(jobGrant.statusCode, 201, jobGrant.body);
      const resolved = await runtime.resolveProvider(owner.id, { provider_id: profileId, job_id: jobId });
      assert.equal(resolved.api_key, fixtureKey);
      await assert.rejects(runtime.resolveProvider(member.id, { provider_id: profileId, job_id: jobId }), /授权/u);
      assert.equal((await request(owner.id, 'POST', `/providers/${profileId}/test`, {})).statusCode, 409, 'job-only grant must not authorize unscoped test calls');
      await request(owner.id, 'DELETE', `/grants/${jobGrant.json().id}`);
      await assert.rejects(runtime.callModel(resolved, { messages: [{ role: 'user', content: 'must not execute revoked grant' }] }), /授权/u);
    });
    await t.test('configuration revisions and default scopes remain independent', async () => {
      const granted = await request(owner.id, 'POST', `/providers/${profileId}/grants`, { mode: 'full', api_key: fixtureKey });
      assert.equal(granted.statusCode, 201); fullGrant = granted.json().id;
      assert.equal((await request(owner.id, 'PUT', '/provider-defaults', { scope: 'workspace', purpose: 'chat', provider_id: profileId })).statusCode, 200);
      const changed = { ...binding, model: 'fixture-next' };
      const patch = { ...changed, name: 'Shared updated', scope: 'workspace', vault_id: groupVault, secret: opaqueCiphertext(), revision_id: originalRevision };
      const updated = await request(owner.id, 'PATCH', `/providers/${profileId}`, patch);
      assert.equal(updated.statusCode, 200, updated.body);
      assert.notEqual(updated.json().revision_id, originalRevision);
      assert.equal((await request(owner.id, 'PATCH', `/providers/${profileId}`, patch)).statusCode, 409);
      assert.equal((await runtime.resolveProvider(owner.id, { provider_id: profileId, revision_id: originalRevision })).model, 'fixture-chat');
      await assert.rejects(runtime.resolveProvider(owner.id, { provider_id: profileId }), /授权/u);
      const historical = await request(owner.id, 'GET', `/providers/${profileId}?revision_id=${originalRevision}`);
      assert.equal(historical.statusCode, 200); assert.equal(historical.json().model, 'fixture-chat');
      const oldJobId = randomUUID();
      await db.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,provider_id,provider_revision_id) VALUES($1,$2,$3,'summary',$4,$5)", [oldJobId, owner.id, workspace, profileId, originalRevision]);
      const wrongVersionGrant = await request(owner.id, 'POST', `/providers/${profileId}/grants`, { mode: 'temporary', api_key: fixtureKey, job_id: oldJobId, revision_id: updated.json().revision_id });
      assert.equal(wrongVersionGrant.statusCode, 409);
      const oldJobGrant = await request(owner.id, 'POST', `/providers/${profileId}/grants`, { mode: 'temporary', api_key: fixtureKey, job_id: oldJobId, revision_id: originalRevision });
      assert.equal(oldJobGrant.statusCode, 201, oldJobGrant.body); assert.equal(oldJobGrant.json().revision_id, originalRevision);
      assert.equal((await runtime.resolveProvider(owner.id, { provider_id: profileId, revision_id: originalRevision, job_id: oldJobId })).revision_id, originalRevision);
      const personalBinding = { ...binding, model: 'member-personal-chat' };
      const personalProfile = await request(member.id, 'POST', '/providers', { ...personalBinding, name: 'Member personal fixture', scope: 'personal', vault_id: memberVault, secret: opaqueCiphertext() });
      assert.equal(personalProfile.statusCode, 201, personalProfile.body);
      assert.equal((await request(member.id, 'PUT', '/provider-defaults', { scope: 'personal', purpose: 'chat', provider_id: personalProfile.json().id })).statusCode, 200);
      assert.equal((await request(member.id, 'PUT', '/provider-defaults', { scope: 'workspace', purpose: 'chat', provider_id: profileId })).statusCode, 403);
      const defaults = (await request(member.id, 'GET', '/provider-defaults')).json().items;
      assert.equal(defaults.filter((item: { scope: string }) => item.scope === 'workspace').length, 1);
      assert.equal(defaults.filter((item: { scope: string }) => item.scope === 'personal').length, 1);
      assert.equal((await runtime.selectProviderRevision(member.id)).profile_id, personalProfile.json().id);
      assert.equal((await runtime.selectProviderRevision(owner.id)).profile_id, profileId, 'another member default cannot replace workspace default');
      assert.equal((await request(owner.id, 'GET', `/providers/${personalProfile.json().id}`)).statusCode, 404);
    });
    await t.test('provider lists omit secrets and defaults follow current project membership', async () => {
      for (const actor of [owner, member]) {
        const response = await request(actor.id, 'GET', '/providers');
        assert.equal(response.statusCode, 200);
        assert(!/ciphertext|"secret"|encrypted_key/u.test(response.body));
        const rows = response.json().items;
        assert.equal(rows.filter((r: { scope: string }) => r.scope === 'personal').length, 1);
        for (const row of rows) {
          const detail = (await request(actor.id, 'GET', '/providers/' + row.id)).json();
          delete detail.secret;
          assert.deepEqual(row, detail);
        }
      }
      const project = (await request(owner.id, 'POST', '/projects', { title: 'Private defaults', visibility: 'private' })).json().id;
      assert(project);
      const visible = async () => (await request(member.id, 'GET', '/provider-defaults')).json()
        .items.some((row: { project_id: string|null }) => row.project_id === project);
      try {
        const saved = await request(owner.id, 'PUT', '/provider-defaults',
          { purpose: 'chat', provider_id: profileId, scope: 'project', project_id: project });
        assert.equal(saved.statusCode, 200);
        assert.equal(await visible(), false);
        await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'viewer')", [project, member.id]);
        assert.equal(await visible(), true);
        await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, member.id]);
        assert.equal(await visible(), false);
      } finally { await db.query('DELETE FROM projects WHERE id=$1', [project]); }
    });
    await t.test('member sharing binds the authenticated encryption identity and grants decryption explicitly', async () => {
      const identity = { ...memberIdentity, encrypted_private: opaqueCiphertext() };
      const registered = await request(member.id, 'PUT', '/encryption-identity', { ...identity, vault_id: memberVault });
      assert.equal(registered.statusCode, 200, registered.body);
      assert.equal(registered.json().fingerprint, identity.fingerprint);
      const envelope = {
        id: randomUUID(), kind: 'member', user_id: member.id, ...opaqueCiphertext(),
        parameters: { recipient_fingerprint: identity.fingerprint, sender_user_id: owner.id },
      };
      assert.equal((await request(owner.id, 'POST', `/vaults/${groupVault}/members`, { user_id: member.id, role: 'decrypt', envelope })).statusCode, 200);
      const detail = await request(member.id, 'GET', `/vaults/${groupVault}`);
      assert.equal(detail.statusCode, 200); assert.equal(detail.json().envelopes.length, 1); assert.equal(detail.json().envelopes[0].user_id, member.id);
      const memberEnvelopes = [...detail.json().envelopes, recoveryEnvelope(member.id)];
      assert.equal((await request(member.id, 'PUT', `/vaults/${groupVault}/envelopes`, { envelopes: memberEnvelopes, version: detail.json().version + 1 })).statusCode, 409);
      assert.equal((await request(member.id, 'PUT', `/vaults/${groupVault}/envelopes`, { envelopes: memberEnvelopes, version: detail.json().version })).statusCode, 200);
      assert.equal((await request(member.id, 'PUT', `/vaults/${groupVault}/envelopes`, { envelopes: memberEnvelopes, version: detail.json().version })).statusCode, 409);
      const previous = (await request(member.id, 'GET', `/vaults/${groupVault}`)).json();
      const replacementShare = { ...envelope, id: randomUUID(), ...opaqueCiphertext() };
      assert.equal((await request(owner.id, 'POST', `/vaults/${groupVault}/members`,
        { user_id: member.id, role: 'manager', envelope: replacementShare })).statusCode, 200);
      const stale = await request(member.id, 'PUT', `/vaults/${groupVault}/envelopes`,
        { envelopes: memberEnvelopes, version: previous.version });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().error.code, 'version_conflict');
      const refreshed = (await request(member.id, 'GET', `/vaults/${groupVault}`)).json();
      assert.equal(refreshed.version, previous.version + 1);
      assert.ok(refreshed.envelopes.some((entry: { id: string }) => entry.id === replacementShare.id));
      assert.equal((await request(owner.id, 'DELETE', `/vaults/${groupVault}/members/${owner.id.toUpperCase()}`)).statusCode, 400);
      assert.equal((await request(member.id, 'GET', `/vaults/${groupVault}`)).json().envelopes.length, 2, 'updating membership does not erase member-added recovery envelopes');
      assert.equal((await request(owner.id, 'GET', `/vaults/${groupVault}`)).json().envelopes.length, 1, 'another user cannot replace owner envelopes');
      assert.ok((await request(member.id, 'GET', `/providers/${profileId}`)).json().secret);
      // A removal that commits while the member's own envelope update is in flight must win.
      const removal = await db.connect();
      try {
        const version = (await request(member.id, 'GET', `/vaults/${groupVault}`)).json().version as number;
        await removal.query('BEGIN');
        await removal.query('SELECT 1 FROM vaults WHERE id=$1 FOR UPDATE', [groupVault]);
        await removal.query('DELETE FROM vault_members WHERE vault_id=$1 AND user_id=$2', [groupVault, member.id]);
        await removal.query('DELETE FROM vault_envelopes WHERE vault_id=$1 AND user_id=$2', [groupVault, member.id]);
        const late = request(member.id, 'PUT', `/vaults/${groupVault}/envelopes`, { envelopes: memberEnvelopes, version });
        let blocked = false;
        for (let attempt = 0; attempt < 250 && !blocked; attempt++) {
          blocked = Boolean((await db.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT version,owner_id FROM vaults%' AND pid<>pg_backend_pid()")).rowCount);
          if (!blocked) await delay(20);
        }
        assert.ok(blocked, 'the envelope update must wait for the vault lock');
        await removal.query('COMMIT');
        assert.equal((await late).statusCode, 404);
        assert.equal((await db.query('SELECT count(*) FROM vault_envelopes WHERE vault_id=$1 AND user_id=$2', [groupVault, member.id])).rows[0].count, '0', 'a removed member must not regain an unlock envelope');
      } catch (error) { await removal.query('ROLLBACK').catch(() => undefined); throw error; } finally { removal.release(); }
      assert.equal((await request(owner.id, 'POST', `/vaults/${groupVault}/members`, { user_id: member.id, role: 'manager', envelope })).statusCode, 200);
      // A manager may lose their role while their request is waiting.
      const demotion = await db.connect();
      try {
        await demotion.query('BEGIN');
        await demotion.query('SELECT 1 FROM vaults WHERE id=$1 FOR UPDATE', [groupVault]);
        await demotion.query("UPDATE vault_members SET role='decrypt' WHERE vault_id=$1 AND user_id=$2", [groupVault, member.id]);
        const pending = request(member.id, 'DELETE', `/vaults/${groupVault}/members/${member.id}`);
        let waiting = false;
        for (let attempt = 0; attempt < 250 && !waiting; attempt++) {
          waiting = Boolean((await demotion.query(`SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount);
          if (!waiting) await delay(20);
        }
        assert.ok(waiting, 'manager removal must wait for the vault lock');
        await demotion.query('COMMIT');
        assert.equal((await pending).statusCode, 404);
        assert.equal((await request(member.id, 'GET', `/vaults/${groupVault}`)).json().role, 'decrypt');
      } finally { await demotion.query('ROLLBACK'); demotion.release(); }
      const promote = async () => {
        const update = await request(owner.id, 'POST', `/vaults/${groupVault}/members`, { user_id: member.id, role: 'manager', envelope });
        assert.equal(update.statusCode, 200);
      };
      await promote();
      const issued = [];
      for (const mode of ['temporary', 'full']) {
        const grant = await request(member.id, 'POST', `/providers/${profileId}/grants`, { mode, api_key: fixtureKey });
        assert.equal(grant.statusCode, 201);
        issued.push(grant.json().id);
      }
      assert.ok(temporaryKeys.has(issued[0]));
      const demoted = await request(owner.id, 'POST', `/vaults/${groupVault}/members`, { user_id: member.id, role: 'decrypt', envelope });
      assert.equal(demoted.statusCode, 200);
      assert.ok(!temporaryKeys.has(issued[0]));
      assert.equal((await db.query(`SELECT 1 FROM execution_grants WHERE id=ANY($1::uuid[]) AND revoked_at IS NOT NULL
        AND encrypted_key IS NULL`, [issued])).rowCount, 2, 'losing management ends only that member’s execution copies');
      assert.equal((await db.query('SELECT 1 FROM execution_grants WHERE id=$1 AND revoked_at IS NULL', [fullGrant])).rowCount, 1);
      const latest = (await request(owner.id, 'GET', `/providers/${profileId}`)).json();
      const update = { ...binding, vault_id: groupVault, scope: 'workspace', name: 'Do not publish', secret: opaqueCiphertext() };
      for (const [method, path, payload] of [
        ['POST', '/providers', update],
        ['PATCH', `/providers/${profileId}`, { ...update, revision_id: latest.revision_id }],
        ['DELETE', `/providers/${profileId}`, undefined],
        ['POST', `/providers/${profileId}/grants`, { mode: 'full', api_key: fixtureKey }],
        ['POST', `/providers/${profileId}/grants`, { mode: 'temporary', api_key: fixtureKey }],
        ['DELETE', `/grants/${fullGrant}`, undefined],
      ] as const) {
        await promote();
        const gate = await db.connect();
        try {
          await gate.query('BEGIN');
          await gate.query('SELECT 1 FROM vaults WHERE id=$1 FOR UPDATE', [groupVault]);
          await gate.query("UPDATE vault_members SET role='decrypt' WHERE vault_id=$1 AND user_id=$2", [groupVault, member.id]);
          const pending = request(member.id, method, path, payload);
          let waiting = false;
          for (let attempt = 0; attempt < 250 && !waiting; attempt++) {
            waiting = Boolean((await gate.query(`SELECT 1 FROM pg_locks
              WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount);
            if (!waiting) await delay(20);
          }
          assert.ok(waiting, method + ' ' + path + ' must wait for current vault rights');
          await gate.query('COMMIT');
          assert.equal((await pending).statusCode, 404);
        } finally { await gate.query('ROLLBACK'); gate.release(); }
      }
      assert.equal((await request(owner.id, 'GET', `/providers/${profileId}`)).json().revision_id, latest.revision_id);
      assert.equal((await db.query('SELECT 1 FROM execution_grants WHERE created_by=$1 AND revoked_at IS NULL', [member.id])).rowCount, 0);
      const beforeRemove = (await request(owner.id, 'GET', `/vaults/${groupVault}`)).json().version;
      assert.equal((await request(owner.id, 'DELETE', `/vaults/${groupVault}/members/${member.id}`)).statusCode, 200);
      assert.equal((await request(owner.id, 'GET', `/vaults/${groupVault}`)).json().version, beforeRemove + 1);
      assert.equal((await request(member.id, 'GET', `/vaults/${groupVault}`)).statusCode, 404);
      assert.equal((await request(member.id, 'GET', `/providers/${profileId}`)).json().secret, undefined);
      const replacement = { ...rotatedIdentity, encrypted_private: opaqueCiphertext() };
      const rotation = { ...replacement, vault_id: memberVault };
      assert.equal((await request(member.id, 'PUT', '/encryption-identity', rotation)).statusCode, 409);
      assert.equal((await request(member.id, 'PUT', '/encryption-identity', { ...rotation, version: registered.json().version })).statusCode, 409);
      assert.equal((await request(member.id, 'PUT', '/encryption-identity', { ...rotation, version: registered.json().version + 1, rotate: true })).statusCode, 409);
      const rotated = await request(member.id, 'PUT', '/encryption-identity', { ...rotation, version: registered.json().version, rotate: true });
      assert.equal(rotated.statusCode, 200, rotated.body);
      assert.equal(rotated.json().fingerprint, replacement.fingerprint);
      assert.equal(rotated.json().version, registered.json().version + 1);
      assert.equal((await request(member.id, 'PUT', '/encryption-identity', { ...rotation, version: registered.json().version, rotate: true })).statusCode, 409);
      assert.equal((await request(owner.id, 'POST', `/vaults/${groupVault}/members`, { user_id: member.id, role: 'decrypt', envelope })).statusCode, 409, 'stale member envelope must not be shared after identity rotation');
    });
    await t.test('Anthropic protocol uses one version path and keeps metadata ciphertext stable', async () => {
      const anthropic = { ...binding, protocol: 'anthropic' };
      const created = await request(owner.id, 'POST', '/providers', { ...anthropic, name: 'Anthropic fixture', scope: 'personal', vault_id: personalVault, secret: opaqueCiphertext() });
      assert.equal(created.statusCode, 201, created.body);
      const providerId = created.json().id;
      assert.equal((await request(owner.id, 'POST', `/providers/${providerId}/grants`, { mode: 'full', api_key: fixtureKey })).statusCode, 201);
      const tested = await request(owner.id, 'POST', `/providers/${providerId}/test`, {});
      assert.equal(tested.statusCode, 200, tested.body);
      assert.equal(requests.at(-1)?.path, '/v1/messages');
      const models = await request(owner.id, 'GET', `/providers/${providerId}/models`);
      assert.equal(models.statusCode, 200, models.body); assert.deepEqual(models.json().items, ['fixture-chat']);
      redirectRequests = true;
      try {
        assert.equal((await request(owner.id, 'POST', `/providers/${providerId}/test`, {})).statusCode, 502);
        assert.equal(redirectedCalls, 0, 'Anthropic must not forward the API key to a redirect target');
      } finally { redirectRequests = false; }
    });
    await t.test('retained provider objects recheck account and endpoint authorization before network access', async () => {
      const retained = await runtime.resolveProvider(owner.id, { provider_id: profileId, revision_id: originalRevision });
      const before = requests.length;
      process.env.MODEL_ALLOWED_ORIGINS = 'https://different-model.example';
      try { await assert.rejects(runtime.callModel(retained, { messages: [{ role: 'user', content: 'blocked endpoint' }] }), /MODEL_ALLOWED_ORIGINS/u); }
      finally { process.env.MODEL_ALLOWED_ORIGINS = base; }
      assert.equal(requests.length, before);
      await db.query('UPDATE users SET active=false WHERE id=$1', [owner.id]);
      try { await assert.rejects(runtime.callModel(retained, { messages: [{ role: 'user', content: 'disabled account' }] }), /登录/u); }
      finally { await db.query('UPDATE users SET active=true WHERE id=$1', [owner.id]); }
      assert.equal(requests.length, before);
      redirectRequests = true;
      try {
        await assert.rejects(runtime.callModel(retained, { messages: [{ role: 'user', content: 'redirect blocked' }] }), /连接或响应失败/u);
        assert.equal(redirectedCalls, 0, 'OpenAI must not forward credentials outside the selected origin');
      } finally { redirectRequests = false; }
    });
  } finally {
    if (oldAllowed === undefined) delete process.env.MODEL_ALLOWED_ORIGINS;
    else process.env.MODEL_ALLOWED_ORIGINS = oldAllowed;
    await db.query('DELETE FROM model_usage WHERE user_id IN (SELECT id FROM users WHERE workspace_id=$1)', [workspace]);
    await db.query('DELETE FROM provider_defaults WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM execution_grants WHERE provider_id IN (SELECT id FROM provider_profiles WHERE workspace_id=$1)', [workspace]);
    await db.query('UPDATE provider_profiles SET current_revision_id=NULL WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM provider_revisions WHERE provider_id IN (SELECT id FROM provider_profiles WHERE workspace_id=$1)', [workspace]);
    await db.query('DELETE FROM provider_profiles WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM encryption_identities WHERE user_id IN (SELECT id FROM users WHERE workspace_id=$1)', [workspace]);
    await db.query('DELETE FROM vaults WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM users WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM workspaces WHERE id=$1', [workspace]);
    await app.close(); await closeDb();
    model.closeAllConnections(); await new Promise<void>((resolve) => model.close(() => resolve()));
    redirectTarget.closeAllConnections(); await new Promise<void>((resolve) => redirectTarget.close(() => resolve()));
  }
});
