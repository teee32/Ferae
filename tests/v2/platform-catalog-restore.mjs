// Opt-in real Compose rehearsal. Only the randomly named project generated
// here is eligible for restore. The browser session never leaves memory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createCatalog } from './platform-marketplace-catalog.mjs';

const root = process.cwd();
const digest = data => createHash('sha256').update(data).digest('hex');
const port = Number(process.env.VIBE_TEST_CATALOG_PORT);
const origin = 'http://localhost:' + port;

test('a real backup and restore keeps installed studios, their locked sources and the read-only catalog', async t => {
  assert.equal(process.env.VIBE_TEST_CATALOG_RESTORE, '1', 'explicit disposable Compose test required');
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  const image = process.env.FERAE_TEST_CATALOG_IMAGE || process.env.VIBE_TEST_CATALOG_IMAGE || 'ferae:local';
  assert.match(image, /^[a-z0-9][a-z0-9._-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/);
  const project = 'vr-catalog-' + randomUUID();
  await mkdir(join(root, 'work'), { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(join(root, 'work', 'catalog-restore-'));
  const envFile = join(folder, '.env');
  const base = join(folder, 'compose.yaml');
  const overlay = join(root, 'deploy', 'compose.plugin-catalog.yaml');
  const catalog = join(folder, 'catalog');
  const secrets = join(folder, 'secrets');
  const snapshot = join(folder, 'snapshot');
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST,
    COMPOSE_PROJECT_NAME: project, VIBE_SECRETS_DIR: secrets, VIBE_ENV_FILE: envFile,
    VIBE_BACKUP_DIR: join(folder, 'unused'), VIBE_COMPOSE_FILE: base, VIBE_COMPOSE_OVERRIDE_FILE: overlay,
    PLUGINS_ENABLED: 'true', VIBE_PLUGIN_CATALOG_DIR: catalog,
  };

  function run(cmd, args, options = {}) {
    const result = spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', ...options });
    assert.equal(result.status, 0, cmd + ' ' + args[0] + ' ' + result.stderr?.slice(-1000));
    return result.stdout.trim();
  }
  const compose = (...args) => run('docker', ['compose', '--project-directory', root,
    '--env-file', envFile, '-f', base, '-f', overlay, ...args]);
  const script = (name, ...args) => run(process.execPath, ['scripts/' + name + '.mjs', ...args]);
  const appId = () => compose('ps', '--status', 'running', '-q', 'app');
  const checkMount = () => {
    const mount = JSON.parse(run('docker', ['inspect', '--format', '{{json .Mounts}}', appId()]))
      .find(row => row.Destination === '/opt/vibe-plugin-catalog');
    assert.ok(mount && mount.RW === false);
    assert.equal(mount.Source, catalog);
  };
  let started = false, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      if (started) compose('down', '--volumes');
      await rm(folder, { recursive: true, force: true });
    }
  });

  const spec = await readFile(join(root, 'compose.yaml'), 'utf8');
  assert.equal(spec.split('image: ferae:local').length, 2);
  await writeFile(base, spec.replace('image: ferae:local', 'image: ' + image), { flag: 'wx' });
  script('init-deploy', '--origin', origin);
  const file = await createCatalog(catalog);
  const sources = JSON.parse(await readFile(file, 'utf8')).sources;
  // The rootless daemon may map the app's UID to a different host UID.
  // These files only contain public test data. The parent remains private.
  for (const row of sources) await chmod(join(catalog, row.path), 0o444);
  await chmod(file, 0o444);
  await chmod(catalog, 0o755);
  run('docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
  const cfg = JSON.parse(compose('config', '--format', 'json'));
  assert.equal(cfg.name, project);
  assert.equal(cfg.services.app.image, image);
  for (const key of ['app_data', 'postgres_data']) {
    assert.equal(cfg.volumes[key].name, project + '_' + key);
    assert.ok(!cfg.volumes[key].external);
  }
  assert.equal(compose('ps', '--all', '-q'), '');
  started = true;
  compose('up', '--no-build', '--pull', 'never', '-d', '--wait', 'app');
  const first = appId();
  assert.ok(first);
  checkMount();
  browser = await chromium.launch();
  const page = await browser.newPage({ baseURL: origin });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await page.goto('/');
  await page.getByLabel(/^你的名字/).fill('Catalog fixture');
  await page.getByLabel(/^初始化令牌/).fill((await readFile(join(secrets, 'bootstrap_token'), 'utf8')).trim());
  await page.getByRole('button', { name: '创建通行密钥并加入', exact: true }).click();
  await expect(page.getByRole('heading', { name: /继续你的研究/ }).first()).toBeVisible({ timeout: 15000 });
  const session = (await page.context().cookies(origin)).find(c => c.name === 'vibe_session')?.value;
  assert.ok(session);
  function cli(args, body) {
    const text = run(process.execPath, ['--import', 'tsx', 'domain-sdk/plugin-cli.ts', ...args], {
      env: { PATH: process.env.PATH, VIBE_SESSION: session, VIBE_ORIGIN: origin },
      input: body && JSON.stringify(body),
    });
    assert.ok(!text.includes(session));
    return JSON.parse(text);
  }
  const list = cli(['catalog']);
  const picked = list.items.find(row => row.id === 'csv');
  assert.equal(picked.sha256, digest(await readFile(join(catalog, 'csv.zip'))));
  const pkg = cli(['preview'], picked);
  const install = cli(['stage', pkg.id]);
  const grant = cli(['grant', install.id], { version: install.version, skills: [], domain: true,
    frontend: { sha256: pkg.files.find(f => f.path === 'ui/main.js').sha256, tools: ['plot_csv'] } });
  const active = cli(['enable', install.id, String(grant.version), grant.catalog_digest]);
  assert.equal(active.state, 'enabled');
  const projectReply = await page.request.post('/api/v1/projects', {
    headers: { origin }, data: { title: 'After restore', visibility: 'private' },
  });
  assert.equal(projectReply.status(), 201);
  const frontend = '/api/v1/projects/' + (await projectReply.json()).id + '/plugins/' + active.id + '/frontend';
  const original = await (await page.request.get(frontend)).json();
  assert.equal(digest(original.source), original.sha256);
  script('backup', snapshot);
  assert.ok(script('restore', snapshot, '--check').includes(overlay));
  assert.equal(cli(['disable', active.id, String(active.version)]).state, 'disabled');
  script('restore', snapshot, '--confirm-restore');
  assert.ok(appId() && appId() !== first);
  checkMount();
  assert.deepEqual(cli(['catalog']), list);
  assert.equal(cli(['preview'], picked).id, pkg.id);
  assert.equal(cli(['show', active.id]).state, 'enabled');
  const restored = await (await page.request.get(frontend)).json();
  assert.deepEqual(restored, original);
  t.diagnostic('Fresh app container, original project and session, identical Worker and catalog, retained source lock');
});
