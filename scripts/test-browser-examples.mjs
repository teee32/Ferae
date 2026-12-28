#!/usr/bin/env node
// Release acceptance. The consumer sees only two npm tarballs and the HTTP API.
// No shared development database, seeded identity, service build output or real model key.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { sandboxOptions, withSandbox } from './local-sandbox.mjs';

const run = promisify(execFile);
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
let browser;
await withSandbox({ ...sandboxOptions(), example: true, fixture: true }, async context => {
  const { api, folder, env } = context;
  const probe = await run(process.execPath, ['probe.mjs', api], { cwd: folder, env });
  assert.equal(JSON.parse(probe.stdout).scope, 'anonymous');
  const curl = await run('sh', ['http.sh', api], { cwd: folder, env });
  assert.match(curl.stdout, /"product":\s*"Ferae"/);
  console.log('PASS 1/6  installed tarballs, independent HTTP server, anonymous curl and native fetch');
  try { await exercise(context); } finally { await browser?.close(); }
});

async function exercise({ folder, api, site, model, initialize, testKey, stop }) {
  browser = await chromium.launch({ executablePath });
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1120, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  const session = await context.newCDPSession(page);
  await session.send('WebAuthn.enable');
  await session.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true,
  } });
  const $ = id => page.locator('#' + id);
  const read = id => $(id).innerText();
  const click = id => $(id).click();
  const requests = [];
  const errors = [];
  const chunks = new Set();
  let sentKeys = 0, grants = 0, revocations = 0, streaming = 0, step = 'load';
  page.on('pageerror', error => errors.push(error.name));
  page.on('request', request => {
    const { origin, pathname, protocol } = new URL(request.url());
    if (['http:', 'https:'].includes(protocol) && origin !== site && origin !== api) errors.push('unexpected_origin');
    if (origin !== api) return;
    const action = request.method();
    if (request.headers()['content-type']?.includes('application/json')) {
      const raw = request.postData() ?? '';
      if (raw.includes(testKey)) {
        sentKeys++;
        if (!pathname.endsWith('/grants') || action !== 'POST') errors.push('unexpected_key_destination');
        const { mode, revision_id, expires_at } = JSON.parse(raw);
        const ttl = Date.parse(expires_at) - Date.now();
        if (mode !== 'temporary' || !revision_id || !(ttl > 0 && ttl <= 180_000)) errors.push('unexpected_grant');
      }
    }
  });
  page.on('response', response => {
    const { origin, pathname } = new URL(response.url());
    if (origin !== api) return;
    const method = response.request().method();
    requests.push([method, pathname.replace(/[0-9a-f-]{36}/gi, '{id}'), response.status()]);
    if (response.ok()) {
      if (method === 'PUT' && pathname.includes('/uploads/') && pathname.includes('/chunks/')) {
        chunks.add(pathname.split('/').at(-1));
      }
      if (method === 'POST' && pathname.endsWith('/grants')) grants++;
      if (method === 'DELETE' && pathname.includes('/grants/')) revocations++;
      if (response.headers()['content-type']?.startsWith('text/event-stream')) streaming++;
    }
  });
  async function settled(expected = 'done') {
    await expect($('status')).not.toHaveAttribute('data-state', 'busy', { timeout: 150_000 });
    const state = await $('status').getAttribute('data-state');
    if (state !== expected) throw new Error('Unexpected result for ' + step + ' (' + state + ')');
  }
  async function runAction(id, expected = 'done') {
    step = id;
    await click(id);
    await settled(expected);
  }
  async function decision(id, choice = 'accept', expected = 'done') {
    step = id;
    await click(id);
    await expect($('confirm')).toBeVisible();
    await click(choice);
    await settled(expected);
    await expect($('promptText')).toBeEmpty();
  }
  async function save(id) {
    const pending = page.waitForEvent('download');
    await runAction(id);
    const download = await pending;
    return readFile(await download.path());
  }
  async function checkWidth() {
    await page.setViewportSize({ width: 360, height: 780 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true,
      'Horizontal overflow on a mobile viewport');
    await page.setViewportSize({ width: 1120, height: 900 });
  }
  const interrupted = () => { void context.close(); };
  stop.signal.addEventListener('abort', interrupted, { once: true });
  try {
    await page.goto(site);
    await expect($('status')).toHaveAttribute('data-state', 'done');
    assert.match(await read('service'), /Ferae/);
    await checkWidth();
    const BOOTSTRAP_TOKEN = await readFile(initialize, 'utf8');
    assert.ok(BOOTSTRAP_TOKEN);
    await $('name').fill('Example owner');
    await $('token').fill(BOOTSTRAP_TOKEN);
    await runAction('register');
    assert.equal(await $('token').inputValue(), '');
    assert.match(await read('identity'), /owner/);
    await runAction('logout');
    await runAction('login');
    assert.match(await read('identity'), /Example owner/);
    await $('title').fill('Example research');
    await runAction('createProject');
    assert.match(await read('scope'), /Example research/);
    // Check the bytes and headers visible to cross-origin browser JavaScript.
    // Playwright's network inspector would also see unexposed response headers.
    const checked = await page.evaluate(async ({ api, project_id }) => {
      const { createFeraeClient } = await import('/sdk/browser.js');
      const client = createFeraeClient({ baseUrl: api, credentials: 'include' });
      await client.auth.me();
      const text = '# Cross-origin download\n';
      const { data } = await client.api.POST('/api/v1/native-sources', {
        body: { project_id, channel: 'manual', filename: 'source.md', content_base64: btoa(text) },
      });
      const response = await client.request('/api/v1/native-sources/' + data.artifact_id + '/versions/' + data.version);
      const bytes = await response.arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      return response.ok && new TextDecoder().decode(bytes) === text && data.sha256 === digest &&
        response.headers.get('x-source-sha256') === digest && response.headers.get('x-version-id') === data.version_id;
    }, { api, project_id: await $('projects').inputValue() });
    assert(checked, 'Native source version and digest must be available to the approved origin');
    console.log('PASS 2/6  real registration, logout, Passkey login, project creation and versioned download');

    await runAction('history');
    assert.equal(await $('past').locator('li').count(), 0);
    await runAction('sample');
    assert.match(await read('parse'), /succeeded/);
    assert.match(await read('excerpt'), /turbine/i);
    const original = await save('original');
    const sample = await readFile(join(folder, 'public', 'sample.md'));
    assert(original.equals(sample), 'Original bytes differ');
    for (const value of ['67', '24']) {
      await $('progress').fill(value);
      await runAction('savePosition');
      assert.match(await read('position'), new RegExp(value + '%'));
    }
    await $('note').fill('Check the temperature measurement.');
    await runAction('saveNote');
    await runAction('highlight');
    assert.equal(await $('annotations').locator('li').count(), 2);
    await runAction('find');
    assert.ok(await $('hits').locator('li').count());
    await page.reload();
    await expect($('status')).toHaveAttribute('data-state', 'done');
    await runAction('useProject');
    await runAction('open');
    assert.match(await read('position'), /24%/);
    assert.equal(await $('annotations').locator('li').count(), 2);
    console.log('PASS 3/6  document upload, parsing, source and original bytes, 67% to 24%, annotations, search, reload');

    await runAction('prepare');
    await runAction('startGroup');
    assert.match(await $('groupReview').textContent(), /waiting_approval/);
    assert.match(await read('statistics'), /reading/);
    const groupId = await $('groupId').inputValue();
    await $('groupId').fill(randomUUID());
    await expect($('approveGroup')).toBeDisabled();
    await $('groupId').fill(groupId);
    await runAction('refreshGroup');
    await runAction('approveGroup');
    assert.match(await read('group'), /succeeded/);
    const report = await save('report');
    assert(report.byteLength > 0);
    await runAction('startWorkflow');
    assert.match(await $('review').textContent(), /operation_hash/);
    assert.ok((await read('publication')).trim().length > 10);
    const jobId = await $('jobId').inputValue();
    await $('jobId').fill(randomUUID());
    await expect($('approveWorkflow')).toBeDisabled();
    await $('jobId').fill(jobId);
    await runAction('refreshWorkflow');
    await runAction('cancelWorkflow');
    assert.match(await read('job'), /cancelled/);
    await runAction('startWorkflow');
    const secondJob = await $('jobId').inputValue();
    assert.notEqual(secondJob, jobId);
    await page.reload();
    await expect($('status')).toHaveAttribute('data-state', 'done');
    await runAction('useProject');
    await runAction('open');
    await $('groupId').fill(groupId);
    await runAction('refreshGroup');
    await $('jobId').fill(secondJob);
    await runAction('refreshWorkflow');
    await checkWidth();
    await runAction('approveWorkflow');
    assert.match(await read('job'), /succeeded/);
    const published = await save('published');
    assert(published.byteLength > 0);
    console.log('PASS 4/6  CSV Agent, reviewed report, workflow cancellation, reviewed publication, both artifact downloads');

    await $('setup').locator('summary').click();
    await $('password').fill(randomUUID());
    await decision('newVault');
    await $('endpoint').fill(model + '/v1');
    await $('model').fill('fixture-chat');
    await $('secret').fill(testKey);
    await runAction('newProvider');
    assert.equal(await $('secret').inputValue(), '');
    await decision('ask', 'accept', 'error');
    assert.match(await read('status'), /authorization_required/);
    await decision('temporary', 'reject');
    assert.equal(grants, 0);
    await decision('temporary');
    assert.match(await read('stages'), /retrieving.*generating.*validating.*complete/);
    assert((await read('answer')).trim().length > 0);
    assert((await $('citations').locator('li').count()) > 0);
    assert.deepEqual({ sentKeys, grants, revocations }, { sentKeys: 1, grants: 1, revocations: 1 });
    await runAction('lock');
    assert.ok(streaming > 0);
    assert.equal(await page.evaluate(async () => localStorage.length + sessionStorage.length + (await indexedDB.databases()).length), 0);
    const answer = await read('answer');
    await page.reload();
    await expect($('status')).toHaveAttribute('data-state', 'done');
    await runAction('useProject');
    await runAction('history');
    assert.equal(await $('past').locator('li').count(), 1);
    assert((await read('past')).includes(answer));
    await checkWidth();
    console.log('PASS 5/6  isolated model, refusal, structured failure, grant, SSE, citation, revocation and personal history');


    // Delay only the second transfer so the pause is reproducible even on
    // loopback. Every request that completes is handled by the real service.
    step = 'resumable transfer';
    const chunk = JSON.parse(await $('capabilities').textContent()).uploads.chunk_bytes;
    assert(Number.isInteger(chunk) && chunk > 0 && chunk <= 16 * 1024 * 1024);
    const bytes = Buffer.alloc(chunk + 4096, 32);
    sample.copy(bytes);
    bytes[bytes.length - 1] = 10;
    await $('file').setInputFiles({ name: 'multichunk.md', mimeType: 'text/markdown', buffer: bytes });
    chunks.clear();
    const hold = Promise.withResolvers();
    const second = '**/uploads/*/chunks/1';
    const pause = async route => {
      if (route.request().method() === 'PUT') await hold.promise;
      await route.continue().catch(() => {});
    };
    await page.route(second, pause);
    try {
      await click('upload');
      await expect($('transfer')).toContainText('分片 1 / 2', { timeout: 60_000 });
      await click('stop');
      await settled('stopped');
      assert.match(await read('transfer'), /paused/);
    } finally {
      hold.resolve();
      await page.unroute(second, pause);
    }
    await page.reload();
    await expect($('status')).toHaveAttribute('data-state', 'done');
    await runAction('useProject');
    await expect($('pending')).toContainText('multichunk.md');
    await $('file').setInputFiles({ name: 'multichunk.md', mimeType: 'text/markdown', buffer: bytes });
    await runAction('resume');
    assert.equal(await $('checked').evaluate(element => element.value), 1);
    assert.equal(await $('received').evaluate(element => element.value), 1);
    assert.deepEqual([...chunks].sort(), ['0', '1']);
    assert((await save('original')).equals(bytes));
    assert.deepEqual(errors, []);
    console.log('PASS 6/6  two real chunks, pause, page reload, resume and byte-for-byte download (' + bytes.length + ' B)');
  } catch (error) {
    // The account, raw error bodies, prompt contents and form values are private.
    const code = (await read('status').catch(() => '')).match(/^(?:\d{3} · )?[a-zA-Z_]+/)?.[0];
    console.error('Failed step', step, error.name, code ?? '', 'Recent API routes', requests.slice(-8),
      'Browser error names', errors);
    throw new Error('Browser acceptance failed at ' + step);
  } finally {
    stop.signal.removeEventListener('abort', interrupted);
  }
}
