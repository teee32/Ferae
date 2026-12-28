import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const help = `npm run domain -- init DIR [--name my-domain] [--reading]
  Use an empty directory. The default HTML starter runs in the local dev host.
  --reading creates an isolated Ferae Worker for check and pack. Its name defaults to the directory name.
npm run domain -- check DIR... [--tools HOST.mjs | --programs]
npm run domain -- dev DIR... [--tools HOST.mjs] [--port 4179]
npm run domain -- smoke DIR [--tools HOST.mjs] [--tool text_stats]
npm run domain -- pack DIR --out package.zip [--programs]`;

async function main() {
  const { positionals: [command, ...dirs], values } = parseArgs({
    allowPositionals: true, options: {
      name: { type: 'string' }, reading: { type: 'boolean' }, tools: { type: 'string' }, tool: { type: 'string' },
      programs: { type: 'boolean' }, port: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(help);
  if (!dirs.length || !['init', 'check', 'dev', 'smoke', 'pack'].includes(command) ||
      (dirs.length > 1 && !['dev', 'check'].includes(command))) throw new Error(help);
  if (values.reading && command !== 'init') throw new Error('--reading is only for init');
  if (values.programs && (!['check', 'pack'].includes(command) || values.tools)) {
    throw new Error('--programs is only for static check and pack, without --tools');
  }
  const dir = resolve(dirs[0]);
  if (command === 'init') {
    const name = values.name ?? (values.reading ? basename(dir) : 'my-domain');
    if (!/^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name))
      throw new Error('Invalid --name: ' + name + '. Use a package name such as --name my-notes');
    await mkdir(dir, { recursive: true });
    if (!(await lstat(dir)).isDirectory() || (await readdir(dir)).length) throw new Error('Expected empty directory: ' + dir);
    const template = fileURLToPath(new URL(values.reading ? './examples/isolated-writing/' : './examples/writing/', import.meta.url));
    const manifest = JSON.parse(await readFile(join(template, 'plugin.json'), 'utf8'));
    const path = join(dir, 'plugin.json');
    await writeFile(path, JSON.stringify({ ...manifest, name }, null, 2) + '\n', { flag: 'wx' });
    const entries = values.reading ? ['ui/main.js'] : (await readdir(template)).filter(entry => entry !== 'plugin.json');
    for (const entry of entries) {
      await cp(join(template, entry), join(dir, entry), { recursive: true, force: false, errorOnExist: true });
    }
    return console.log('Created ' + path);
  }
  const { archivePlugin, loadPackage } = await import('./dev/package.js');
  if (command === 'pack') {
    if (!values.out) throw new Error('Specify --out package.zip');
    const { zip, files } = await archivePlugin(dir, values.programs);
    await writeFile(values.out, zip, { flag: 'wx' });
    return console.log(values.out, [...files.keys()]);
  }
  // Match pack byte for byte before loading any local tool implementation.
  // This checks metadata and archive integrity, never runtime availability.
  if (command === 'check' && values.programs) {
    const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
    for (const path of dirs) {
      const { zip, files, model } = await archivePlugin(resolve(path), true);
      const frontend = model.domain?.frontend;
      const program = model.execution;
      console.log(JSON.stringify({
        name: model.name, version: model.version, format: model.format,
        archive_sha256: sha(zip), files: files.size,
        frontend: frontend && { entry: frontend, sha256: sha(files.get(frontend)!) },
        domain: model.domain, network: program?.network,
        programs: program?.tools.map(({ name, runtime, entry, inputs, outputs, stdio, timeout_ms, dependencies }) => ({
          name, runtime, entry, inputs, outputs, stdio, timeout_ms, dependencies,
          ...(runtime !== 'cli' && { sha256: sha(files.get(entry)!) }),
        })) ?? [],
        diagnostics: [...model.diagnostics, ...program?.diagnostics ?? []],
        unsupported: model.unsupported, executed: false,
      }));
    }
    return;
  }
  const { localTools } = await import('./dev/tools.js');
  const env = await localTools();
  if (values.tools) {
    // Host code is an explicit operator input. Never import a module from a manifest.
    const { defineTool } = await import('./tools.js');
    const module = await import(pathToFileURL(resolve(values.tools)).href);
    await module.default(env.registry, defineTool);
  }
  const packages = [];
  for (const path of dirs) {
    try {
      const pkg = await loadPackage(resolve(path), env);
      for (const warning of pkg.warnings) console.warn(path, warning);
      console.log(pkg.name, 'API v1', { tools: pkg.tools, capabilities: pkg.capabilities });
      packages.push(pkg);
    } catch (error) { throw new Error(path + ': ' + (error as Error).message); }
  }
  if (command === 'check') return;
  const { createHost } = await import('./dev/host.js');
  const host = await createHost(env);
  const entries = packages.map(pkg => ({ pkg, session: host.register(pkg) }));
  const origin = await host.app.listen({ host: '127.0.0.1', port: Number(values.port ?? 0) });
  if (command === 'dev') {
    for (const { pkg, session } of entries) {
      console.log(pkg.name, pkg.domain.frontend ? session.url(origin) : 'headless · use smoke');
    }
    return;
  }
  try {
    const { connect } = await import('./client.js');
    const { session, pkg } = entries[0];
    const client = connect(session.connection(origin));
    const doc = (await client.project()).revisions[0];
    const tool = values.tool ?? pkg.tools[0] ?? pkg.domain.tools[0]?.name;
    if (!tool) throw new Error('No declared tool');
    const run = await client.run(tool, doc);
    for await (const event of client.subscribe(run.id)) {
      if (event.status === 'failed' || event.status === 'cancelled') throw new Error(pkg.name + ' / ' + tool + ' / ' + event.id + ': ' + (event.reason ?? event.status));
    }
    console.log((await client.artifact(run.id)).text);
  } finally { await host.app.close(); }
}

main().catch(error => {
  console.error(error.code ?? 'domain', error.message);
  process.exitCode = 1;
});
