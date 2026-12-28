import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from '../domain/database.js';

function cleared(response, name) {
  const expired = response.cookies.filter(cookie => !cookie.value);
  assert.deepEqual(expired.map(c => c.name).sort(), ['ferae_' + name, 'vibe_' + name]);
  for (const cookie of expired) {
    assert.equal(cookie.path, '/');
    assert.ok(cookie.maxAge === 0 || cookie.expires?.getTime() === 0);
  }
}

test('cookie migration preserves the selected account, CSRF and single-use challenge boundaries', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, owner, member, login } = await fixture(t);
  const { origin } = owner;
  const request = (method, path, cookie, payload, csrf) => app.inject({
    method, url: '/api/v1/' + path, payload, headers: { origin, cookie, ...csrf && { 'x-csrf-token': csrf } },
  });
  const legacy = owner.cookie.replace('ferae_session=', 'vibe_session=');
  const both = legacy + '; ' + member.cookie;
  const me = async cookie => {
    const res = await request('GET', 'auth/me', cookie);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['set-cookie'], undefined);
    return res.json();
  };
  const account = await me(owner.cookie);
  assert.equal(account.user.role, 'owner');
  assert.deepEqual(await me(legacy), account);
  assert.deepEqual(await me(both), await me(member.cookie));
  for (const token of ['', 'expired']) {
    assert.deepEqual(await me(legacy + '; ferae_session=' + token), { user: null, csrf_token: null });
  }
  const switched = await request('POST', 'auth/logout', both, undefined, account.csrf_token);
  assert.equal(switched.statusCode, 401);
  assert.equal(switched.json().error.code, 'SESSION_CHANGED');
  assert.equal((await me(both)).user.role, 'member');

  await t.test('a pending pre-upgrade challenge can be consumed exactly once', async () => {
    const start = await request('POST', 'auth/login/options', 'vibe_challenge=previous', {});
    assert.equal(start.statusCode, 200);
    const issued = start.cookies.find(cookie => cookie.name === 'ferae_challenge');
    assert.equal(issued.value, start.json().challenge_id);
    assert.equal(issued.path, '/');
    assert.equal(issued.maxAge, 300);
    assert.equal(issued.httpOnly, true);
    assert.equal(issued.sameSite.toLowerCase(), 'strict');
    assert.equal(!!issued.secure, origin.startsWith('https:'));
    assert.equal(start.cookies.find(cookie => cookie.name === 'vibe_challenge').value, '');
    const prior = 'vibe_challenge=' + issued.value;
    const finish = cookie => request('POST', 'auth/login/verify', cookie, {
      challenge_id: issued.value,
      response: { id: 'unknown', rawId: 'unknown', type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA' } },
    });
    assert.equal((await finish(prior + '; ferae_challenge=other')).json().error.code, 'CHALLENGE_INVALID');
    const consumed = await finish(prior);
    assert.equal(consumed.json().error.code, 'PASSKEY_INVALID');
    cleared(consumed, 'challenge');
    assert.equal((await finish(prior)).json().error.code, 'CHALLENGE_EXPIRED');
  });

  await t.test('verified registration and login replace both previous names', async t => {
    const before = process.env.PUBLIC_ORIGIN;
    t.after(() => {
      if (before === undefined) delete process.env.PUBLIC_ORIGIN;
      else process.env.PUBLIC_ORIGIN = before;
    });
    process.env.PUBLIC_ORIGIN = origin;
    const { client } = await import('../../scripts/fixtures/memory-upgrade-client.mjs');
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const invitation = await request('POST', 'invitations', legacy, { role: 'member' }, account.csrf_token);
    const session = { cookies: { vibe_session: legacy.split('=')[1], vibe_challenge: 'previous' } };
    const api = client(Number(new URL(address).port), session);
    const { device, user } = await api.register({ name: 'Cookie fixture', invitation_token: invitation.json().token });
    assert.notEqual(user.id, account.user.id);
    assert.deepEqual(Object.keys(session.cookies), ['ferae_session']);
    const first = session.cookies.ferae_session;
    session.cookies = { vibe_session: first, vibe_challenge: 'previous' };
    assert.equal((await api.login(device)).user.id, user.id);
    assert.deepEqual(Object.keys(session.cookies), ['ferae_session']);
    assert.ok(session.cookies.ferae_session !== first);
    assert.equal((await api.get('/auth/me')).user.id, user.id);
  });

  await t.test('revocation clears both names and preserves unrelated accounts', async () => {
    const current = (await request('GET', 'auth/sessions', both)).json().items.find(s => s.current);
    cleared(await request('DELETE', 'auth/sessions/' + current.id, both), 'session');
    assert.equal((await me(both)).user, null);
    assert.deepEqual(await me(legacy), account);
    cleared(await request('POST', 'auth/logout', legacy, undefined, account.csrf_token), 'session');
    assert.equal((await me(legacy)).user, null);
    const next = await login(account.user.id);
    const other = await login(account.user.id);
    cleared(await request('POST', 'auth/logout-all', next.cookie + '; ' + legacy), 'session');
    assert.equal((await me(next.cookie)).user, null);
    assert.equal((await me(other.cookie)).user, null);
  });
});
