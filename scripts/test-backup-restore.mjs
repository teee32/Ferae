#!/usr/bin/env node
// Exercise only a new local Compose project. A developer's .env, override,
// project name and deployment paths must never select this test's volumes.
import { spawnSync } from 'node:child_process';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';

const args = process.argv.slice(2);
assert.ok(args.every(flag => ['--core-only', '--no-compiler', '--worker', '--upgrade'].includes(flag)), 'Usage: node scripts/test-backup-restore.mjs [--core-only | --no-compiler] [--worker] [--upgrade]');
const split = args.includes('--worker');
const upgrade = args.includes('--upgrade');
const dbName = upgrade ? 'vibe' : 'ferae';
const online = !args.includes('--core-only'), compiler = online && !args.includes('--no-compiler');
const root = fileURLToPath(new URL('../', import.meta.url));
const tests = path.join(root, 'work', 'database-tests');
mkdirSync(tests, { recursive: true, mode: 0o700 });
const directory = mkdtempSync(path.join(tests, 'ferae-backup-'));
const project = 'ferae-backup-test-' + randomUUID();
const envFile = path.join(directory, '.env');
const secrets = path.join(directory, 'secrets');
const automatic = path.join(directory, 'automatic');
const composePath = path.join(root, 'compose.yaml');
const environment = {
  ...Object.fromEntries(['PATH', 'HOME', 'XDG_RUNTIME_DIR', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'TMPDIR']
    .filter(name => process.env[name]).map(name => [name, process.env[name]])),
  FERAE_ENV_FILE: envFile, FERAE_SECRETS_DIR: secrets, FERAE_BACKUP_DIR: automatic, FERAE_COMPOSE_FILE: composePath,
  VIBE_ENV_FILE: envFile, VIBE_SECRETS_DIR: secrets, VIBE_BACKUP_DIR: automatic, VIBE_COMPOSE_FILE: composePath,
  BACKUP_DIR: automatic, COMPOSE_PROJECT_NAME: project, COMPOSE_DISABLE_ENV_FILE: '1',
};
function run(command, args, input, capture = false) {
  const result = spawnSync(command, args, {
    cwd: root, env: environment, input, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    stdio: typeof capture === 'number' ? ['ignore', capture, 'inherit'] : capture || input !== undefined ? ['pipe', 'pipe', 'pipe'] : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Backup validation ${command} failed: ${result.stderr || result.status}`);
  return result.stdout?.trim() || '';
}
const compose = (args, input, capture) => run('docker', ['compose', '--project-name', project, '--project-directory', root,
  '--env-file', envFile, '-f', composePath, ...args], input, capture);
const sql = value => compose(['exec', '-T', 'db', 'psql', '-X', '-U', dbName, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-At'], value, true);
const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address();
server.close();
await once(server, 'close');
const origin = 'http://localhost:' + port, address = 'http://127.0.0.1:' + port;
const endpoint = (!environment.DOCKER_CONTEXT && environment.DOCKER_HOST) || run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], undefined, true);
assert.match(endpoint, /^unix:\/\//u, 'The backup exercise requires a local Docker socket');
// Simulate a deployed configuration without either new identity. Keep the
// randomized test project fixed even across initialization and recovery.
if (upgrade) writeFileSync(envFile, `PUBLIC_ORIGIN=${origin}\nWEBAUTHN_RP_ID=localhost\nAPP_PORT=${port}\n`, { mode: 0o600, flag: 'wx' });
run(process.execPath, ['scripts/init-deploy.mjs', '--origin', origin]);
assert.equal(readFileSync(envFile, 'utf8').includes('FERAE_POSTGRES_DB=ferae'), !upgrade);
appendFileSync(envFile, `BACKUP_DIR=${automatic}\nBACKUP_KEEP=1\nBACKUP_MIN_FREE_BYTES=0\n`);
if (split) appendFileSync(envFile, 'RUN_WORKER=false\n');
const profiles = [...(split ? ['--profile', 'worker'] : []), ...(compiler ? ['--profile', 'latex'] : []), ...(online ? ['--profile', 'backup'] : [])];
const config = JSON.parse(compose([...profiles, 'config', '--format', 'json'], undefined, true));
assert.equal(config.name, project);
for (const [name, volume] of Object.entries(config.volumes)) {
  assert.equal(volume.name, project + '_' + name);
  assert.ok(!volume.external && !volume.driver_opts);
}
for (const service of ['app', 'db']) {
  const mount = config.services[service].volumes.find(entry => entry.target === (service === 'app' ? '/app/data' : '/var/lib/postgresql/data'));
  assert.equal(mount.type, 'volume');
  assert.ok(Object.hasOwn(config.volumes, mount.source));
}
for (const secret of Object.values(config.secrets)) assert.equal(path.dirname(secret.file), secrets);
if (split) {
  const { app, worker } = config.services;
  assert.equal(worker.image, app.image);
  assert.deepEqual(worker.volumes, app.volumes);
  assert.deepEqual(worker.secrets, app.secrets);
  assert.ok(!worker.ports?.length);
  assert.equal(app.environment.RUN_WORKER, 'false');
  assert.equal(worker.environment.HOST, '127.0.0.1');
  assert.equal(worker.environment.RUN_WORKER, 'true');
}
let workerId;
function checkWorker(replaced = false) {
  if (!split) return;
  const id = compose(['--profile', 'worker', 'ps', '--status', 'running', '-q', 'worker'], undefined, true);
  assert.ok(id);
  if (workerId) assert.equal(workerId !== id, replaced, 'worker must restart on backup, be recreated on restore');
  workerId = id;
}
if (online) assert.equal(config.services.backup.volumes.find(entry => entry.target === '/backups').source, automatic);
const ids = Object.fromEntries(['workspace', 'user', 'document', 'revision', 'annotation'].map(name => [name, randomUUID()]));
const content = '# Backup fixture\nA persistent turbine reading note.\n';
const digest = data => createHash('sha256').update(data).digest('hex');
const fileHash = digest(content);
const savedSecret = name => digest(readFileSync(path.join(secrets, name)));
const savedMaster = savedSecret('master_key'), savedPassword = savedSecret('db_password');
const session = randomBytes(32).toString('base64url');
const headers = { Origin: origin, Cookie: (upgrade ? 'vibe_session=' : 'ferae_session=') + session, Connection: 'close' };
const api = async (route, method = 'GET', body) => {
  const response = await fetch(address + '/api/v1' + route, { method, headers: {
    ...headers, ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
  }, ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}) });
  assert.ok(response.ok, `${route} failed with HTTP ${response.status}`);
  return response.json();
};
const changeAfterBackup = () => {
  sql(`UPDATE annotations SET note='Changed after backup' WHERE id='${ids.annotation}'; UPDATE reading_positions SET progress=0.9 WHERE user_id='${ids.user}';`);
  compose(['exec', '-T', 'app', 'node', '-e', "require('node:fs').writeFileSync('/app/data/backup-fixture.md','Changed after backup')"], undefined, true);
};
async function verifyRestored() {
  const health = await fetch(address + '/health', { headers: { Connection: 'close' }, signal: AbortSignal.timeout(5000) });
  assert.equal(health.status, 200);
  checkWorker(true);
  await health.text();
  assert.equal(sql(`SELECT note FROM annotations WHERE id='${ids.annotation}';`), 'Original private annotation');
  assert.equal(sql(`SELECT progress FROM reading_positions WHERE user_id='${ids.user}';`), '0.2');
  assert.equal(sql("SELECT count(*) FROM pg_database WHERE datname='vibe_restore';"), '1');
  assert.equal(sql("SELECT count(*) FROM pg_database WHERE datname ~ '^ferae_(previous|restore)_[a-f0-9]{24}$';"), '0');
  assert.equal(savedSecret('master_key'), savedMaster);
  assert.equal(savedSecret('db_password'), savedPassword);
  const resource = '/documents/' + ids.document;
  const notes = await api(resource + '/annotations');
  assert.equal(notes.items.find(note => note.id === ids.annotation).note, 'Original private annotation');
  const position = await api(resource + '/position');
  assert.equal(position.revision_id, ids.revision);
  assert.equal(position.progress, 0.2);
  const file = await fetch(address + '/api/v1' + resource + '/file', { headers });
  assert.equal(file.status, 200);
  assert.equal(digest(Buffer.from(await file.arrayBuffer())), fileHash);
}

// Keep the parent private on hosts whose UID is different from the backup
// service's. The only writable mount given to this helper is our empty folder.
const owner = process.getuid?.() ?? 1000;
function automaticOwner(uid, gid) {
  run('docker', ['run', '--rm', '--network', 'none', '--user', '0:0', '--cap-drop', 'ALL', '--cap-add', 'CHOWN',
    '--mount', 'type=bind,src=' + automatic + ',dst=/backups', '--entrypoint', 'chown', config.services.db.image, uid + ':' + gid, '/backups']);
}
async function exerciseOnlineBackup(compiled) {
  const backup = (args, capture = true) => compose(['--profile', 'backup', 'exec', '-T', 'backup', ...args], undefined, capture);
  if (![0, 1000].includes(owner)) automaticOwner(1000, 1000);
  compose(['--profile', 'backup', 'up', '-d', '--no-build', '--wait', 'backup']);
  const automaticBackups = () => JSON.parse(backup(['node', '-e', "process.stdout.write(JSON.stringify(require('node:fs').readdirSync('/backups')))"]))
    .filter(name => /^auto-\d{8}T\d{6}Z$/u.test(name)).sort();
  for (let attempt = 0; attempt < 120 && !automaticBackups().length; attempt++) await new Promise(resolve => setTimeout(resolve, 500));
  const [first] = automaticBackups();
  assert.ok(first, 'The automatic backup was not published');
  assert.ok(compose(['ps', '--status', 'running', '-q', 'app'], undefined, true));
  backup(['node', '/opt/backup/service.mjs', '--health']);
  const manifest = JSON.parse(backup(['cat', `/backups/${first}/manifest.json`]));
  assert.equal(manifest.mode, 'online');
  assert.deepEqual(manifest.warnings, []);
  assert.ok(manifest.schema_migrations.includes('001-core.sql'));
  await new Promise(resolve => setTimeout(resolve, 1100));
  backup(['node', '/opt/backup/service.mjs', '--once']);
  const retained = automaticBackups();
  assert.equal(retained.length, 1);
  assert.notEqual(retained[0], first);
  changeAfterBackup();
  const archive = path.join(directory, 'automatic.tar');
  const fd = openSync(archive, 'wx', 0o600);
  try { backup(['tar', '-C', '/backups', '-cf', '-', retained[0]], fd); }
  finally { closeSync(fd); }
  run(process.execPath, ['scripts/restore.mjs', archive, '--confirm-restore']);
  await verifyRestored();
  if (compiled) {
    const file = await fetch(address + '/api/v1/documents/' + compiled.document + '/file?revision_id=' + compiled.revision, { headers });
    assert.equal(file.status, 200);
    assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  }
  assert.ok(compose(['--profile', 'backup', 'ps', '--status', 'running', '-q', 'backup'], undefined, true));
  if (![0, 1000].includes(owner)) {
    backup(['node', '-e', "const fs=require('node:fs');for(const file of fs.readdirSync('/backups'))fs.rmSync('/backups/'+file,{recursive:true,force:true})"]);
  }
  console.log('Verified automatic backup, retention, restore and service restart.');
}
let verified = false;
try {
  compose([...profiles, 'up', '-d', '--no-build', '--wait', 'app', ...(compiler ? ['compiler'] : []), ...(split ? ['worker'] : [])]);
  checkWorker();
  sql('CREATE DATABASE vibe_restore;');
  sql(`BEGIN;
    INSERT INTO workspaces(id,name) VALUES('${ids.workspace}','Backup test');
    INSERT INTO users(id,workspace_id,name,role) VALUES('${ids.user}','${ids.workspace}','Backup owner','owner');
    INSERT INTO documents(id,workspace_id,owner_id,title,format,current_revision_id) VALUES('${ids.document}','${ids.workspace}','${ids.user}','Backup fixture','markdown','${ids.revision}');
    INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status) VALUES('${ids.revision}','${ids.document}','${fileHash}','backup.md','text/markdown','/app/data/backup-fixture.md',${Buffer.byteLength(content)},'ready');
    INSERT INTO annotations(id,user_id,document_id,revision_id,kind,note,locator) VALUES('${ids.annotation}','${ids.user}','${ids.document}','${ids.revision}','note','Original private annotation','{"type":"markdown","line":2}');
    INSERT INTO reading_positions(user_id,document_id,revision_id,locator,progress) VALUES('${ids.user}','${ids.document}','${ids.revision}','{"type":"markdown","line":2}',0.2);
    COMMIT;`);
  compose(['exec', '-T', 'app', 'node', '-e', "require('node:fs').writeFileSync('/app/data/backup-fixture.md',require('node:fs').readFileSync(0))"], content, true);
  // Seed a test-only session in this disposable deployment; product auth is unchanged.
  sql(`INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES('${randomUUID()}','${digest(session)}','${ids.user}',now()+interval '1 hour');`);
  let compiledAsset;
  if (compiler) {
    const upload = new FormData(); upload.append('file', new Blob([readFileSync(path.join(root, 'deploy/compiler/warmup.tex'))], { type: 'text/x-tex' }), 'research.tex');
    const latex = await api('/documents', 'POST', upload);
    const job = await api(`/documents/${latex.id}/compile`, 'POST', { main_file: 'research.tex' });
    let complete;
    for (let attempt = 0; attempt < 120; attempt++) {
      complete = await api(`/jobs/${job.id}`);
      if (['succeeded','failed','cancelled'].includes(complete.status)) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(complete.status, 'succeeded', JSON.stringify(complete));
    const compiled = await api(`/documents/${latex.id}/compiled`);
    assert.ok(compiled.pdf_revision_id, 'Compilation must publish a real revision.');
    console.log('Deployment API compilation passed: source upload → durable job → isolated XeLaTeX → published PDF.');
    compiledAsset = { document: latex.id, revision: compiled.pdf_revision_id };
  }

  const backup = path.join(directory, 'snapshot');
  run(process.execPath, ['scripts/backup.mjs', backup]);
  checkWorker();
  changeAfterBackup();
  // A format 1 installation can lack PDF credentials and client metadata.
  // Simulate restoring to a host that has its own DB password and PDF token.
  const manifestPath = path.join(backup, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const key of ['product', 'webauthn_rp_id', 'client_origins', 'default_client_origin', 'schema_migrations']) delete manifest[key];
  delete manifest.files['secrets/pdf_service_token'];
  rmSync(path.join(backup, 'secrets/pdf_service_token'), { force: true });
  const dbPassword = 'secrets/db_password';
  const otherPassword = randomBytes(32).toString('base64url') + '\n';
  writeFileSync(path.join(backup, dbPassword), otherPassword, { mode: 0o600 });
  manifest.files[dbPassword] = digest(otherPassword);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const savedPDF = savedSecret('pdf_service_token');
  const differentKey = path.join(secrets, 'test-key');
  writeFileSync(differentKey, randomBytes(32).toString('base64') + '\n', { mode: 0o444, flag: 'wx' });
  chmodSync(differentKey, 0o444);
  renameSync(differentKey, path.join(secrets, 'master_key'));
  assert.notEqual(savedSecret('master_key'), savedMaster);
  run(process.execPath, ['scripts/restore.mjs', backup, '--confirm-restore']);
  await verifyRestored();
  assert.equal(savedSecret('pdf_service_token'), savedPDF);
  console.log('Verified a legacy format 1 directory, master key, database password, session, private note, position and file checksum.');

  if (compiler) {
    // The compiler runs untrusted TeX: it must not be able to reach PostgreSQL.
    const probe = "require('node:net').connect({host:'db',port:5432,timeout:3000}).once('connect',()=>{console.log('REACHED');process.exit(0)}).once('error',e=>{console.log('BLOCKED '+e.code);process.exit(0)}).once('timeout',()=>{console.log('BLOCKED timeout');process.exit(0)})";
    assert.match(compose(['exec', '-T', 'compiler', 'node', '-e', probe], undefined, true), /^BLOCKED /u, 'the compiler must not reach the database');
    assert.match(compose(['exec', '-T', 'app', 'node', '-e', probe], undefined, true), /^REACHED$/u, 'the probe itself works from a service that may reach the database');
    // Not resolving the name is not enough: the address must be unreachable too.
    const databaseAddress = run('docker', ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', compose(['ps', '-q', 'db'], undefined, true)], undefined, true).split(' ')[0];
    assert.match(databaseAddress, /^\d+\.\d+\.\d+\.\d+$/u);
    assert.match(compose(['exec', '-T', 'compiler', 'node', '-e', probe.replace("host:'db'", `host:'${databaseAddress}'`)], undefined, true), /^BLOCKED /u, 'the compiler must not reach the database by address');
    assert.match(compose(['exec', '-T', 'app', 'node', '-e', probe.replace("host:'db'", `host:'${databaseAddress}'`)], undefined, true), /^REACHED$/u);
    console.log('Network isolation passed: the compiler can neither resolve nor reach the database.');
  }

  const exported = path.join(directory, 'export');
  run(process.execPath, ['scripts/backup.mjs', exported, '--archive']);
  assert.ok(existsSync(`${exported}.tar`) && !existsSync(exported));
  changeAfterBackup();
  assert.match(run(process.execPath, ['scripts/restore.mjs', `${exported}.tar`, '--check'], undefined, true), /Backup verified/u);
  assert.equal(sql(`SELECT note FROM annotations WHERE id='${ids.annotation}';`), 'Changed after backup');
  run(process.execPath, ['scripts/restore.mjs', `${exported}.tar`, '--confirm-restore']);
  await verifyRestored();
  console.log('Verified Ferae archive preflight and recovery.');
  if (online) await exerciseOnlineBackup(compiledAsset);
  verified = true;
} finally {
  compose([...profiles, 'down', '--volumes', '--remove-orphans']);
  if (verified) {
    if (online && ![0, 1000].includes(owner)) automaticOwner(owner, process.getgid());
    rmSync(directory, { recursive: true, force: true });
  } else writeFileSync(path.join(directory, 'TEST_ONLY'), 'Disposable failed integration test. Contains test secrets.\n', { mode: 0o600 });
}
