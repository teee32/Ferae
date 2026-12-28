#!/usr/bin/env node
// Release content is a list of reviewed paths, never a copy of a checkout.
// The command has no network, commit, branch or push operation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const inventory = 'release/files.txt';
const local = new Set(['docs/api/baselines.json', 'LICENSE', 'NOTICE']);
const publicUrl = 'https://github.com/1GggG1/Ferae';
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
});
const fileInfo = path => lstatSync(path, { throwIfNoEntry: false });
const hash = data => createHash('sha256').update(data).digest('hex');

function validatePath(path) {
  assert.match(path, /^[\w./@+-]+$/u);
  assert(!/(^|\/)(?:tests\/v2|src\/v2|local\/native|docs\/history)(?:\/|$)|^(?:scripts|tests)\/.*-v2(?=[.-])/iu.test(path),
    'Use a domain name for ' + path);
  assert(!path.split('/').some(part => !part || /^\.{1,2}$|^\.git$|^(?:archive|node_modules|backups|secrets|work|dist|dist-server|target)$/iu.test(part)),
    'Non-release path ' + path);
  assert(path === '.env.example' || !/(^|\/)(\.env(?:\.|$)|deployment\.env$|owner-(?:passkeys|state)\.json$)|\.(?:dump|db|sqlite3?|tgz|tar|log|key|pem|p12)$/iu.test(path),
    'Local state in release ' + path);
}

// Protocol versions, encrypted data, historical SQL and compatibility
// variables do not follow the naming rules for maintained entry points.
function checkContent(path, bytes) {
  if (!/\.(?:md|txt|ts|mjs|cjs|js|json|ya?ml|toml|sh|py|rs|example)$/u.test(path)) return;
  const text = bytes.toString('utf8');
  assert(!/(?:github\.com[/:]1GggG1\/vibe[- ]reading\b|\bvibe reading\b|\bVIBE_\w*TESTS?\b)/iu.test(text), 'Retired project reference in ' + path);
  if (/\.(?:md|txt)$/u.test(path)) {
    assert(!/(?:\/Users\/[\w.-]+\/|\/home\/[\w.-]+\/|[a-z]:\\Users\\|(?:src|tests)\/v2\/|local\/native\/|git (?:archive|show|checkout) [0-9a-f]{7,40}\b)/iu.test(text),
      'Checkout-specific documentation in ' + path);
  } else {
    assert(!/@vibe-reading\//iu.test(text), 'Use the public SDK in ' + path);
  }
}

// Check each parent, including ignored files and directories in a destination.
function location(root, path) {
  validatePath(path);
  const parts = path.split('/');
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    const stat = fileInfo(dir);
    assert(!stat || stat.isDirectory(), 'Unsafe parent of ' + path);
  }
  const dest = join(root, path);
  const stat = fileInfo(dest);
  assert(!stat || (stat.isFile() && stat.nlink === 1), 'Not an independent regular file ' + path);
  return dest;
}

function roles(root, index) {
  const published = index.has('LICENSE');
  assert.equal(index.has('NOTICE'), published, 'Preserve both license files');
  assert(index.has('docs/api/baselines.json'), 'Missing repository-local contract pins');
  const manifest = readFileSync(location(root, 'Cargo.toml'), 'utf8');
  const field = key => {
    const entries = [...manifest.matchAll(new RegExp('^' + key + ' = "([^"]+)"$', 'gm'))];
    assert.equal(entries.length, 1, 'Check workspace ' + key);
    return entries[0][1];
  };
  const repository = field('repository');
  const license = field('license');
  assert.equal(license, published ? 'Apache-2.0' : 'UNLICENSED');
  if (published) assert.equal(repository, publicUrl);
  else assert.match(repository, /^https:\/\/github\.com\/1GggG1\/[\w.-]+$/u);
  assert.equal(published, repository === publicUrl);
  // The only allowed differences inside a shared file.
  const cargo = Buffer.from(manifest.replace('repository = "' + repository + '"', 'repository = "' + publicUrl + '"')
    .replace('license = "' + license + '"', 'license = "Apache-2.0"'));
  return { published, repository, cargo };
}

function inspect(directory, write = false, syncing = false) {
  const root = realpathSync(directory);
  assert.equal(realpathSync(git(root, 'rev-parse', '--show-toplevel').trim()), root, 'Use the checkout root');
  const index = new Map();
  const entries = git(root, 'ls-files', '--stage', '-z').split('\0').filter(Boolean);
  for (const entry of entries) {
    const parsed = /^(100644|100755) ([0-9a-f]+) 0\t(.+)$/u.exec(entry);
    assert(parsed, 'Resolve non-regular or unmerged entries before release');
    const [, mode, oid, path] = parsed;
    index.set(path, { mode, oid });
  }
  const { published, repository, cargo } = roles(root, index);
  if (syncing) {
    assert.equal(git(root, 'branch', '--show-current').trim(), 'main', 'Use main');
    const origin = git(root, 'remote', 'get-url', 'origin').trim().replace(/^git@github\.com:/u, 'https://github.com/').replace(/\.git$/u, '');
    assert(origin === repository, 'Review the checkout origin');
    assert(git(root, 'status', '--porcelain=v1', '--untracked-files=all').length === 0, 'Use a clean checkout');
  }
  const files = [...index.keys()].filter(path => !local.has(path) && (published || !path.startsWith('archive/')));
  if (!files.includes(inventory)) files.push(inventory);
  files.sort();
  const unique = new Set();
  for (const path of files) {
    validatePath(path);
    const key = path.toLowerCase();
    assert(!unique.has(key), 'Case-insensitive collision at ' + path);
    unique.add(key);
  }
  const list = files.join('\n') + '\n';
  const listPath = location(root, inventory);
  if (write) {
    mkdirSync(dirname(listPath), { recursive: true });
    writeFileSync(listPath, list);
    console.log('Review and stage', inventory, 'with', files.length, 'paths');
    return;
  }
  assert(index.has(inventory) && readFileSync(listPath, 'utf8') === list,
    'Release list differs from the Git index. Review staged paths, run npm run release:files, inspect and stage the list.');
  const entriesByName = new Map();
  const digest = createHash('sha256');
  for (const path of files) {
    const { mode, oid } = index.get(path);
    const source = readFileSync(location(root, path));
    // On synchronization even clean/smudge filters and assume-unchanged flags
    // must not cause local bytes to be exported as reviewed Git content.
    if (syncing) {
      const id = createHash(oid.length === 40 ? 'sha1' : 'sha256').update('blob ' + source.length + '\0').update(source).digest('hex');
      assert(id === oid, 'Working bytes differ from the Git object for ' + path);
    }
    const bytes = path === 'Cargo.toml' ? cargo : source;
    // Existing content can be precisely what a new policy needs to fix.
    // Validate the proposed release, including every unchanged destination file.
    if (!syncing || !published) checkContent(path, bytes);
    const identity = mode + ' ' + hash(bytes);
    digest.update(identity + ' ' + path + '\n');
    entriesByName.set(path, { mode, identity, bytes });
  }
  if (published && !syncing) notices(root, entriesByName);
  return { root, published, entries: entriesByName, digest: digest.digest('hex'), head: git(root, 'rev-parse', 'HEAD').trim() };
}

function notices(root, entries) {
  if (!entries.has('sdk/client/package.json')) return;
  for (const name of ['LICENSE', 'NOTICE']) {
    const original = readFileSync(location(root, name));
    for (const folder of ['sdk/client', 'sdk/extension-host', 'examples/browser']) {
      const copy = entries.get(folder + '/' + name);
      assert(copy && original.equals(copy.bytes), 'Distribution notice mismatch in ' + folder);
    }
  }
}

function sync(source, target, apply, expectedHead, expectedDigest) {
  assert(!source.published && target.published, 'Plan from development into a published checkout');
  notices(target.root, source.entries);
  if (apply) {
    assert(expectedHead === target.head && expectedDigest === source.digest, 'Stale release plan');
  }
  const edits = [];
  for (const path of [...new Set([...target.entries.keys(), ...source.entries.keys()])].sort()) {
    const old = target.entries.get(path);
    const next = source.entries.get(path);
    if (old?.identity === next?.identity) continue;
    const dest = location(target.root, path);
    assert(old || !fileInfo(dest), 'Destination already exists ' + path);
    console.log(!next ? 'D' : old ? 'M' : 'A', path);
    edits.push({ dest, next });
  }
  console.log('Public base', target.head, 'release SHA-256', source.digest, 'changes', edits.length);
  if (!apply) return;
  // Only a previously inventoried, tracked file can be removed. Never clear
  // a directory. Use a fresh checkout if interrupted and inspect git diff.
  for (const { dest, next } of edits) {
    if (!next) { unlinkSync(dest); continue; }
    mkdirSync(dirname(dest), { recursive: true });
    const temp = dest + '.' + randomUUID();
    writeFileSync(temp, next.bytes, { flag: 'wx' });
    chmodSync(temp, next.mode === '100755' ? 0o755 : 0o644);
    renameSync(temp, dest);
  }
}

const [, , operation = '--check', peer, head, digest, ...rest] = process.argv;
assert.equal(rest.length, 0);
const syncing = ['--plan', '--apply'].includes(operation);
assert(['--write', '--check', '--compare', '--plan', '--apply'].includes(operation));
assert.equal(process.argv.length, operation === '--apply' ? 6 : (syncing || operation === '--compare') ? 4 : 3);
const here = inspect('.', operation === '--write', syncing);
if (here) {
  console.log('Ferae release', here.entries.size, 'files SHA-256', here.digest);
  if (syncing) sync(here, inspect(peer, false, true), operation === '--apply', head, digest);
  if (operation === '--compare') {
    const other = inspect(peer);
    const paths = new Set([...here.entries.keys(), ...other.entries.keys()]);
    for (const path of paths) if (here.entries.get(path)?.identity !== other.entries.get(path)?.identity) console.error('Different', path);
    assert.equal(other.digest, here.digest, 'Release trees differ');
  }
}
