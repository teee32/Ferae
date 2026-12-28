import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { install, run } from './packed.mjs';

test('npm tarball installs in an empty app and type-checks without the repository or Node ambient types', async t => {
  const { cwd, root } = await install(t);
  const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
  await writeFile(join(cwd, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2023', module: 'NodeNext', strict: true, types: [],
      lib: ['ES2023', 'DOM', 'DOM.Iterable', 'DOM.AsyncIterable'],
      noEmitOnError: true,
    },
    files: ['consumer.mts', 'guide.mts'],
  }));
  await writeFile(join(cwd, 'consumer.mts'), `
    import { createFeraeClient, vault, type operations, type components } from '@ferae/client';
    import { connect } from '@ferae/client/client';
    import { connectReading } from '@ferae/client/reading';
    import { agentCalls } from '@ferae/client/harness';
    import { connectPluginAdmin } from '@ferae/client/plugin-admin';
    import { analyzeBeam } from '@ferae/client/engineering';
    import { connect as connectWorker } from '@ferae/client/platform';
    import { createFeraeClient as browser } from '@ferae/client/browser';
    import { randomKey } from '@ferae/client/vault';
    import * as protocol from '@ferae/client/protocol';
    import { searchDocument } from '@ferae/client/protocol/reader/reader-search';
    const sdk = createFeraeClient({
      baseUrl: 'https://client.example',
      fetch: async request => {
        const path = new URL(request.url).pathname;
        if (path === '/api/v1/auth/me') return Response.json({ user: { id: 'alice' }, csrf_token: 'in-memory' });
        if (request.headers.get('x-csrf-token') !== 'in-memory') throw new Error('Unbound request');
        if (path === '/api/v1/projects' && request.method === 'POST') return Response.json({ id: 'created' }, { status: 201 });
        throw new Error('Unexpected request ' + path);
      },
    });
    const { user } = await sdk.auth.me();
    if (!user) throw new Error('Anonymous');
    const request: operations['post_projects']['requestBody']['content']['application/json'] = { title: 'Research' };
    const result = await sdk.api.POST('/api/v1/projects', { body: request });
    if (result.data?.id !== 'created') throw new Error('Unexpected project');
    const projectId: string = result.data.id;
    export type Job = components['schemas']['Job'];
    if (vault.randomKey !== randomKey || [connect, connectReading, agentCalls, connectPluginAdmin, analyzeBeam, connectWorker, browser]
      .some(x => typeof x !== 'function')) throw new Error('Missing consumer API');
    if (searchDocument !== protocol.searchDocument) throw new Error('Missing protocol subpath');
    const editor = protocol.executionEditor(projectId, 'local', 'task', 'notes.md', sdk.request);
    if (editor.relative !== 'runs/task/files/source.md') throw new Error('Unexpected artifact path');
    const hits = await searchDocument('doc', { query: 'term', searchMode: 'fulltext', queryMode: 'keywords' },
      new AbortController().signal, async path => {
        if (!path.includes('document_id=doc')) throw new Error('Expected document search');
        return { items: [] };
      });
    if (hits.items.length) throw new Error('Unexpected hit');
    async function protocolChecks() {
      // @ts-expect-error absent fields remain contract errors
      sdk.api.POST('/api/v1/projects', { body: {} });
      // @ts-expect-error use a declared path
      sdk.api.GET('/api/v1/no-such-operation');
      // @ts-expect-error full grants cannot be scoped to a job
      sdk.credentials.grant({ id:'p', revision_id:'r', vault_id:'v' }, { mode: 'full', job_id: 'j' });
      const project = sdk.project(projectId);
      await project.workflows.list();
      await project.agents.list();
      const { tools } = await project.agents.options();
      for (const tool of tools) {
        if (!tool.installation_id || !tool.package_id || tool.grant_revision === undefined) continue;
        const { tool: name, version, environment, output_kind, installation_id, package_id, grant_revision } = tool;
        const approval = await project.approvals.request({
          agent: { kind: 'plugin', installation_id, package_id, grant_revision },
          tool: name, version, environment, input_version_ids: [], kind: output_kind,
        });
        await project.agents.start({
          goal: 'Inspect', tasks: [{ key: 'run', kind: 'tool', goal: 'Inspect', tool: name, approval_id: approval.id }],
        });
      }
      const records = await project.approvals.list();
      for (const record of records.items) {
        const runs: string[] = record.agent_runs;
        void runs;
      }
      await sdk.pluginAdmin().capabilities();
    }
    void protocolChecks;
    sdk.close();
  `);
  const guide = await readFile(join(root, 'README.md'), 'utf8');
  const examples = Array.from(guide.matchAll(/```ts\n([\s\S]*?)```/g), match => match[1]);
  assert.ok(examples.length >= 2);
  await writeFile(join(cwd, 'guide.mts'), examples.join('\n'));
  await run(process.execPath, [compiler, '-p', cwd, '--pretty', 'false'], cwd);
  await run(process.execPath, ['consumer.mjs'], cwd);

  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.headers.cookie) return response.writeHead(403).end();
    const body = request.url === '/api/v1/system/capabilities'
      ? { product: 'Ferae', version: '1.0.0', api_versions: ['v1'] }
      : request.url === '/api/v1/auth/me' ? { user: null, csrf_token: null } : null;
    response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const output = await run(process.execPath, [
    join(root, 'examples/check.mjs'), 'http://127.0.0.1:' + server.address().port,
  ], cwd);
  assert.deepEqual(JSON.parse(output), { product: 'Ferae', version: '1.0.0', api_versions: ['v1'], signedIn: false });
});
