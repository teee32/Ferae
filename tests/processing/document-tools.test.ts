import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { cancelToolInstallation, findTool, installTool, safeToolPath, stopToolInstallations, validateToolPackage } from '../../server/tools/manager.js';
import { parseTesseractTsv } from '../../server/tools/documents.js';
import { macSandboxProfile, runSandboxed, sandboxStatus, trustedSystemTool } from '../../server/tools/sandbox.js';
import { validateOfficeUploadHeader } from '../../server/tools/formats.js';
import { anthropicMessages, chatMessages, responseMessages, validateModelMessages, type ModelMessage } from '../../server/credentials/model-parts.js';

test('bubblewrap provides a private writable /tmp even with an external work directory', async t => {
  if ((await sandboxStatus()).kind !== 'bubblewrap') return t.skip('Requires Linux user namespaces and bubblewrap');
  const marker = await mkdtemp('/tmp/ferae-private-tool-');
  t.after(() => rm(marker, { recursive: true, force: true }));
  await mkdir('work', { recursive: true });
  const directory = await mkdtemp(join(process.cwd(), 'work', 'sandbox-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'tmp'));
  const tool = { id: 'ngspice', executable: '/bin/sh', root: null, version: null, source: 'system' } as const;
  for (let i = 0; i < 2; i++) {
    // The host and preceding invocation both have this directory. A new sandbox must not.
    await runSandboxed(tool, ['-ec', 'test ! -e "$1" && mkdir "$1" && echo probe > "$1/result"', 'probe', marker], directory);
    assert.deepEqual(await readdir(marker), []);
  }
});

test('headless Office has a private home and cannot read host configuration', async t => {
  if ((await sandboxStatus()).kind !== 'bubblewrap') return t.skip('Requires Linux user namespaces and bubblewrap');
  const work = await mkdtemp(join(tmpdir(), 'ferae-office-home-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  await mkdir(join(work, 'tmp'));
  const tool = { id: 'libreoffice', executable: '/bin/sh', root: null, version: null, source: 'system' } as const;
  const output = await runSandboxed(tool, ['-ec', [
    'test "$SAL_USE_VCLPLUGIN" = svp', 'test -z "$DISPLAY"', 'test "$HOME" = "$PWD/tmp"',
    'test ! -e /etc/libreoffice/soffice.sh', 'test ! -e /etc/libreoffice/registry',
    'test ! -e /etc/passwd', 'printf "private" > "$HOME/probe"', 'cat "$HOME/probe"',
  ].join(' && ')], work);
  assert.equal(output, 'private');
  assert.equal(await readFile(join(work, 'tmp', 'probe'), 'utf8'), 'private');
});

test('tool package paths reject traversal, device names and duplicate files', () => {
  for (const path of ['../escape', '/absolute', 'C:/escape', 'a/../b', 'a\\b', 'a//b', 'CON', 'bin/aux.txt', 'name.', 'name ']) assert.throws(() => safeToolPath('/safe', path));
  assert.equal(safeToolPath('/safe', 'bin/tectonic'), '/safe/bin/tectonic');
  const file = { path: 'bin/tectonic', source: 'https://example.org/tectonic', size: 2, sha256: 'a'.repeat(64), executable: true };
  const item = { id: 'tectonic', platform: 'linux', arch: 'x64', version: '1', executable: 'bin/tectonic', license: 'MIT', files: [file] };
  assert.equal(validateToolPackage(item).id, 'tectonic');
  assert.throws(() => validateToolPackage({ ...item, files: [file, { ...file, path: 'BIN/TECTONIC' }] }));
  assert.throws(() => validateToolPackage({ ...item, files: [{ ...file, source: 'http://example.org/unsafe' }] }));
});

test('managed installation checks hashes and preserves the previous current version on failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-tool-test-'));
  const beforeDir = process.env.FERAE_TOOLS_DIR; const beforeManifest = process.env.FERAE_TOOL_MANIFEST_FILE;
  process.env.FERAE_TOOLS_DIR = join(directory, 'installed'); process.env.FERAE_TOOL_MANIFEST_FILE = join(directory, 'catalog.json');
  try {
    const content = Buffer.from('test fixture, not an executable tool'); const source = join(directory, 'payload'); await writeFile(source, content);
    const item = { id: 'tectonic', platform: process.platform, arch: process.arch, version: 'test-1', executable: 'bin/tectonic', license: 'test', files: [{ path: 'bin/tectonic', source: pathToFileURL(source).href, size: content.length, sha256: createHash('sha256').update(content).digest('hex'), executable: true }] };
    await writeFile(process.env.FERAE_TOOL_MANIFEST_FILE!, JSON.stringify({ version: 1, packages: [item] }));
    const first = await installTool('tectonic');
    for (let i = 0; first.status === 'running' && i < 100; i++) await delay(10);
    assert.equal(first.status, 'succeeded');
    assert.equal((await findTool('tectonic'))?.version, 'test-1');
    assert.deepEqual(await readFile(join(directory, 'installed/tectonic/test-1/bin/tectonic')), content);
    const repeat = await installTool('tectonic');
    for (let i = 0; repeat.status === 'running' && i < 100; i++) await delay(10);
    assert.equal(repeat.status, 'succeeded');
    await writeFile(process.env.FERAE_TOOL_MANIFEST_FILE!, JSON.stringify({ version: 1, packages: [{ ...item, version: 'test-2', files: [{ ...item.files[0], sha256: '0'.repeat(64) }] }] }));
    const failed = await installTool('tectonic');
    for (let i = 0; failed.status === 'running' && i < 100; i++) await delay(10);
    assert.equal(failed.status, 'failed'); assert.match(failed.error!, /校验/);
    assert.equal((await findTool('tectonic'))?.version, 'test-1');
    await writeFile(process.env.FERAE_TOOL_MANIFEST_FILE!, JSON.stringify({ version: 1, packages: [{ ...item, version: 'test-3' }] }));
    const cancelled = await installTool('tectonic'); cancelToolInstallation('tectonic');
    for (let i = 0; cancelled.status === 'running' && i < 100; i++) await delay(10);
    assert.equal(cancelled.status, 'cancelled'); assert.equal((await findTool('tectonic'))?.version, 'test-1');
  } finally {
    await stopToolInstallations();
    if (beforeDir === undefined) delete process.env.FERAE_TOOLS_DIR; else process.env.FERAE_TOOLS_DIR = beforeDir;
    if (beforeManifest === undefined) delete process.env.FERAE_TOOL_MANIFEST_FILE; else process.env.FERAE_TOOL_MANIFEST_FILE = beforeManifest;
    await rm(directory, { recursive: true, force: true });
  }
});

test('OCR preserves actual page coordinates and ignores invalid word boxes', () => {
  const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '5\t1\t1\t1\t1\t1\t10\t20\t30\t10\t98\tHello',
    '5\t1\t1\t1\t1\t2\t45\t20\t20\t10\t95\tworld',
    '5\t1\t1\t1\t1\t3\t-10\t20\t30\t10\t98\tinvalid'].join('\n');
  const blocks = parseTesseractTsv(tsv, 7, 100, 200, 'revision');
  assert.equal(blocks.length, 1); assert.equal(blocks[0]?.text, 'Hello world');
  assert.deepEqual(blocks[0]?.locator, { type: 'pdf', revision_id: 'revision', page: 7, rects: [[0.1, 0.1, 0.3, 0.05], [0.45, 0.1, 0.2, 0.05]], quote: 'Hello world' });
});

test('Office header validation distinguishes legacy OLE containers and zipped formats', () => {
  assert.equal(validateOfficeUploadHeader('.doc', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])), true);
  assert.equal(validateOfficeUploadHeader('.docx', Buffer.from('PK\x03\x04')), true);
  assert.equal(validateOfficeUploadHeader('.docm', Buffer.from('PK\x03\x04')), false);
  assert.equal(validateOfficeUploadHeader('.doc', Buffer.from('plain text')), false);
});

test('sandbox never treats an executable parent in the user home as safe', () => {
  assert.equal(trustedSystemTool('/home/alice/tectonic'), false); assert.equal(trustedSystemTool('/Users/alice/bin/tectonic'), false);
  assert.equal(trustedSystemTool('/usr/bin/xelatex'), true);
  const profile = macSandboxProfile('/tmp/job', '/tools/version');
  assert.match(profile, /deny default/); assert.ok(!profile.includes('allow network')); assert.ok(!profile.includes('subpath "/"'));
});

test('page images use actual multimodal content in each model protocol', () => {
  const messages: ModelMessage[] = [{ role: 'system', content: 'Read supplied pages.' }, { role: 'user', content: [{ type: 'text', text: 'Page 2' }, { type: 'image', mime: 'image/png', data: 'YWJj' }] }];
  validateModelMessages(messages);
  assert.match(JSON.stringify(chatMessages(messages)), /image_url/);
  assert.match(JSON.stringify(anthropicMessages(messages)), /"type":"base64"/);
  assert.match(JSON.stringify(responseMessages(messages)), /input_image/);
  assert.throws(() => validateModelMessages([{ role: 'assistant', content: [{ type: 'image', mime: 'image/png', data: 'YWJj' }] }]));
});
