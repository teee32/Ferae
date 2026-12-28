import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser, Page } from '@playwright/test';

// A test-only host on a separate origin. Serve the public SDK bundle, not
// backend code, injected auth state, or the previous product application.
export async function clientOrigin(cleanup: AsyncDisposableStack, extension?: Uint8Array): Promise<string> {
  const files = new Map<string, Uint8Array>([
    ['/ferae.js', await readFile(new URL('../../sdk/client/dist/browser.js', import.meta.url))],
    ['/hash-worker.js', await readFile(new URL('../../sdk/client/dist/hash-worker.js', import.meta.url))],
    ['/examples.js', await readFile(new URL('../browser/platform-quickstart-browser.mjs', import.meta.url))],
  ]);
  if (extension) files.set('/extension.js', extension);
  const html = '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>Ferae protocol checks</title>' +
    '<script type="importmap">{"imports":{"@ferae/client":"/ferae.js"}}</script>' +
    '<main><h1>Ferae</h1><pre style="white-space:pre-wrap;overflow-wrap:anywhere"></pre></main>';
  const server = createServer((request, reply) => {
    const path = request.url!;
    if (path !== '/' && !files.has(path)) return reply.writeHead(404).end();
    reply.setHeader('cache-control', 'no-store');
    reply.setHeader('content-type', path === '/' ? 'text/html; charset=utf-8' : 'text/javascript');
    reply.end(path === '/' ? html : files.get(path));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.defer(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return 'http://localhost:' + (server.address() as AddressInfo).port;
}

type Connection = { origin: string; client: string };
type Account = { id: string; role: string };
type Client = {
  auth: {
    me(): Promise<{ user: Account | null }>;
    register(input: { name: string; invitation_token: string }): Promise<{ user: Account }>;
    login(): Promise<{ user: Account }>;
  };
  request(path: string, options: RequestInit): Promise<Response>;
};
declare global { interface Window { ferae: Client } }

export async function participant(browser: Browser, connection: Connection) {
  const { origin, client } = connection;
  for (const trusted of [origin, client]) assert.match(trusted, /^http:\/\/localhost:\d+$/);
  assert.notEqual(origin, client);
  const context = await browser.newContext({ baseURL: client });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await page.goto('/');
  await page.evaluate(async baseUrl => {
    const module = '/ferae.js';
    const sdk = await import(module);
    window.ferae = sdk.createFeraeClient({ baseUrl, credentials: 'include' });
  }, origin);
  assert.equal(await page.evaluate(async () => (await window.ferae.auth.me()).user), null);
  return { page, cdp, authenticatorId };
}

// Only a virtual passkey is shared between the two ceremonies. Its test
// credential stays in memory, never in a repository file or trace.
export async function loginAgain(browser: Browser, connection: Connection,
  owner: Awaited<ReturnType<typeof participant>>) {
  const { credentials } = await owner.cdp.send('WebAuthn.getCredentials', { authenticatorId: owner.authenticatorId });
  assert.equal(credentials.length, 1);
  const peer = await participant(browser, connection);
  for (const credential of credentials) {
    await peer.cdp.send('WebAuthn.addCredential', { authenticatorId: peer.authenticatorId, credential });
  }
  const user = await peer.page.evaluate(async () => (await window.ferae.auth.login()).user);
  return { ...peer, user };
}

export async function withWorkspaceMember(
  browser: Browser, owner: Page, connection: Connection,
  work: (member: Page, userId: string) => Promise<void>,
) {
  const invitation = await owner.evaluate(async () => {
    const response = await window.ferae.request('/api/v1/invitations', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'member' }),
    });
    return (await response.json()).token as string;
  });
  const { page } = await participant(browser, connection);
  try {
    const user = await page.evaluate(async invitation_token =>
      (await window.ferae.auth.register({ name: 'Ferae reader', invitation_token })).user, invitation);
    assert.equal(user.role, 'member');
    await work(page, user.id);
  } finally { await page.context().close(); }
}
