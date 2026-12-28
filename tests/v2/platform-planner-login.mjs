import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { loginAgain, participant } from './platform-participant.js';

// Each Chromium context completes WebAuthn independently. Only the first
// session creates the vault, encrypts the fixture key and authorizes execution.
export async function browserOwner(cleanup, { origin, client, bootstrap }) {
  let stage = 'local test configuration';
  try {
    assert.ok(bootstrap);
    stage = 'Chromium launch';
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    cleanup.defer(() => browser.close());
    const connection = { origin, client };
    const owner = await participant(browser, connection);
    const { page } = owner;
    stage = 'workspace initialization';
    const status = await page.evaluate(async () =>
      (await window.ferae.request('/api/v1/system/status')).json());
    assert.equal(status.initialized, false);
    assert.equal(status.public_origin, origin);
    stage = 'owner passkey registration';
    const user = await page.evaluate(async bootstrap_token =>
      (await window.ferae.auth.register({ name: 'Ferae planner', bootstrap_token })).user, bootstrap);
    assert.ok(user?.id && user.role === 'owner');

    stage = 'second passkey login';
    const other = await loginAgain(browser, connection, owner);
    const peer = other.page;
    assert.equal(other.user.id, user.id);
    stage = 'independent owner sessions';
    async function current(view) {
      const { items } = await view.evaluate(async () =>
        (await window.ferae.request('/api/v1/auth/sessions')).json());
      assert.equal(items.length, 2);
      const active = items.filter(item => item.current);
      assert.equal(active.length, 1);
      assert.ok(active[0].id);
      return active[0].id;
    }
    assert.notEqual(await current(page), await current(peer));

    return { page, peer, browser, connection, user };
  } catch (error) {
    // Do not expose Playwright call arguments or challenge material.
    const status = typeof error?.status === 'number' ? ' (' + error.status + ')' : '';
    throw new Error('Browser login failed during ' + stage + status);
  }
}

export async function plannerLogin(cleanup, { origin, client, bootstrap, server }) {
  const account = await browserOwner(cleanup, { origin, client, bootstrap });
  const { page, peer } = account;
  assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(server.token && server.model);
  try {
    const { provider, grant } = await page.evaluate(async ({ model, address, key }) => {
      const secrets = window.ferae.credentials;
      const { vault } = await secrets.createVault({
        name: 'Planner', scope: 'personal', primary: { kind: 'password', password: crypto.randomUUID() },
      });
      try {
        const profile = await secrets.createProvider({
          vault_id: vault.id, name: model, scope: 'personal', model,
          protocol: 'openai', base_url: address + '/v1', purpose: 'chat',
        }, key);
        if (!profile.secret?.ciphertext || JSON.stringify(profile).includes(key)) throw Error('Invalid secret receipt');
        const grant = await secrets.grant(profile, { mode: 'temporary' });
        if (JSON.stringify(grant).includes(key)) throw Error('Invalid grant receipt');
        return { provider: { id: profile.id, revision_id: profile.revision_id, model, vault_id: vault.id }, grant };
      } finally { secrets.lock(); }
    }, { model: server.model, address: server.origin, key: server.token });
    assert.ok(provider.id && provider.revision_id);
    assert.ok(grant.id && grant.mode === 'temporary' && grant.expires_at);
    assert.equal(grant.provider_id, provider.id);
    assert.equal(grant.revision_id, provider.revision_id);
    for (const view of [page, peer]) {
      assert.equal(await view.evaluate(id => window.ferae.credentials.isUnlocked(id), provider.vault_id), false);
    }
    return { ...account, provider, grant };
  } catch (error) {
    // Do not expose Playwright call arguments, challenge material or vault fields.
    const status = typeof error?.status === 'number' ? ' (' + error.status + ')' : '';
    throw new Error('Planner vault, encrypted provider or temporary grant failed' + status);
  }
}
