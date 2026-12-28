import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { inspectPackage, pluginSchema } from '../../server/plugins/adapters.js';
import { digest } from '../../server/research/text.js';
import { inspectExecution, loadExecutionPackage } from '../../server/platform/execution/index.js';

const invalid = { statusCode: 422, code: 'plugin_package_invalid' };
const python = { name: 'run', runtime: 'python', entry: 'run.py', inputs: ['data.csv'], outputs: ['chart.svg'] };
const archive = (tools: unknown[], extra = {}, key = 'ferae-execution') => new Map([
  ['plugin.json', Buffer.from(JSON.stringify({
    $schema: pluginSchema, name: 'local',
    extensions: { [key]: { schema_version: 1, tools, ...extra } },
  }))],
  ['run.py', Buffer.from('raise Exception("never execute during inspection")')],
]);

test('preview names exact archived entry, parameters and file grant without loading a program', async () => {
  const files = new Map<string, Buffer>();
  for (const path of ['plugin.json', 'scripts/generate_report.py', 'LICENSE.txt']) {
    files.set(path, await readFile(new URL('../fixtures/plugin-skill-report/' + path, import.meta.url)));
  }
  assert.equal(digest(files.get('scripts/generate_report.py')!),
    '13df7118a3c50c83c4c3250a606d5f2b20b25a3d44cbc392b3d669ec75281453');
  const plan = inspectExecution(files, inspectPackage(files));
  assert.equal(plan.network, 'none');
  assert.deepEqual(plan.tools, [{
    name: 'generate_report', runtime: 'python', entry: 'scripts/generate_report.py',
    args: ['/input/history.json', '-o', '/output/report.html'], inputs: ['history.json'], outputs: ['report.html'],
    timeout_ms: 15_000, stdio: false, dependencies: [],
  }]);
  assert.equal(inspectExecution(archive([python])).tools.length, 1);
  assert.deepEqual(inspectExecution(archive([python], {}, 'vibe-execution')), inspectExecution(archive([python])));
  assert.deepEqual(inspectExecution(new Map()).tools, []);
});

test('reject path, credential, network, timeout, undeclared CLI, duplicate and dependency substitutions', async () => {
  for (const patch of [
    { entry: '../run.py' }, { entry: 'not-present.py' }, { entry: '/bin/sh' }, { args: ['--api-key=private'] },
    { args: ['${SECRET}'] }, { args: ['in\nvalid'] }, { env: { NODE_OPTIONS: 'untrusted' } },
    { inputs: ['../config'] }, { inputs: ['a', 'a'] }, { outputs: ['a/b'] }, { outputs: ['constructor'] },
    { stdio: true }, { timeout_ms: 60_001 }, { runtime: 'cli', entry: 'bash' }, { runtime: 'python3' },
    { dependencies: [{ name: 'some', version: '1.2.3', path: 'run.py', sha256: '0'.repeat(64) }] },
  ]) assert.throws(() => inspectExecution(archive([{ ...python, ...patch }])), invalid);
  assert.throws(() => inspectExecution(archive([python, python])), invalid);
  assert.throws(() => inspectExecution(archive([python], { network: 'any' })), invalid);
  await assert.rejects(loadExecutionPackage({ files: [], digest: '../private' }), invalid);
  await assert.rejects(loadExecutionPackage({ digest: digest('[]'), files: [{ path: 'x', size: 1, sha256: '../key' }] }), invalid);
});

test('only bundled stdio interpreters are convertible and an inactive server is never launched', () => {
  const files = new Map([
    ['.mcp.json', Buffer.from(JSON.stringify({ mcpServers: {
      local: { command: 'python3', args: ['./run.py'] }, net: { command: 'npx', args: ['-y', 'tool'] },
      unsafe: { command: 'python3', args: ['-c', 'exit()'] },
      custom: { command: 'node', args: ['index.js'], env: { DEBUG: 'true' } },
    } }))],
    ['run.py', Buffer.from('pass')],
    ['index.js', Buffer.from('process.exit(1)')],
  ]);
  const plan = inspectExecution(files, inspectPackage(files));
  assert.deepEqual(plan.tools.map(t => [t.name, t.runtime, t.stdio]), [['local', 'python', true]]);
  assert.deepEqual(plan.diagnostics.map(d => d.path), ['custom', 'net', 'unsafe']);
});

test('embedded credentials in execution argv, local MCP commands and task arguments never reach storage', async () => {
  const { parseSpec } = await import('../../server/platform/orchestration/policy.js');
  const task = (text: string) => parseSpec({
    kind: 'tool', key: 'extract', tool: 'extract', goal: 'extract', installation_id: 'f7115312-f888-4a9e-9230-e7510897c155',
    mcp: { action: 'call', name: 'read', catalog_digest: 'a'.repeat(64), arguments: { data: [{ text }] } },
  });
  const local = (args: string[]) => inspectPackage(new Map([
    ['.mcp.json', Buffer.from(JSON.stringify({ mcpServers: { local: { command: 'python3', args: ['./run.py', ...args] } } }))],
    ['run.py', Buffer.from('pass')],
  ]));
  for (const argument of [
    '--source=https://reader:test-value@example.invalid/input',
    '--url=https://example.invalid/?query=foo&api%5Fkey=demo',
    '--params={"access_token":"example-value"}', '--header=Bearer synthetic-example',
    'query=sk-12345678901234567890', 'Authorization: Basic ZGVtbzpkZW1v',
  ]) {
    assert.throws(() => inspectExecution(archive([{ ...python, args: [argument] }])), invalid);
    assert.throws(() => local([argument]), invalid);
    assert.throws(() => task(argument), { code: 'invalid_mcp_arguments' });
  }
  assert.throws(() => local(['--api-key', 'synthetic-example']), invalid);
  const ordinary = '--source=https://example.invalid/?query=abstract&count=2';
  assert.doesNotThrow(() => inspectExecution(archive([{ ...python, args: [ordinary] }])));
  assert.doesNotThrow(() => local([ordinary]));
  assert.doesNotThrow(() => task('Authentication, cookies and the API key format are topics.'));
});
