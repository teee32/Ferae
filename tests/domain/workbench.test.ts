// Isolated Workbench host. No external credentials or model service.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbench } from '../../server/workbench/http.js';
import { LocalEnvironment } from '../../server/workbench/environment.js';
import type { Extension } from '../../server/workbench/sdk.js';
import { connect, type Input } from '../../domain-sdk/client.js';
import { asExtension, defineTool } from '../../domain-sdk/tools.js';
import { loadPackage } from '../../domain-sdk/dev/package.js';
import { localExtension, localTools } from '../../domain-sdk/dev/tools.js';
import { pluginSchema } from '../../server/plugins/adapters.js';

test('Workbench persists SDK pins across sessions, extension removal and membership changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-workbench-'));
  const tokens = { owner: randomUUID(), editor: randomUUID() };
  const env = await localTools();
  if (process.env.FERAE_NGSPICE_TESTS === '1') {
    assert.ok(env.registry.get('ngspice'), env.reasons.get('ngspice') ?? 'Sandboxed ngspice unavailable');
  }
  const writing = await loadPackage('domain-sdk/examples/writing', env);
  const circuit = await loadPackage('domain-sdk/examples/circuit', env);
  const notes = localExtension(writing, env.registry);
  const spice = localExtension(circuit, env.registry);
  env.registry.register(defineTool('sdk_bars', 'Plot a numeric column', async (_, { text }) => {
    const bars = text.trim().split('\n').slice(1).map((line, i) => {
      const n = Number(line.split(',')[1]);
      assert.ok(Number.isFinite(n));
      return `<rect y="${i * 10}" height="8" width="${n}"/>`;
    });
    return { media: 'image/svg+xml', text: '<svg xmlns="http://www.w3.org/2000/svg">' + bars.join('') + '</svg>' };
  }));
  const chart = asExtension({ name: 'plots', title: 'table.csv', tools: ['sdk_bars'],
    domain: { inputs: ['text/csv'], outputs: ['image/svg+xml'] } }, env.registry);
  function backend(extensions: Extension[]) {
    return createWorkbench({ database: join(dir, 'test.sqlite'), extensions, tokens,
      environments: ['local'], host: new LocalEnvironment() });
  }
  const formats = [
    ['mechanics', 'model/stl', Buffer.from([0, 255, 1, 128, 0])],
    ['math', 'text/x-tex', Buffer.from('x^2')],
    ['notes', 'text/markdown', Buffer.from('# 观察')],
    ['tables', 'text/csv', Buffer.from('a,b\n1,2')],
  ] as const;
  const headless = await Promise.all(formats.map(async ([name, media]) => {
    const path = join(dir, name);
    await mkdir(path);
    const domain = { schema_version: 1, api_versions: [1], inputs: [media], outputs: [media], tools: [], capabilities: [] };
    await writeFile(join(path, 'plugin.json'), JSON.stringify({
      $schema: pluginSchema, name, extensions: { 'ferae-domain': domain },
    }));
    return localExtension(await loadPackage(path, env), env.registry);
  }));
  let app = backend([chart, notes, spice, ...headless]);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const listen = async () => (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
  let api = await listen();
  const headers = (actor: keyof typeof tokens) => ({ authorization: 'Bearer ' + tokens[actor], 'content-type': 'application/json' });
  const post = async (path: string, body: object, actor: keyof typeof tokens = 'owner') => {
    const res = await fetch(api + path, { method: 'POST', headers: headers(actor), body: JSON.stringify(body) });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data));
    return data;
  };
  const { id: space } = await post('/workspaces', { title: 'Joint project' });
  const root = '/workspaces/' + space;
  await post(root + '/access', { actor: 'editor', allow: true });
  async function open(title: string) {
    const session = await post(root + '/sessions', { title }, 'editor');
    return connect({ api, space, session: session.id, headers: headers('editor') });
  }
  const plotter = await open('Plots'), writer = await open('Notes');
  const plugins = await writer.extensions();
  for (const [id, media, bytes] of formats) {
    const registered = plugins.find(p => p.id === id)!;
    const name = id + '.input';
    assert.equal(registered.formats[name], media);
    const file = await writer.save({ name, media, base: null, content: bytes.toString('base64'), encoding: 'base64' });
    assert.deepEqual(Buffer.from(await plotter.download(file)), bytes);
  }
  const info = plugins.find(p => p.id === 'writing')!;
  assert.equal(info.version, '1.0.1');
  assert.equal(info.formats[writing.title], 'text/markdown');
  assert.equal(info.formats['text_stats.output'], 'application/json');
  const csv = await plotter.save({ name: 'table.csv', media: 'text/csv', base: null, content: 'x,y\na,15\nb,21', encoding: 'utf8' });
  async function invoke(tool: string, input: Input) {
    const run = await plotter.run(tool, input);
    const updates = await Array.fromAsync(plotter.subscribe(run.id));
    assert.equal(updates.at(-1)?.status, 'succeeded', updates.at(-1)?.reason);
    const events = await Array.fromAsync(plotter.events(run.id));
    assert.equal(events.at(-1)?.kind, 'succeeded');
    assert.deepEqual(await Array.fromAsync(plotter.events(run.id, events[0].seq)), events.slice(1));
    return plotter.artifact(run.id);
  }
  const v1 = await invoke('sdk_bars', csv);
  const link = ({ artifactId, id }: Input) => `[${artifactId}](${root}/versions/${id}/content)`;
  const note = await writer.save({ name: writing.title, media: 'text/markdown', base: null,
    encoding: 'utf8', content: '# Revision 1\n' + link(csv) + '\n' + link(v1) });
  const changed = await plotter.commit(csv, 'x,y\na,34\nb,21');
  await assert.rejects(plotter.commit(csv, 'stale'), { code: 'version_conflict' });
  const v2 = await invoke('sdk_bars', changed);
  assert.equal(v1.artifactId, v2.artifactId);
  assert.notEqual(v1.id, v2.id);
  assert.match((await writer.read(v1)).text, /width="15"/);
  assert.match(v2.text, /width="34"/);
  const choice = await writer.save({ name: 'handoff.md', media: 'text/markdown', base: null, encoding: 'utf8',
    content: 'Confirmed ' + link(v2) + '\n- [ ] Review axis labels' });
  if (env.registry.get('ngspice')) {
    const input = await writer.save({ name: circuit.title, media: 'text/x-spice', base: null, encoding: 'utf8', content: circuit.text });
    const simulation = await invoke('ngspice', input);
    assert.match(simulation.text, /voltage divider/i);
    assert.match(simulation.text, /\bout\s+3\.3333/i);
  }
  await app.close();
  app = backend([notes, spice]);
  api = await listen();
  const restored = await open('Resume');
  const snapshot = await restored.project();
  assert.equal(snapshot.heads[choice.name], choice.id);
  assert.ok((await restored.read(choice)).text.includes(link(v2)));
  assert.ok((await restored.read(note)).text.includes(link(v1)));
  assert.equal((await restored.read(changed)).text, changed.text);
  assert.equal(Buffer.from(await restored.download(v1)).toString(), v1.text);
  await assert.rejects(restored.run('sdk_bars', csv), { code: 'extension_unavailable' });
  const run = await restored.run('text_stats', note);
  assert.equal((await Array.fromAsync(restored.subscribe(run.id))).at(-1)?.status, 'succeeded');
  await post(root + '/access', { actor: 'editor', allow: false });
  await assert.rejects(restored.download(v1), { status: 404 });
  await assert.rejects(restored.project(), { status: 404 });
});
