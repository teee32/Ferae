import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { chromium } from 'playwright';
import { install } from './packed.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Test protocol peer only. It verifies real WebAuthn signatures and receives
// real HTTP chunks. It does not import, start or impersonate a production app.
test('Chromium consumes an installed tarball, verifies passkeys and PRF, hashes in a worker and reads SSE and cross-origin data', {
  timeout: 180_000,
}, async t => {
  const { root } = await install(t);
  const rpID = 'localhost';
  const user = { id: randomUUID(), name: 'Fixture owner', workspace_id: randomUUID(), role: 'owner' };
  const received = new Map();
  const blockSize = 512 * 1024;
  let challenge, credential, vault, upload, session, origin, frontendOrigin;
  let grants = 0, logins = 0, assertions = 0, workerLoads = 0, preflight = 0;
  const failures = [];
  let allowWasm = true;
  async function handle(req, res) {
    const path = req.url;
    if (path === '/' || path === '/hash-worker.js') {
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; worker-src 'self'; connect-src 'self' " + origin +
        "; script-src 'self'" + (allowWasm ? " 'wasm-unsafe-eval'" : ''));
    }
    if (path === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>SDK test</title>');
    if (path === '/favicon.ico') return res.writeHead(204).end();
    if (path === '/browser.js' || path === '/hash-worker.js') {
      if (path === '/hash-worker.js') workerLoads++;
      const bytes = await readFile(join(root, 'dist', path.slice(1)));
      return res.writeHead(200, { 'content-type': 'text/javascript' }).end(bytes);
    }
    const json = (value, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = raw.length && req.headers['content-type']?.startsWith('application/json') ? JSON.parse(raw) : undefined;
    const cookie = req.headers.cookie?.split('; ') ?? [];
    const signedIn = session && cookie.includes('ferae_session=' + session.id);
    if (req.headers.origin === frontendOrigin) {
      assert.ok(['/api/v1/auth/me', '/api/v1/projects'].includes(path));
      res.setHeader('Access-Control-Allow-Origin', frontendOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        assert.equal(path, '/api/v1/projects');
        assert.equal(req.headers.cookie, undefined);
        assert.equal(req.headers['access-control-request-method'], 'GET');
        assert.equal(req.headers['access-control-request-headers'], 'x-csrf-token');
        preflight++;
        return res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET',
          'Access-Control-Allow-Headers': 'X-CSRF-Token',
        }).end();
      }
      assert.equal(req.method, 'GET');
    } else if (req.method !== 'GET') assert.equal(req.headers.origin, origin);
    if (path === '/api/v1/auth/me') {
      assert.equal(req.headers['x-csrf-token'], undefined);
      return json(signedIn ? session.view : { user: null, csrf_token: null });
    }
    if (!/^\/api\/v1\/auth\/(register|login)\//.test(path)) {
      assert.ok(signedIn, 'Missing HttpOnly session cookie');
      assert.equal(req.headers['x-csrf-token'], session.view.csrf_token);
    }
    const route = path.match(/^\/api\/v1\/auth\/(register|login|unlock)\/(options|verify)$/);
    if (route) {
      const [, action, stage] = route;
      if (stage === 'options') {
        if (action === 'register') {
          assert.equal(body.name, user.name);
          assert.equal(body.bootstrap_token, 'synthetic-test-bootstrap');
        }
        if (action === 'unlock') assert.equal(body.credential_id, credential.id);
        const options = action === 'register'
          ? await generateRegistrationOptions({
            rpID, rpName: 'Ferae fixture', userID: new TextEncoder().encode(user.id), userName: user.name,
            authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
            extensions: { prf: {} },
          })
          : await generateAuthenticationOptions({
            rpID, userVerification: 'required',
            ...(action === 'unlock' && { allowCredentials: [{ id: credential.id }] }),
          });
        challenge = { action, id: randomUUID(), value: options.challenge };
        res.setHeader('Set-Cookie', 'ferae_challenge=' + challenge.id + '; HttpOnly; SameSite=Strict; Path=/');
        return json({ challenge_id: challenge.id, options });
      }
      assert.equal(challenge.action, action);
      assert.equal(body.challenge_id, challenge.id);
      assert.ok(cookie.includes('ferae_challenge=' + challenge.id));
      assert.deepEqual(body.response.clientExtensionResults, {}, 'Browser extension material must not leave the client');
      const check = {
        response: body.response, expectedChallenge: challenge.value, expectedOrigin: origin,
        expectedRPID: rpID, requireUserVerification: true,
      };
      challenge = undefined;
      if (action === 'register') {
        const result = await verifyRegistrationResponse(check);
        assert.equal(result.verified, true);
        credential = result.registrationInfo.credential;
      } else {
        const result = await verifyAuthenticationResponse({ ...check, credential });
        assert.equal(result.verified, true);
        credential.counter = result.authenticationInfo.newCounter;
        if (action === 'unlock') {
          assertions++;
          return json({ verified: true, credential_id: credential.id, user_id: user.id });
        }
        logins++;
      }
      session = { id: randomUUID(), view: { user, csrf_token: randomUUID() } };
      res.setHeader('Set-Cookie', 'ferae_session=' + session.id + '; HttpOnly; SameSite=Strict; Path=/');
      return json(session.view);
    }
    if (path === '/api/v1/projects') {
      assert.equal(req.headers.origin, frontendOrigin);
      return json({ items: [], total: 0 });
    }
    if (path === '/api/v1/auth/logout') {
      session = undefined;
      res.setHeader('Set-Cookie', 'ferae_session=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/');
      return json({ logged_out: true });
    }
    if (path === '/api/v1/auth/passkeys') return json({ items: [{ credential_id: credential.id }] });
    if (path === '/api/v1/vaults') {
      assert.deepEqual(Object.keys(body).sort(), ['envelopes', 'name', 'scope']);
      assert.deepEqual(body.envelopes.map(e => e.kind), ['passkey', 'recovery']);
      vault = { ...body, id: randomUUID(), version: 1, owner_id: user.id, can_manage: true, can_decrypt: true };
      return json(vault, 201);
    }
    if (path === '/api/v1/vaults/' + vault?.id) return json(vault);
    if (path.endsWith('/grants')) grants++;
    if (path === '/api/v1/uploads/capabilities') return json({
      chunk_bytes: blockSize, max_file_bytes: 2 ** 31, max_active_uploads: 2, max_parallel_chunks: 2,
      expires_after_hours: 24, legacy_max_file_bytes: 1024 ** 2,
    });
    if (path === '/api/v1/uploads') {
      if (req.method === 'GET') return json({ items: [] });
      assert.ok(req.headers['idempotency-key']);
      upload = {
        ...body, id: randomUUID(), total_chunks: Math.ceil(body.byte_size / blockSize), chunk_bytes: blockSize,
        status: 'uploading', received_chunks: [], received_bytes: 0, error: null, result: null,
      };
      return json(upload, 201);
    }
    if (path.startsWith('/api/v1/uploads/' + upload?.id + '/chunks/')) {
      const index = Number(path.split('/').at(-1));
      assert.equal(req.method, 'PUT');
      assert.equal(req.headers['x-chunk-sha256'], digest(raw));
      assert.equal(req.headers['content-type'], 'application/octet-stream');
      assert.ok(!received.has(index));
      received.set(index, raw);
      upload.received_chunks.push(index);
      upload.received_bytes += raw.length;
      return json(upload);
    }
    if (path === '/api/v1/uploads/' + upload?.id + '/complete') {
      assert.equal(upload.received_bytes, upload.byte_size);
      const file = Buffer.concat(Array.from({ length: upload.total_chunks }, (_, i) => received.get(i)));
      assert.equal(digest(file), upload.sha256);
      upload.status = 'completed';
      upload.result = { id: randomUUID(), revision_id: randomUUID(), job_id: randomUUID(), parse_status: 'queued' };
      return json(upload);
    }
    if (path === '/api/v1/jobs/' + upload?.result?.job_id + '/events') {
      assert.equal(req.headers['last-event-id'], '9007199254740992');
      const job = { id: upload.result.job_id, kind: 'parse', event_cursor: '9007199254740993', status: 'succeeded' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('id: ' + job.event_cursor + '\nevent: job\ndata: ' + JSON.stringify(job) + '\n\n');
      return res.end('event: complete\ndata: ' + JSON.stringify({ id: job.id, status: job.status }) + '\n\n');
    }
    throw new Error('Unexpected request ' + path);
  }
  const serve = (req, res) => {
    handle(req, res).catch(error => {
      failures.push(error);
      res.writeHead(500).end();
    });
  };
  async function listen(handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return 'http://localhost:' + server.address().port;
  }
  origin = await listen(serve);
  frontendOrigin = await listen((req, res) => {
    if (req.url.startsWith('/api/')) return res.writeHead(404).end();
    serve(req, res);
  });
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    (!existsSync(chromium.executablePath()) && existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.on('pageerror', error => failures.push(error));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true,
  } });
  await page.goto(origin);
  try {
    const result = await page.evaluate(async () => {
      const { createFeraeClient } = await import('/browser.js');
      const client = createFeraeClient();
      const first = await client.auth.me();
      const owner = await client.auth.register({ name: 'Fixture owner', bootstrap_token: 'synthetic-test-bootstrap' });
      const keys = await client.api.GET('/api/v1/auth/passkeys');
      const method = { kind: 'passkey', credential_id: keys.data.items[0].credential_id };
      const { vault } = await client.credentials.createVault({ name: 'Test', scope: 'personal', primary: method });
      const created = client.credentials.isUnlocked(vault.id);
      await client.auth.logout();
      const loggedOut = !client.credentials.isUnlocked(vault.id) && !(await client.auth.me()).user;
      const signedIn = await client.auth.login();
      const locked = !client.credentials.isUnlocked(vault.id);
      await client.credentials.unlock(vault.id, method);
      const unlocked = client.credentials.isUnlocked(vault.id);
      const file = new File(['# SDK\n' + 'x'.repeat(1024 * 1024)], 'test.md');
      const saved = await client.upload(file);
      const job = await client.waitForJob(saved.job_id, { cursor: '9007199254740992' });
      client.close();
      return {
        owner: owner.user.id, login: signedIn.user.id, anonymous: first.user === null, hidden: !document.cookie,
        created, loggedOut, locked, unlocked, closed: !client.credentials.isUnlocked(vault.id),
        status: job.status, cursor: job.event_cursor,
      };
    });
    assert.deepEqual(result, {
      owner: user.id, login: user.id, anonymous: true, hidden: true,
      created: true, loggedOut: true, locked: true, unlocked: true, closed: true,
      status: 'succeeded', cursor: '9007199254740993',
    });
    assert.equal(logins, 1);
    assert.equal(assertions, 2);
    assert.equal(workerLoads, 1);
    assert.equal(received.size, 3);
    assert.equal(grants, 0);

    // Exercise the browser's real CSP in the page and module worker.
    // Both local hash paths must stop before creating an upload.
    const receipt = upload;
    allowWasm = false;
    await page.reload();
    const blocked = await page.evaluate(async () => {
      const { createFeraeClient, WasmUnavailableError, vault } = await import('/browser.js');
      const client = createFeraeClient();
      const { user } = await client.auth.me();
      const codes = [];
      for (const task of [
        () => client.upload(new File(['text'], 'small.md')),
        () => client.upload(new File([new Uint8Array(1024 * 1024)], 'large.md')),
        () => vault.createPasswordEnvelope(new Uint8Array(32), user.id, 'local-test-passphrase'),
      ]) {
        try { await task(); codes.push('unexpected success'); }
        catch (error) {
          if (!(error instanceof WasmUnavailableError) || !error.message.includes('wasm-unsafe-eval')) throw error;
          codes.push(error.code);
        }
      }
      client.close();
      return codes;
    });
    assert.deepEqual(blocked, Array(3).fill('WASM_UNAVAILABLE'));
    assert.equal(workerLoads, 2);
    assert.equal(upload, receipt);
    allowWasm = true;

    // Same site, two origins. The browser performs CORS and controls HttpOnly
    // cookies. No fetch adapter, handcrafted Origin or storage injection.
    await page.goto(frontendOrigin);
    const crossOrigin = await page.evaluate(async baseUrl => {
      const { createFeraeClient, protocol } = await import('/browser.js');
      const local = createFeraeClient({ baseUrl });
      const refused = await local.auth.me().then(() => false, e => e instanceof TypeError);
      local.close();
      const remote = createFeraeClient({ baseUrl, credentials: 'include' });
      const { data: identity } = await remote.api.GET('/api/v1/auth/me');
      const { data: projects } = await remote.api.GET('/api/v1/projects');
      remote.close();
      return { refused, owner: identity.user.id, total: projects.total, helpers: typeof protocol.PositionController };
    }, origin);
    assert.deepEqual(crossOrigin, { refused: true, owner: user.id, total: 0, helpers: 'function' });
    assert.equal(preflight, 1);
  } finally {
    assert.deepEqual(failures, []);
  }
});
