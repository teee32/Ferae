import '../../scripts/env-test.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginSchema } from '../../server/plugins/adapters.js';
import { connect, type Input } from '../../domain-sdk/client.js';
import { defineTool, ToolRegistry } from '../../domain-sdk/tools.js';
import { createHost } from '../../domain-sdk/dev/host.js';
import { loadPackage } from '../../domain-sdk/dev/package.js';
import { localExtension, localTools } from '../../domain-sdk/dev/tools.js';

const examples = 'domain-sdk/examples/';
const writing = examples + 'writing', circuit = examples + 'circuit';

test('a manifest alone loads with a package-specific name and checks Workbench v1 limits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-minimal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { registry: new ToolRegistry(), capabilities: new Set<string>() };
  async function load(overrides: object) {
    const domain = { schema_version: 1, api_versions: [1], inputs: ['model/stl'], outputs: ['model/stl'],
      tools: [], capabilities: [], ...overrides };
    await writeFile(join(dir, 'plugin.json'), JSON.stringify({
      $schema: pluginSchema, name: 'mechanics', extensions: { 'ferae-domain': domain },
    }));
    return loadPackage(dir, env);
  }
  const pkg = await load({});
  assert.equal(pkg.title, 'mechanics.input');
  assert.deepEqual(localExtension(pkg, env.registry).formats, { 'mechanics.input': 'model/stl' });
  await assert.rejects(load({ outputs: ['model/' + 'x'.repeat(95)] }), /outputs\[0\].*100/);
  env.registry.register(defineTool('agent', 'Reserved', async () => assert.fail('must not execute')));
  await assert.rejects(load({ tools: [{ name: 'agent', required: true }] }), /tools\[0\].*reserved/);
});

test('public SDK pins inputs, isolates projects, checks grants and preserves old output', async t => {
  const env = await localTools();
  const lines: string[] = [];
  const host = await createHost(env, line => lines.push(line));
  t.after(() => host.app.close());
  const origin = await host.app.listen({ host: '127.0.0.1', port: 0 });
  const noTools = { ...env, registry: new ToolRegistry() };
  await assert.rejects(loadPackage(writing, noTools), /required dependency.*tools\[0\].*text_stats/);
  const optional = await loadPackage(circuit, noTools);
  assert.match(optional.warnings[0], /optional dependency.*ngspice/);
  const a = host.register(await loadPackage(writing, env)).connection(origin);
  const b = host.register(optional).connection(origin);
  const chapter = connect(a), netlist = connect(b);
  const pin = (await chapter.project()).revisions[0];
  const [info] = await chapter.extensions();
  assert.deepEqual(info, { id: 'writing', version: '1.0.1', tools: ['text_stats'], templates: ['text_stats'],
    formats: { 'chapter.md': 'text/markdown', 'text_stats.output': 'application/json' } });
  await assert.rejects(chapter.save({ name: pin.name, media: 'text/csv', content: 'private', encoding: 'utf8', base: pin.id }),
    { code: 'invalid_media' });
  const net = (await netlist.project()).revisions[0];
  await assert.rejects(connect({ ...a, space: b.space }).project(), { status: 404 });
  await assert.rejects(connect({ ...b, headers: a.headers }).project(), { status: 404 });
  await assert.rejects(chapter.read(net), { status: 404 });
  await assert.rejects(chapter.commit(net, 'private'), { status: 404 });
  await assert.rejects(chapter.run('text_stats', net), { status: 404 });
  await assert.rejects(netlist.run('text_stats', net), { code: 'tool_denied' });
  await assert.rejects(netlist.run('ngspice', net), { code: 'extension_unavailable' });
  const original = await chapter.read(pin);
  const next = await chapter.commit(pin, '新章节');
  await assert.rejects(chapter.commit(pin, 'lost update'), { code: 'version_conflict' });
  assert.deepEqual(await chapter.read(pin), original);
  async function stats(input: Input) {
    const run = await chapter.run('text_stats', input);
    const events = await Array.fromAsync(chapter.subscribe(run.id));
    assert.equal(events.at(-1)?.status, 'succeeded');
    await assert.rejects(netlist.artifact(run.id), { status: 404 });
    return chapter.artifact(run.id);
  }
  const first = await stats(pin), second = await stats(next);
  assert.equal(first.artifactId, second.artifactId);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(await chapter.read(first), first);
  assert.equal(JSON.parse(second.text).characters, 3);
  const peer = host.register(optional, a.space).connection(origin);
  const reader = connect(peer);
  host.disable(a.session);
  assert.deepEqual(await chapter.extensions(), []);
  await assert.rejects(chapter.commit(next, 'disabled'), { code: 'extension_unavailable' });
  assert.deepEqual(await chapter.read(first), first);
  await assert.rejects(chapter.run('text_stats', pin), { code: 'extension_unavailable' });
  assert.deepEqual(await reader.read(first), first);
  assert.deepEqual(await reader.read(pin), original);
  host.revoke(peer.session);
  await assert.rejects(reader.read(first), { status: 404 });
  await assert.rejects(reader.project(), { status: 404 });
  const modified = await netlist.commit(net, (await netlist.read(net)).text.replace('2k', '3k'));
  assert.match(modified.text, /3k/);
  assert.ok(lines.some(line => line.includes('succeeded')));
  assert.ok(lines.every(line => !line.includes('新章节') && !line.includes('Bearer')));
});

test('a cancelled tool cannot publish even if its handler ignores the abort', async t => {
  const pending = Promise.withResolvers<void>();
  const registry = new ToolRegistry().register(defineTool('text_stats', 'slow test', async () => {
    await pending.promise;
    return { text: '{}', media: 'application/json' };
  }));
  const env = { registry, capabilities: new Set(['text.revisions']) };
  const host = await createHost(env, () => {});
  t.after(() => host.app.close());
  const origin = await host.app.listen({ host: '127.0.0.1', port: 0 });
  const sdk = connect(host.register(await loadPackage(writing, env)).connection(origin));
  const [doc] = (await sdk.project()).revisions;
  const run = await sdk.run('text_stats', doc);
  assert.equal((await sdk.cancel(run.id)).status, 'cancelled');
  pending.resolve();
  assert.equal((await Array.fromAsync(sdk.subscribe(run.id))).at(-1)?.status, 'cancelled');
  await assert.rejects(sdk.artifact(run.id), { code: 'artifact_unavailable' });
});

test('a local adapter never falls back to local execution for remote or isolated environments', async () => {
  const env = await localTools();
  const [tool] = localExtension(await loadPackage(writing, env), env.registry).tools;
  for (const environment of [
    { id: 'other', connection: 'ssh', runtime: 'workspace' },
    { id: 'local', connection: 'local', runtime: 'container' },
  ] as const) {
    await assert.rejects(tool.run({
      signal: new AbortController().signal,
      capabilities: async () => ({ ...environment, programs: [] }),
      inputs: [], read: () => assert.fail('should not read an input'),
    }), /require the local workspace/);
  }
});

test('a hung handler times out and cannot publish a late result', async t => {
  const pending = Promise.withResolvers<void>();
  const registry = new ToolRegistry().register(defineTool('text_stats', 'slow test', async () => {
    await pending.promise;
    return { text: '{}', media: 'application/json' };
  }));
  const env = { registry, capabilities: new Set(['text.revisions']) };
  const host = await createHost(env, () => {}, 1);
  t.after(() => host.app.close());
  const origin = await host.app.listen({ host: '127.0.0.1', port: 0 });
  const sdk = connect(host.register(await loadPackage(writing, env)).connection(origin));
  const run = await sdk.run('text_stats', (await sdk.project()).revisions[0]);
  const end = (await Array.fromAsync(sdk.subscribe(run.id, AbortSignal.timeout(10000)))).at(-1);
  assert.equal(end?.status, 'failed');
  assert.equal(end.reason, 'tool_timeout');
  pending.resolve();
  await assert.rejects(sdk.artifact(run.id), { code: 'artifact_unavailable' });
});
