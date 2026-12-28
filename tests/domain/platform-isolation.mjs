// Build sdk/client and sdk/extension-host before node --test tests/domain/platform-isolation.mjs.
// The actual browser boundary and production bundle run without any project
// data. Identity, status, verified saves and a corrupted read are test fixtures.
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
async function consumer(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'ferae-extension-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'package.json'), '{"private":true,"type":"module"}');
  const tarballs = [];
  for (const name of ['client', 'extension-host']) {
    const directory = new URL('../../sdk/' + name + '/', import.meta.url);
    const { stdout } = await run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', cwd], { cwd: directory });
    const [pkg] = JSON.parse(stdout);
    assert.equal(pkg.name, '@ferae/' + name);
    for (const file of ['dist/index.js', 'dist/index.d.ts']) {
      assert.ok(pkg.files.some(item => item.path === file), 'Build sdk/' + name + ' before testing');
    }
    tarballs.push('./' + pkg.filename);
  }
  await run('npm', ['install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs], { cwd });
  await copyFile(new URL('./platform-isolation-entry.ts', import.meta.url), join(cwd, 'app.ts'));
  // Compile the public examples as a user would, against installed declarations.
  const guides = [
    new URL('../../docs/frontend/sdk.md', import.meta.url),
    new URL('../../docs/frontend/authentication.md', import.meta.url),
    new URL('../../docs/frontend/vault-and-credentials.md', import.meta.url),
    new URL('../../docs/frontend/extension-host.md', import.meta.url),
    join(cwd, 'node_modules/@ferae/extension-host/README.md'),
  ];
  const files = ['app.ts'];
  for (const [index, guide] of guides.entries()) {
    const text = await readFile(guide, 'utf8');
    const examples = Array.from(text.matchAll(/```ts\n([\s\S]*?)```/g), match => match[1]);
    assert.ok(examples.length, 'Expected TypeScript examples in ' + guide);
    const file = 'guide-' + index + '.ts';
    await writeFile(join(cwd, file), examples.join('\n'));
    files.push(file);
  }
  await writeFile(join(cwd, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2023', module: 'NodeNext', strict: true, noEmit: true, types: [],
      lib: ['ES2023', 'DOM', 'DOM.Iterable', 'DOM.AsyncIterable'],
    },
    files,
  }));
  const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
  try {
    await run(process.execPath, [compiler, '-p', cwd, '--pretty', 'false'], { cwd });
  } catch (error) {
    throw new Error(error.stdout || error.stderr || error.message, { cause: error });
  }
  const bundle = await build({
    absWorkingDir: cwd, entryPoints: ['app.ts'], bundle: true, format: 'iife', globalName: 'Bridge',
    write: false, minify: true, target: 'es2023', platform: 'browser',
  });
  assert.equal(bundle.outputFiles.length, 1);
  return bundle.outputFiles[0].text;
}

test('opaque plugin worker cannot use ambient credentials, network, HTML or arbitrary version IDs', async t => {
  const js = await consumer(t);
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    (!existsSync(chromium.executablePath()) && existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 920, height: 700 } });
  const token = randomUUID();
  const user = { id: randomUUID(), workspace_id: randomUUID(), name: 'Fixture', role: 'owner' };
  const host = { project: randomUUID(), installationId: randomUUID(), grantRevision: 3, canWrite: true };
  const origin = 'http://127.0.0.1:38505';
  const base = origin + '/api/v1/projects/' + host.project + '/plugins/' + host.installationId + '/frontend';
  const identity = { id: host.installationId, package_id: randomUUID(), grant_revision: 3 };
  const unknown = randomUUID();
  const authorized = { id: randomUUID(), artifact_id: randomUUID(), project_id: host.project, sealed_at: new Date().toISOString(),
    byte_size: 3, kind: 'csv', sha256: createHash('sha256').update('a,b').digest('hex') };
  const source = `
    Ferae.ready.then(async context => {
      const report = {
        sameApi: Ferae === Vibe && Object.isFrozen(Ferae),
        origin, window: typeof window, document: typeof document, parent: typeof parent,
        localStorage: typeof localStorage, context: Object.keys(context).sort(),
      };
      try { await fetch('https://isolation.invalid/read'); } catch { report.fetch = 'blocked'; }
      try { await fetch('${origin}/api/v1/auth/me', { credentials: 'include' }); } catch { report.host = 'blocked'; }
      try { await caches.open('host-cache'); } catch { report.cache = 'blocked'; }
      try { indexedDB.open('plugin-data'); } catch { report.indexedDB = 'blocked'; }
      await new Promise(resolve => {
        try {
          const socket = new WebSocket('ws://127.0.0.1:38505/forbidden');
          socket.onerror = () => { report.socket = 'blocked'; resolve(); };
          socket.onopen = () => { report.socket = 'connected'; socket.close(); resolve(); };
        } catch { report.socket = 'blocked'; resolve(); }
      });
      try { importScripts('https://isolation.invalid/load'); } catch { report.import = 'blocked'; }
      try { await Ferae.read('${unknown}'); } catch (e) { report.read = e.code; }
      try { await Ferae.task('${unknown}'); } catch (e) { report.task = e.code; }
      try { await Ferae.pick(); } catch (e) { report.pick = e.code; }
      try { await Ferae.markDraftChanged({ id: 'forged', fields: {} }); } catch (e) { report.mark = e.code; }
      Ferae.render([
        { type: 'code', text: JSON.stringify(report) },
        { type: 'text', text: '<img src="https://isolation.invalid/image">' },
        { type: 'button', id:'check', label:'check' },
        { type: 'button', id:'request', label:'request' },
        { type: 'button', id:'verify', label:'verify' },
        { type: 'button', id:'table', label:'table' },
        { type: 'button', id:'malformed', label:'malformed' },
        ...['flood','oversized','transfer','aggregate','form','draft','forge','defer','reuse','slow'].map(id => ({ type:'button', id, label:id })),
      ]);
      Ferae.onContext(c => { Ferae.render([{ type: 'status', text: c.theme + ' ' + c.locale + ' ' + c.width }]); });
      const editor = (value, status = '') => Ferae.render([
        {type:'textarea',id:'body',label:'editor',value},
        {type:'button',id:'literal',label:'literal'},
        {type:'button',id:'transform',label:'transform'},
        {type:'button',id:'metadata',label:'metadata'},
        {type:'status',text:status},
      ]);
      let deferred;
      Ferae.onAction(async action => {
        const { id, fields } = action;
        if (id === 'defer') deferred = action;
        if (id === 'reuse' || id === 'slow') {
          try {
            if (id === 'slow') await Ferae.pick(['csv']);
            await Ferae.markDraftChanged(id === 'slow' ? action : deferred);
          } catch (error) { Ferae.render([{type:'status',text:error.code}]); }
        }
        if (id === 'metadata') {
          try { await Ferae.markDraftChanged(action); }
          catch (error) { editor(fields.body, error.code); return; }
          const denied = [];
          try { await Ferae.markDraftChanged(action); } catch (error) { denied.push(error.code); }
          try { await Ferae.save({kind:'csv',text:'no second click'}); } catch (error) { denied.push(error.code); }
          try { await Ferae.read('${unknown}'); } catch (error) { denied.push(error.code); }
          editor(fields.body, denied.join(' '));
        }
        if (id === 'check') {
          try { await Ferae.run({kind:'svg',tool:'other',version:'1',environment:'local'}); }
          catch(e) { Ferae.render([{ type:'status', text:e.code }]); }
        }
        if (id === 'request') await Ferae.pick(['csv']);
        if (id === 'verify') {
          const file = await Ferae.pick(['csv']);
          try { await Ferae.read(file.id); }
          catch (error) { Ferae.render([{ type:'status', text:error.code }]); }
        }
        if (id === 'malformed') Ferae.render([{ type:'iframe', src:'https://isolation.invalid/escape' }]);
        if (id === 'flood') for (let i=0; i<80; i++) self.postMessage('{"type":"pong"}');
        if (id === 'oversized') self.postMessage(JSON.stringify({type:'pong',extra:'文'.repeat(1100000)}));
        if (id === 'transfer') self.postMessage('{"type":"pong"}', [new MessageChannel().port1]);
        if (id === 'forge') self.postMessage('{"type":"dirty","value":false}');
        if (id === 'draft') editor('original');
        if (id === 'literal' || id === 'transform') {
          try { await Ferae.save({kind:'csv', text:id === 'literal' ? fields.body : 'transformed output'}); }
          catch (error) { editor(fields.body, error.code); }
        }
        if (id === 'aggregate' || id === 'form') Ferae.render([
          ...['a','b','c'].map(key => ({ type:'textarea', id:key, label:key,
            value:key === 'c' && id === 'form' ? '' : 'a'.repeat(350000) })),
          {type:'button',id:'submit',label:'submit'},
        ]);
        if (id === 'submit') Ferae.render([{type:'status',text:fields.c}]);
        if (id === 'table') {
          const headers = Array.from({ length: 32 }, (_, i) => 'Column ' + (i + 1));
          const rows = Array.from({ length: 99 }, (_, i) => headers.map(() => String(i + 1)));
          rows[98][31] = '📊'.repeat(512);
          Ferae.render([{ type: 'table', headers, rows }]);
        }
      });
    });
  `;
  const sha256 = createHash('sha256').update(source).digest('hex');
  let approved = true;
  let access;
  let tamper = false;
  let wrongReceipt = false;
  const unexpected = [];
  await page.routeWebSocket('**/*', socket => {
    unexpected.push(socket.url());
    return socket.close();
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url === origin + '/') return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="zh-CN"><body><iframe sandbox="allow-scripts"></iframe></body></html>',
    });
    if (url === origin + '/api/v1/auth/me') {
      assert.equal(route.request().headers()['x-csrf-token'], undefined);
      return route.fulfill({ json: { user, csrf_token: token } });
    }
    if (url === base || url.startsWith(base + '/')) {
      assert.equal(route.request().headers()['x-csrf-token'], token);
    }
    if (url === base) return route.fulfill({ json: {
      ...identity, sha256, source: source + (tamper ? ' ' : ''), slug: 'test', version: '1',
      inputs: ['text/csv'], outputs: ['image/svg+xml', 'text/csv'], tools: [],
    } });
    if (url === base + '/status?access=1') return route.fulfill({
      json: { ...identity, sha256, can_write: access, grant_revision: approved ? identity.grant_revision : 4 },
    });
    if (url === base + '/invoke') {
      const call = route.request().postDataJSON();
      if (call.request.op === 'save') {
        assert.deepEqual(Object.keys(call).sort(), ['grant_revision', 'id', 'package_id', 'request', 'sha256']);
        assert.deepEqual(Object.keys(call.request).sort(), ['base_id', 'input_version_ids', 'kind', 'op', 'text']);
        const text = call.request.text;
        const version = { ...authorized, id: randomUUID(), byte_size: Buffer.byteLength(text),
          sha256: wrongReceipt ? '0'.repeat(64) : createHash('sha256').update(text).digest('hex') };
        return route.fulfill({ json: { version } });
      }
      assert.deepEqual(call.request, { op: 'read', version_id: authorized.id });
      return route.fulfill({ json: { version: authorized, text: 'x,y' } });
    }
    unexpected.push(url);
    return route.abort();
  });
  const frame = page.frameLocator('iframe');
  const load = async (canWrite = true) => {
    await page.goto(origin);
    await page.addScriptTag({ content: js });
    await page.evaluate(async host => {
      const client = window.Bridge.createFeraeClient();
      window.closeClient = client.close;
      await client.auth.me();
      document.cookie = 'session=not-for-the-package';
      localStorage.setItem('protected', 'private-storage');
      const iframe = document.querySelector('iframe');
      window.dispose = await window.Bridge.mountExtension(
        client, iframe, { ...host,
          onDirty: flag => { window.dirty = flag; },
          onAccessChange: () => { window.accessChanged = true; },
          onClose: error => { window.closedReason = error; iframe.remove(); },
        },
        prompt => { window.prompting = !!prompt; window.approval = prompt; },
        () => { window.published = (window.published ?? 0) + 1; },
      );
    }, { ...host, canWrite });
    await expect(frame.locator('pre')).toBeVisible();
  };
  await load();
  const report = JSON.parse(await frame.locator('pre').innerText());
  assert.deepEqual(report, {
    sameApi: true,
    origin: 'null', window: 'undefined', document: 'undefined', parent: 'undefined', localStorage: 'undefined',
    context: ['canWrite', 'inputs', 'locale', 'outputs', 'protocol', 'theme', 'tools', 'width'],
    fetch: 'blocked', host: 'blocked', import: 'blocked', cache: 'blocked', indexedDB: 'blocked', socket: 'blocked',
    read: 'version_denied', task: 'run_denied', pick: 'gesture_required', mark: 'gesture_required',
  });
  assert.equal(await frame.locator('img').count(), 0);
  assert.equal(await page.evaluate(() => document.querySelector('iframe').contentDocument), null);
  await frame.getByRole('button', { name: 'check' }).click();
  await expect(frame.getByRole('status')).toHaveText('tool_denied');

  await load();
  await page.evaluate(() => window.closeClient());
  await expect(page.locator('iframe')).toHaveCount(0);
  assert.match(await page.evaluate(() => window.closedReason), /会话/);

  await load();
  await page.evaluate(() => {
    document.documentElement.lang = 'en-US';
    document.documentElement.dataset.mantineColorScheme = 'dark';
    document.querySelector('iframe').style.width = '372px';
  });
  await expect(frame.getByRole('status')).toHaveText('dark en-US 372');

  await load();
  await frame.getByRole('button', { name: 'verify' }).click();
  await page.waitForFunction(() => window.prompting === true);
  await page.evaluate(file => window.approval.select(file), authorized);
  await expect(frame.getByRole('status')).toHaveText('invalid_content');

  // The header and 99 data rows fill all 3200 cells. The last cell uses
  // 1024 UTF-16 code units, even though it needs 2048 UTF-8 bytes.
  await load();
  await frame.getByRole('button', { name: 'table', exact: true }).click();
  await expect(frame.locator('table th')).toHaveCount(32);
  await expect(frame.locator('table td')).toHaveCount(99 * 32);
  await expect(frame.locator('table td').last()).toHaveText('📊'.repeat(512));

  for (const name of ['malformed', 'flood', 'oversized', 'transfer', 'aggregate', 'forge']) {
    await load();
    await frame.getByRole('button', { name, exact: true }).click();
    await expect(page.locator('iframe')).toHaveCount(0);
    assert.match(await page.evaluate(() => window.closedReason), /隔离环境/);
  }

  // A user's oversized form must remain editable, without sending a partial
  // action to the package. A malformed package render instead closes the frame.
  await load();
  await frame.getByRole('button', { name: 'form', exact: true }).click();
  const field = frame.getByLabel('c', { exact: true });
  const submit = frame.getByRole('button', { name: 'submit' });
  await field.fill('文'.repeat(120000));
  await submit.click();
  await expect(frame.getByRole('alert')).toContainText('1 MiB');
  assert.equal(await field.evaluate(el => el.value.length), 120000);
  await frame.getByLabel('a', { exact: true }).fill('');
  await frame.getByLabel('b', { exact: true }).fill('');
  await field.fill('文'.repeat(180000));
  await submit.click();
  await expect(frame.getByRole('alert')).toContainText('512 KiB');
  assert.equal(await field.evaluate(el => el.value.length), 180000);
  await field.fill('recovered');
  await submit.click();
  await expect(frame.getByRole('status')).toHaveText('recovered');

  await load();
  await frame.getByRole('button', { name: 'draft' }).click();
  const editor = frame.getByLabel('editor');
  const dirty = value => page.waitForFunction(expected => window.dirty === expected, value);
  const save = async (mode, needsConfirmation = mode === 'transform') => {
    await frame.getByRole('button', { name: mode }).click();
    await page.waitForFunction(() => window.prompting === true);
    assert.equal(await page.evaluate(() => window.approval.confirmDraft), needsConfirmation);
  };
  const confirm = async (count, transformed = false) => {
    await page.evaluate(flag => window.approval.confirm(flag), transformed);
    await page.waitForFunction(expected => window.published === expected, count);
  };
  await editor.fill('draft one');
  await dirty(true);
  await editor.fill('original');
  await dirty(false);
  await editor.fill('draft two');
  await dirty(true);
  await save('transform');
  await confirm(1);
  await dirty(true);
  await save('literal');
  await editor.fill('edited while the host was reviewing');
  await confirm(2);
  await dirty(true);
  await save('literal');
  await confirm(3);
  await dirty(false);
  await editor.fill('third draft');
  await dirty(true);
  await save('transform');
  await confirm(4, true);
  await dirty(false);

  // A package can request a warning only from a real, current, writable
  // action. It cannot transfer the gesture or spend it again on a mutation.
  const button = name => frame.getByRole('button', { name, exact: true });
  await load(false);
  await button('draft').click();
  await button('metadata').click();
  await expect(frame.getByRole('status')).toHaveText('read_only');
  assert.equal(await page.evaluate(() => !!window.dirty), false);
  await load();
  await button('defer').click();
  await button('reuse').click();
  await expect(frame.getByRole('status')).toHaveText('gesture_required');
  assert.equal(await page.evaluate(() => !!window.dirty), false);

  await load();
  await button('draft').click();
  await button('metadata').click();
  await expect(frame.getByRole('status')).toHaveText('gesture_required gesture_required version_denied');
  await dirty(true);
  assert.equal(await page.evaluate(() => !!window.prompting || !!window.published), false);
  await editor.fill('typing');
  await editor.fill('original');
  await dirty(true);
  await save('literal', true);
  await page.evaluate(() => window.approval.reject());
  await expect(frame.getByRole('status')).toHaveText('user_denied');
  await dirty(true);
  await save('literal', true);
  wrongReceipt = true;
  await page.evaluate(() => window.approval.confirm(true));
  await expect(frame.getByRole('status')).toHaveText('invalid_content');
  assert.equal(await page.evaluate(() => !!window.published), false);
  await dirty(true);
  wrongReceipt = false;
  await save('literal', true);
  await confirm(1); // The version is saved without attesting to the whole draft.
  await dirty(true);
  await save('literal', true);
  await editor.fill('another edit during review');
  await confirm(2, true);
  await dirty(true);
  await save('literal', true);
  await confirm(3, true);
  await dirty(false);

  // Let a real picker outlive its original activation. A long review may
  // still return the selected file, but cannot reactivate a stale gesture.
  await page.clock.install();
  await load();
  await button('slow').click();
  await page.waitForFunction(() => window.prompting === true);
  await page.clock.fastForward(121_000);
  await page.evaluate(file => window.approval.select(file), authorized);
  await expect(frame.getByRole('status')).toHaveText('gesture_required');
  assert.equal(await page.evaluate(() => !!window.dirty), false);

  await load();
  await frame.getByRole('button', { name: 'request' }).click();
  await page.waitForFunction(() => window.prompting === true);
  approved = false;
  await expect(page.locator('iframe')).toHaveCount(0);
  assert.match(await page.evaluate(() => window.closedReason), /授权/);
  assert.equal(await page.evaluate(() => Boolean(window.published)), false);

  approved = true;
  await load();
  access = false;
  await expect(page.locator('iframe')).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.accessChanged), true);
  assert.match(await page.evaluate(() => window.closedReason), /编辑权限/);
  assert.equal(await page.evaluate(() => Boolean(window.published)), false);

  tamper = true;
  await assert.rejects(load(), /资源校验失败/);
  assert.deepEqual(unexpected, []);
});
