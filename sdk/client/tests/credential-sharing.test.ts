import assert from 'node:assert/strict';
import test from 'node:test';
import { createFeraeClient, vault, type VaultShare } from '../src/index.js';

async function fixture() {
  async function create(user: string) {
    const key = vault.randomKey();
    try { return await vault.createRecoveryEnvelope(key, user); }
    finally { key.fill(0); }
  }
  const personal = await create('member');
  const shared = await create('owner');
  const options = {
    allow: true, canManage: true, conflict: false, replaceIdentity: false,
    wrongOwner: false, issued: 0, updates: 0, reads: 0,
  };
  const password = crypto.randomUUID();
  let identity: {
    user_id: string; vault_id: string; version: number; encrypted_private: vault.Ciphertext;
    public_jwk: JsonWebKey; fingerprint: string;
  };
  let envelopes: vault.KeyEnvelope[] = [];
  function browser(id: string) {
    return createFeraeClient({ baseUrl: 'https://client.example.org', fetch: async request => {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith('/auth/me')) return Response.json({ user: { id }, csrf_token: 'binding-' + id });
      assert.equal(request.headers.get('x-csrf-token'), 'binding-' + id);
      const payload = request.body && await request.text();
      if (payload) {
        for (const entry of [personal.recovery, shared.recovery, password]) assert.ok(!payload.includes(entry));
      }
      if (pathname.endsWith('/vaults/personal')) {
        assert.equal(id, 'member');
        return Response.json({ id: 'personal', scope: 'personal', owner_id: id, version: 1,
          can_manage: true, can_decrypt: true, envelopes: [personal.envelope] });
      }
      if (pathname.endsWith('/vaults/shared')) {
        if (id === 'member' && !options.allow) {
          return Response.json({ error: { code: 'vault_not_found' } }, { status: 404 });
        }
        const mine = id === 'member' && !options.wrongOwner ? envelopes : [shared.envelope];
        return Response.json({ id: 'shared', scope: 'workspace', owner_id: 'owner', version: 5,
          can_manage: id === 'owner' && options.canManage, can_decrypt: true, envelopes: mine });
      }
      if (pathname.endsWith('/members/member/encryption-identity')) {
        assert.equal(id, 'owner');
        return Response.json({ user_id: identity.user_id, version: identity.version,
          fingerprint: identity.fingerprint, public_jwk: identity.public_jwk });
      }
      if (pathname.endsWith('/encryption-identity')) {
        assert.equal(id, 'member');
        if (request.method === 'PUT') {
          const body = JSON.parse(payload!);
          assert.deepEqual(Object.keys(body).sort(), ['encrypted_private', 'public_jwk', 'vault_id']);
          assert.deepEqual(Object.keys(body.public_jwk).sort(), ['crv', 'kty', 'x', 'y']);
          assert.equal(body.encrypted_private.version, 1);
          if (identity) return Response.json({ error: { code: 'identity_rotation_required' } }, { status: 409 });
          identity = { ...body, user_id: id, version: 1, fingerprint: await vault.publicKeyFingerprint(body.public_jwk) };
        } else if (options.replaceIdentity && ++options.reads === 2) {
          return Response.json({ ...identity, version: identity.version + 1 });
        }
        return Response.json(identity);
      }
      if (pathname.endsWith('/vaults/shared/members')) {
        assert.equal(id, 'owner');
        assert.equal(request.method, 'POST');
        const body = JSON.parse(payload!);
        assert.deepEqual(Object.keys(body).sort(), ['envelope', 'role', 'user_id']);
        assert.equal(body.role, 'decrypt');
        assert.equal(body.user_id, identity.user_id);
        assert.equal(body.envelope.kind, 'member');
        assert.equal(body.envelope.parameters.sender_user_id, id);
        assert.equal(body.envelope.parameters.recipient_fingerprint, identity.fingerprint);
        envelopes = [body.envelope];
        options.issued++;
        return Response.json({ ok: true });
      }
      if (pathname.endsWith('/vaults/shared/envelopes')) {
        assert.equal(id, 'member');
        assert.equal(request.method, 'PUT');
        const body = JSON.parse(payload!);
        assert.equal(body.version, 5);
        assert.equal(body.envelopes.length, 2);
        assert.deepEqual(body.envelopes[0], envelopes[0]);
        assert.equal(body.envelopes[1].kind, 'password');
        assert.ok(body.envelopes.every((envelope: vault.KeyEnvelope) => envelope.user_id === id));
        options.updates++;
        if (options.conflict) return Response.json({ error: { code: 'version_conflict' } }, { status: 409 });
        envelopes = body.envelopes;
        return Response.json({ ok: true });
      }
      throw new Error('Unexpected call');
    } });
  }
  const owner = browser('owner'), member = browser('member');
  await Promise.all([owner.auth.me(), member.auth.me()]);
  const unlockPersonal = () => member.credentials.unlock('personal', { kind: 'recovery', recovery: personal.recovery });
  await unlockPersonal();
  await owner.credentials.unlock('shared', { kind: 'recovery', recovery: shared.recovery });
  const info = await member.credentials.createIdentity('personal');
  assert.deepEqual(Object.keys(info).sort(), ['fingerprint', 'user_id', 'vault_id', 'version']);
  const approval: VaultShare = { ...info, role: 'decrypt' };
  const close = () => { member.close(); owner.close(); };
  return { owner, member, approval, unlockPersonal, options, password, close };
}

test('sharing requires the exact approved recipient and current management rights', async t => {
  const { owner, member, approval, options, close } = await fixture();
  t.after(close);
  await assert.rejects(member.credentials.createIdentity('personal'), { code: 'identity_rotation_required' });
  await assert.rejects(owner.credentials.createIdentity('shared'), { code: 'personal_vault_required' });
  const share = (change: Partial<VaultShare>) => owner.credentials.shareVault('shared', { ...approval, ...change });
  await assert.rejects(share({ version: 2 }), { code: 'identity_changed' });
  await assert.rejects(share({ fingerprint: 'changed' }), { code: 'identity_changed' });
  await assert.rejects(share({ user_id: 'owner' }), { code: 'invalid_member_change' });
  options.canManage = false;
  await assert.rejects(share({}), { code: 'vault_manage_required' });
  options.canManage = true;
  assert.equal(options.issued, 0);
  const pending = owner.credentials.shareVault('shared', approval);
  approval.role = 'manager';
  await pending;
  assert.equal(options.issued, 1);
});

test('membership requires an unlocked personal identity and is rechecked before caching the shared key', async t => {
  const { owner, member, approval, unlockPersonal, options, close } = await fixture();
  t.after(close);
  await owner.credentials.shareVault('shared', approval);
  const open = () => member.credentials.unlockShared('shared');
  member.credentials.lock();
  await assert.rejects(open(), { code: 'vault_locked' });
  await unlockPersonal();
  options.replaceIdentity = true;
  await assert.rejects(open(), { code: 'identity_changed' });
  assert.equal(member.credentials.isUnlocked('shared'), false);
  options.replaceIdentity = false;
  await open();
  assert.equal(member.credentials.isUnlocked('shared'), true);
  options.allow = false;
  await assert.rejects(open(), { code: 'vault_not_found' });
  assert.equal(member.credentials.isUnlocked('shared'), false);
  const pending = open();
  member.credentials.lock();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('adding an unlock method keeps only my existing envelopes and never retries an optimistic conflict', async t => {
  const { owner, member, approval, options, password, close } = await fixture();
  t.after(close);
  await owner.credentials.shareVault('shared', approval);
  await member.credentials.unlockShared('shared');
  const add = () => member.credentials.addUnlockMethod('shared', { kind: 'password', password });
  options.wrongOwner = true;
  await assert.rejects(add(), { code: 'invalid_envelope_owner' });
  assert.equal(options.updates, 0);
  options.wrongOwner = false;
  options.conflict = true;
  await assert.rejects(add(), { status: 409, code: 'version_conflict' });
  assert.equal(options.updates, 1);
  options.conflict = false;
  const { envelope_id } = await add();
  member.credentials.lock();
  await member.credentials.unlock('shared', { kind: 'password', password, envelope_id });
  assert.equal(member.credentials.isUnlocked('shared'), true);
  assert.equal(options.updates, 2);
});
