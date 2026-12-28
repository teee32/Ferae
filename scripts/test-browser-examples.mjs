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
import { browserGuides } from './browser-guides.mjs';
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
  console.log('PASS 1/7  installed tarballs, independent HTTP server, anonymous curl and native fetch');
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
  let transfer;
  function recordChunk(pathname, field) {
    const chunk = /^\/api\/v1\/uploads\/[^/]+\/chunks\/(\d+)$/.exec(pathname);
    if (transfer && chunk) transfer[field].push(Number(chunk[1]));
  }
  let sentKeys = 0, grants = 0, revocations = 0, streaming = 0, step = 'load';
  page.on('pageerror', error => errors.push(error.name));
  page.on('request', request => {
    const { origin, pathname, protocol } = new URL(request.url());
    if (['http:', 'https:'].includes(protocol) && origin !== site && origin !== api) errors.push('unexpected_origin');
    if (origin !== api) return;
    const action = request.method();
    if (action === 'PUT') recordChunk(pathname, 'attempts');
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
      if (method === 'PUT') recordChunk(pathname, 'acknowledged');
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
    const guides = await browserGuides(page, site, api);
    assert.equal(await guides.state(), 'login');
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
    assert.equal(await guides.state(), 'ready');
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
    console.log('PASS 2/7  real registration, logout, Passkey login, project creation and versioned download');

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
    step = 'frontend guides after reload';
    assert.equal(await guides.research(await $('projects').inputValue()), true);
    await guides.close();
    console.log('PASS published guides, active cross-origin session and source-linked Markdown export');
    console.log('PASS 3/7  document upload, parsing, source and original bytes, 67% to 24%, annotations, search, reload');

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
    await runAction('refreshWorkflow');
    assert.equal(await read('job'), '工作流 cancelled');
    assert.equal(await read('publication'), '');
    await expect($('approveWorkflow')).toBeDisabled();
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
    console.log('PASS 4/7  CSV Agent, reviewed report, workflow cancellation, reviewed publication, both artifact downloads');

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
    console.log('PASS 5/7  isolated model, refusal, structured failure, grant, SSE, citation, revocation and personal history');

    step = 'resumable transfer';
    const chunk = JSON.parse(await $('capabilities').textContent()).uploads.chunk_bytes;
    assert(Number.isInteger(chunk) && chunk > 0 && chunk <= 16 * 1024 * 1024);

    // Pause the second PUT before delivery, then repeat with only its response
    // withheld. Continuing a cancelled request races Chromium's cancellation:
    // the service can commit bytes without the page ever observing the 200.
    for (const lostReceipt of [false, true]) {
      transfer = { lostReceipt, attempts: [], acknowledged: [] };
      const bytes = Buffer.alloc(chunk + (lostReceipt ? 8192 : 4096), 32);
      sample.copy(bytes);
      bytes[bytes.length - 1] = 10;
      const file = { name: lostReceipt ? 'unacknowledged.md' : 'multichunk.md', mimeType: 'text/markdown', buffer: bytes };
      await $('file').setInputFiles(file);
      const urlPattern = api + '/api/v1/uploads/*/chunks/1';
      let held;
      const capture = ({ requestId, request, responseStatusCode }) => {
        if (request.method === 'PUT') held = { requestId, responseStatusCode };
        else void session.send('Fetch.continueRequest', { requestId }).catch(() => errors.push('preflight_failed'));
      };
      session.on('Fetch.requestPaused', capture);
      await session.send('Fetch.enable', { patterns: ['Request', 'Response'].map(requestStage =>
        ({ urlPattern, resourceType: 'Fetch', requestStage })) });
      try {
        step = 'pause/first-chunk';
        await click('upload');
        await expect($('transfer')).toContainText('分片 1 / 2', { timeout: 60_000 });
        await expect.poll(() => Boolean(held)).toBe(true);
        if (lostReceipt) {
          step = 'pause/withhold-receipt';
          await session.send('Fetch.continueRequest', { requestId: held.requestId });
          await expect.poll(() => held.responseStatusCode).toBe(200);
        }
        step = 'pause/local-progress';
        await click('stop');
        await settled('stopped');
        assert.match(await read('transfer'), /paused/);
        assert.equal(await $('checked').evaluate(element => element.value), 1);
        assert.equal(Math.round(await $('received').evaluate(element => element.value) * bytes.length), chunk);
        assert.deepEqual(transfer.acknowledged, [0]);
        // Never forward the intercepted request after Stop, even if the page
        // has already invalidated its interception ID by aborting fetch.
        step = 'pause/abort-held-transfer';
        await session.send('Fetch.failRequest', { requestId: held.requestId, errorReason: 'Aborted' })
          .catch(error => { if (!error.message.includes('Invalid InterceptionId')) throw error; });
        await page.reload();
      } finally {
        session.off('Fetch.requestPaused', capture);
        await session.send('Fetch.disable');
      }

      await expect($('status')).toHaveAttribute('data-state', 'done');
      const [listing] = await Promise.all([
        page.waitForResponse(r => r.url() === api + '/api/v1/uploads' && r.request().method() === 'GET'),
        runAction('useProject'),
      ]);
      step = 'resume/restored-session';
      await expect($('pending')).toContainText(file.name);
      const key = await $('pending').inputValue();
      const restored = (await listing.json()).items.find(item => item.id === key);
      assert.equal(restored?.status, 'uploading');
      // Keep failure diagnostics numeric even for a malformed response.
      assert(Array.isArray(restored.received_chunks) && restored.received_chunks.every(Number.isSafeInteger));
      assert(Number.isSafeInteger(restored.received_bytes));
      transfer.restored = restored.received_chunks;
      transfer.restoredBytes = restored.received_bytes;
      assert.deepEqual(transfer.restored, lostReceipt ? [0, 1] : [0]);
      assert.equal(transfer.restoredBytes, lostReceipt ? bytes.length : chunk);
      const before = transfer.attempts.length;
      await $('file').setInputFiles(file);
      await runAction('resume');
      step = 'resume/local-check';
      transfer.checked = await $('checked').evaluate(element => element.value);
      assert.equal(transfer.checked, 1);
      step = 'resume/received-bytes';
      transfer.received = await $('received').evaluate(element => element.value);
      assert.equal(transfer.received, 1);
      step = 'resume/chunk-receipts';
      assert.deepEqual(transfer.acknowledged, lostReceipt ? [0] : [0, 1]);
      step = 'resume/missing-only';
      transfer.retried = transfer.attempts.slice(before);
      assert.deepEqual(transfer.retried, lostReceipt ? [] : [1]);
      step = 'resume/parse';
      assert.match(await read('parse'), /succeeded/);
      const downloaded = await save('original');
      step = 'resume/download';
      assert(downloaded.equals(bytes));
      assert.deepEqual(errors, []);
      console.log('Verified resume', transfer);
    }
    transfer = undefined;
    console.log('PASS 6/7  missing chunk and lost receipt, reload, resume, parsing and byte-for-byte downloads');
    step = 'optional personal memory';
    await page.goto(site + '/memory.html');
    await expect($('panel')).toBeVisible();
    await expect($('summary')).toContainText('已暂停');
    await checkWidth();
    const approve = async id => {
      page.once('dialog', dialog => dialog.accept());
      await click(id);
    };
    await approve('switch');
    await expect($('summary')).toContainText('使用中');
    const first = 'I prefer a graphite diagram for each lab procedure.';
    const next = 'I prefer a cobalt diagram for each lab procedure.';
    await $('draft').fill(first);
    await click('save');
    await expect($('content')).toHaveValue(first);
    await expect($('source')).toContainText('pending');
    await $('query').fill('diagram');
    await click('preview');
    await expect($('status')).toContainText('命中 0 条');
    await approve('confirm');
    await expect($('source')).toContainText('confirmed');
    await click('preview');
    await expect($('hits')).toContainText(first);
    await $('content').fill(next);
    await click('edit');
    await expect($('status')).toContainText('更正已保存');
    await page.reload();
    await expect($('content')).toHaveValue(next);
    await checkWidth();
    const streamsBefore = streaming;
    await click('organize');
    await expect($('job')).toContainText('succeeded', { timeout: 30_000 });
    assert(streaming > streamsBefore);
    await approve('forget');
    await expect($('details')).toBeHidden();
    await $('query').fill('diagram');
    await click('preview');
    await expect($('status')).toContainText('命中 0 条');
    await click('signOut');
    await expect($('panel')).toBeHidden();
    await expect($('identity')).toBeEmpty();
    await expect($('signIn')).toBeVisible();
    await click('signIn');
    await expect($('summary')).toContainText('使用中');
    await expect($('details')).toBeHidden();
    // Use a real server expiry and read it back before checking the controls.
    const expired = await page.evaluate(async api => {
      const { createFeraeClient } = await import('/sdk/browser.js');
      const client = createFeraeClient({ baseUrl: api, credentials: 'include' });
      await client.auth.me();
      const row = await client.memory.create({
        content: 'Include a scale on the example chart.', category: 'preference',
        expires_at: new Date(Date.now() + 2500).toISOString(), confirmed: true,
      });
      const end = Date.now() + 8000;
      while (Date.now() < end) {
        if ((await client.memory.get(row.id)).expired) return true;
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      return false;
    }, api);
    assert.equal(expired, true);
    await page.reload();
    await expect($('source')).toContainText('已过期');
    await expect($('edit')).toBeDisabled();
    await expect($('content')).toHaveJSProperty('readOnly', true);
    await approve('forget');
    await expect($('details')).toBeHidden();
    await click('switch');
    await expect($('summary')).toContainText('已暂停');
    assert.deepEqual({ sentKeys, grants, revocations }, { sentKeys: 1, grants: 1, revocations: 1 });
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(async () => localStorage.length + sessionStorage.length + (await indexedDB.databases()).length), 0);
    console.log('PASS 7/7  opt-in, review, preview, edit, reload, maintenance SSE, erase, logout and pause');
  } catch (error) {
    // The account, raw error bodies, prompt contents and form values are private.
    const code = (await read('status').catch(() => '')).match(/^(?:\d{3} · )?[a-zA-Z_]+/)?.[0];
    const line = error.stack?.match(/test-browser-examples\.mjs:(\d+)/)?.[1];
    console.error('Failed step', step, 'line', line, error.name, code ?? '', transfer ?? '', 'Recent API routes', requests.slice(-8),
      'Browser error names', errors);
    throw new Error('Browser acceptance failed at ' + step);
  } finally {
    stop.signal.removeEventListener('abort', interrupted);
  }
}
