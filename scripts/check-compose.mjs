#!/usr/bin/env node
// Render Compose with no daemon and no operator .env. Never create resources.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
function render(overlays = [], profiles = [], extra = {}) {
  const config = JSON.parse(execFileSync('docker', [
    'compose', '--project-directory', cwd, '--env-file', '/dev/null', '-f', 'compose.yaml',
    ...overlays.flatMap(name => ['-f', 'deploy/compose.' + name + '.yaml']),
    ...profiles.flatMap(name => ['--profile', name]), 'config', '--format', 'json',
  ], {
    cwd, encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_DISABLE_ENV_FILE: '1',
      PUBLIC_ORIGIN: 'https://reader.example.org', PUBLIC_HOSTNAME: 'reader.example.org',
      WEBAUTHN_RP_ID: 'reader.example.org', ...extra,
    },
  }));
  const { services, networks } = config;
  // Deployed volume and secret paths must stay stable across the brand change.
  const project = extra.COMPOSE_PROJECT_NAME ?? 'vibe-reading';
  const database = extra.FERAE_POSTGRES_DB ?? 'vibe';
  assert.equal(config.name, project);
  assert.equal(services.app.environment.DATABASE_NAME, database);
  assert.equal(services.app.environment.DATABASE_USER, database);
  assert.equal(services.db.environment.POSTGRES_USER, database);
  assert.equal(services.db.environment.POSTGRES_DB, database);
  if (services.backup) {
    assert.equal(services.backup.environment.PGDATABASE, database);
    assert.equal(services.backup.environment.PGUSER, database);
  }
  for (const name of ['app_data', 'postgres_data'])
    assert.equal(config.volumes[name].name, project + '_' + name);
  assert.deepEqual(Object.keys(services.db.networks), ['backend']);
  assert.ok(!services.db.ports?.length);
  assert.equal(services.app.ports[0].host_ip, '127.0.0.1');
  for (const service of Object.values(services)) {
    assert(!service.privileged);
    assert(!JSON.stringify(service).includes('docker.sock'));
  }
  for (const service of [services.app, services.worker, services.compiler, services.pdf].filter(Boolean)) {
    assert.equal(service.read_only, true);
    assert.deepEqual(service.cap_drop, ['ALL']);
    assert.ok(service.security_opt.includes('no-new-privileges:true'));
    assert.equal(service.user, '1000:1000');
  }
  const { app, worker } = services;
  if (profiles.includes('worker')) {
    assert.deepEqual(worker.environment, { ...app.environment, HOST: '127.0.0.1', RUN_WORKER: 'true' });
    assert.equal(app.environment.RUN_WORKER, 'false');
    assert.equal(worker.image, app.image);
    assert.equal(worker.pull_policy, 'never');
    assert(!worker.ports?.length);
    for (const field of ['volumes', 'secrets', 'networks', 'tmpfs', 'depends_on', 'group_add'])
      assert.deepEqual(worker[field], app[field], field);
  } else {
    assert.ok(!worker);
    assert.equal(app.environment.RUN_WORKER, 'true');
  }
  for (const name of ['pdf', 'compiler']) {
    if (!services[name]) continue;
    const network = name + '_internal';
    assert.deepEqual(Object.keys(services[name].networks), [network]);
    assert.equal(networks[network].internal, true);
    const members = Object.keys(services).filter(key => network in services[key].networks);
    assert.deepEqual(members.sort(), [name, 'app', ...(worker ? ['worker'] : [])].sort());
    assert(!services[name].ports?.length);
  }
  console.log('Validated', overlays.join('+') || 'base', profiles.join('+') || 'default');
  return services;
}

assert.deepEqual(Object.keys(render()).sort(), ['app', 'db']);
render([], ['backup'], { COMPOSE_PROJECT_NAME: 'ferae', FERAE_POSTGRES_DB: 'ferae' });
render([], ['backup'], { COMPOSE_PROJECT_NAME: 'my-existing-library' });
const local = render([], ['pdf', 'https', 'backup', 'latex', 'ollama'], { PDF_SERVICE_URL: 'http://pdf:8082' });
assert.equal(local.pdf.image, 'ferae-pdf:local');
assert.equal(local.pdf.build.dockerfile, 'deploy/pdf/Dockerfile.legacy');
assert.equal(local.backup.volumes.find(m => m.target === '/app/data').read_only, true);
const split = { RUN_WORKER: 'false' };
render([], ['worker', 'latex', 'backup'], split);

// Existing deployments can move one setting at a time. Validate the actual
// interpolation, including an explicit empty list overriding an old value.
const choices = {
  BEAM_ENABLED: ['true', 'false'], AGENT_CONCURRENCY: ['2', '3'],
  DISABLED_DOMAIN_PACKAGES: ['meter', ''], DISABLED_WORKFLOW_TOOLS: ['solver', 'plot'],
  PROCESSING_SLOTS: ['2', '3'], PROCESSING_POLICY: ['auto', 'configured'],
  BATCH_SLOTS: ['auto', '2'], BATCH_MAX_SLOTS: ['2', '3'], LOCAL_RESULT_CACHE_MB: ['64', '128'],
  TEXT_PROCESSOR: ['rust', 'legacy'], STRUCTURE_PROCESSOR: ['rust', 'legacy'],
  FILE_PROCESSOR: ['rust', 'legacy'], EPUB_PROCESSOR: ['rust', 'legacy'], PDF_TEXT_PROCESSOR: ['rust', 'legacy'],
};
const prefixed = (prefix, index) => Object.fromEntries(
  Object.entries(choices).map(([key, pair]) => [prefix + key, pair[index]]));
for (const index of [0, 1]) {
  const { app } = render([], ['worker'], {
    ...split, ...prefixed('VIBE_', 0), VIBE_REVISION: 'a'.repeat(40),
    ...(index === 1 ? { ...prefixed('FERAE_', 1), FERAE_REVISION: 'b'.repeat(40) } : {}),
  });
  for (const [key, expected] of Object.entries(prefixed('FERAE_', index)))
    assert.equal(app.environment[key], expected, key);
  assert.equal(app.build.args.FERAE_REVISION, (index ? 'b' : 'a').repeat(40));
  assert.equal(app.build.args.FERAE_BEAM_ENABLED, app.environment.FERAE_BEAM_ENABLED);
  assert.equal(app.environment.DATABASE_NAME, 'vibe');
  assert.equal(app.environment.DATABASE_USER, 'vibe');
  assert.equal(app.environment.MASTER_KEY_FILE, '/run/secrets/master_key');
}
for (const profile of ['full', 'modular']) {
  const stack = render(['pdf-' + profile], ['worker', ...(profile === 'full' ? [] : ['pdf'])], split);
  assert.equal(stack.pdf.image, 'ferae-pdf:rust');
  assert.equal(stack.pdf.build.dockerfile, 'deploy/pdf/Dockerfile');
  assert.equal(stack.worker.environment.PDF_SERVICE_URL, 'http://pdf:8082');
}
const external = render(['pdf-external'], ['worker'], { ...split, PDF_SERVICE_URL: 'http://private-pdf:8082' });
assert.equal(external.worker.environment.PDF_SERVICE_URL, 'http://private-pdf:8082');
assert(!external.pdf);
const mounted = render(['execution', 'plugin-catalog', 'pdf-full'], ['worker', 'latex'], {
  ...split, FERAE_EXECUTION_GID: '1515', FERAE_PLUGIN_CATALOG_DIR: '/srv/approved-catalog',
});
for (const target of ['/run/ferae-execution', '/opt/ferae-plugin-catalog'])
  assert.equal(mounted.worker.volumes.find(m => m.target === target).read_only, true);
assert.deepEqual(mounted.worker.group_add, ['1515']);
assert.equal(mounted.worker.volumes.find(m => m.target === '/opt/ferae-plugin-catalog').source, '/srv/approved-catalog');
assert.equal(mounted.worker.environment.FERAE_EXECUTION_SOCKET, '/run/ferae-execution/service.sock');

for (const current of [false, true]) {
  const legacy = render(['execution', 'plugin-catalog'], [], {
    VIBE_EXECUTION_GID: '1414', VIBE_PLUGIN_CATALOG_DIR: '/srv/previous',
    ...(current ? { FERAE_EXECUTION_GID: '1717', FERAE_PLUGIN_CATALOG_DIR: '/srv/current' } : {}),
  });
  assert.deepEqual(legacy.app.group_add, [current ? '1717' : '1414']);
  assert.equal(legacy.app.volumes.find(m => m.target === '/opt/ferae-plugin-catalog').source, current ? '/srv/current' : '/srv/previous');
}

// Compose normalizes a blank bind source to the checkout. A missing path must
// fail closed, including when a deployment tool renders empty variables.
for (const options of [{}, { FERAE_EXECUTION_DIR: '', FERAE_PLUGIN_CATALOG_DIR: '', FERAE_EXECUTION_GID: '' }]) {
  const { app } = render(['execution', 'plugin-catalog'], [], options);
  assert.deepEqual(app.group_add, ['ferae-missing-execution-gid']);
  const catalog = app.volumes.find(m => m.target === '/opt/ferae-plugin-catalog');
  assert.equal(catalog.source, '/dev/null/ferae-missing-plugin-catalog');
  assert(!catalog.bind.create_host_path);
  assert.equal(app.volumes.find(m => m.target === '/run/ferae-execution').source, '/run/vibe-execution');
}

for (const root of ['', '/srv/static/frontend']) {
  const client = render(['client'], ['https', 'worker'], { ...split, FERAE_CLIENT_ROOT: root });
  const mounts = client.caddy.volumes;
  const page = mounts.find(volume => volume.target === '/srv/client');
  assert.equal(page.source, root || '/srv/ferae-client/public');
  const config = mounts.filter(volume => volume.target === '/etc/caddy/Caddyfile');
  assert.equal(config.length, 1);
  assert(config[0].source.endsWith('/deploy/Caddyfile.client'));
  for (const mount of [page, config[0]]) {
    assert(mount.read_only && !mount.bind.create_host_path);
    for (const service of [client.app, client.worker])
      assert(!service.volumes.some(volume => volume.source === mount.source));
  }
}
