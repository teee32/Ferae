import { join } from 'node:path';
import { z } from 'zod';
import { hash, limits, toolSchema, type ExecutionTool } from '../../server/platform/execution/schema.js';
import { pluginSchema } from '../../server/plugins/adapters.js';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { digest } from '../../server/research/text.js';
import { MiB, readLocal, readLock, requireCheck, verifiedArchive } from '../stdio-bundle/offline.js';
import { canonical, checkRequirements, stable, type Distribution } from './requirements.js';
import { reviewWheel, verifyCommand } from './wheel.js';

const distribution = z.string().max(128).regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i);
const wheel = z.strictObject({
  name: distribution, version: z.string().regex(stable), sha256: hash,
  file: z.string().max(240).regex(/^[a-zA-Z0-9][\w.-]*\.whl$/),
});
const schema = z.strictObject({
  name: z.string().regex(/^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
  python: z.string().regex(/^3\.1[1-9]$/), distribution, wheels: z.array(wheel).min(1).max(16),
  command: z.string().max(128).regex(/^[a-zA-Z0-9][\w.-]*$/),
  target: z.string().max(256).regex(/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*:[a-zA-Z_]\w*$/),
  inputs: toolSchema.shape.inputs.unwrap(), outputs: toolSchema.shape.outputs.unwrap(),
  args: toolSchema.shape.args.unwrap(),
});
export type PythonLock = z.infer<typeof schema>;

function checked(input: unknown) {
  const result = schema.safeParse(input);
  requireCheck(result.success, 'Expected an explicit Python version, entry, file scope, arguments and SHA-256 wheel pins');
  const lock = result.data;
  const files = new Set([...lock.inputs.map(f => '/input/' + f), ...lock.outputs.map(f => '/output/' + f)]);
  for (const arg of lock.args) {
    requireCheck(files.has(arg) || /^-{0,2}[a-z0-9_][\w.-]*(?:=[\w-]+)?$/i.test(arg), 'Invalid argument or undeclared path');
  }
  requireCheck([...files].every(path => lock.args.includes(path)), 'Unused file grant');
  return lock;
}

export async function readPythonLock(path: string): Promise<PythonLock> {
  return checked(await readLock(path));
}

// Equivalent to a console_scripts wrapper, except the interpreter target is
// pinned and both identifiers have already passed strict ASCII validation.
function wrapper({ target, command, python }: PythonLock) {
  const [module, callable] = target.split(':');
  const keywords = new Set('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(' '));
  requireCheck(![...module.split('.'), callable].some(part => keywords.has(part)), 'Invalid Python identifier');
  return Buffer.from([
    'import sys',
    'if sys.version_info[:2] != (' + python.replace('.', ', ') + '):',
    '    raise SystemExit("Unexpected Python version")',
    'sys.argv[0] = ' + JSON.stringify(command),
    'from ' + module + ' import ' + callable + ' as _entry',
    'raise SystemExit(_entry())', '',
  ].join('\n'));
}

/** Convert already reviewed local wheels, without invoking Python or pip. */
export async function bundlePython(input: PythonLock, cache: string) {
  const lock = checked(input);
  const { name, python, command, target, wheels, args, inputs, outputs } = lock;
  const server = canonical(lock.distribution);
  const root = wheels.find(pin => canonical(pin.name) === server);
  requireCheck(root && new Set(wheels.map(p => canonical(p.name))).size === wheels.length &&
    new Set(wheels.map(p => p.file)).size === wheels.length, 'Missing distribution or duplicate wheel');
  wheels.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  const files = new Map<string, Buffer>();
  const dependencies: ExecutionTool['dependencies'] = [];
  const packages = new Map<string, Distribution>();
  const roots = new Set<string>();
  const releases = [];
  let total = 0, count = 0, expanded = 0;
  for (const pin of wheels) {
    const bytes = await readLocal(join(cache, pin.file), 16 * MiB);
    requireCheck((total += bytes.length) <= 64 * MiB, 'Archive inputs exceed 64 MiB');
    requireCheck(digest(bytes) === pin.sha256, 'Wheel SHA-256 mismatch');
    const tree = await unpackPlugin(bytes, 'wheel.zip');
    for (const data of tree.values()) {
      requireCheck(++count <= 4096 && (expanded += data.length) <= limits.dependencyBytes, 'Expanded wheels exceed limits');
    }
    const { dir, roots: modules, licenses, distribution } = reviewWheel(tree, pin);
    if (pin === root) verifyCommand(tree, dir, command, target);
    for (const key of modules) {
      requireCheck(!roots.has(key), 'Overlapping wheel module roots');
      roots.add(key);
    }
    const path = 'wheels/' + pin.file;
    packages.set(canonical(pin.name), distribution);
    files.set(path, bytes);
    dependencies.push({ name: pin.name, version: pin.version, sha256: pin.sha256, path });
    releases.push({ ...pin, license_files: licenses });
  }
  checkRequirements(server, python, packages);
  const entry = 'scripts/console.py';
  files.set(entry, wrapper(lock));
  const tool = { name, runtime: 'python', entry, args, inputs, outputs, dependencies };
  files.set('plugin.json', Buffer.from(JSON.stringify({
    $schema: pluginSchema, name, version: root.version,
    extensions: { 'ferae-execution': { schema_version: 1, network: 'none', tools: [tool] } },
  })));
  const { zip, ...facts } = await verifiedArchive(files, 'python', false);
  return { zip, review: {
    name, version: root.version, python, command, target, entry, inputs, outputs, ...facts,
    dependency_files: count, dependency_bytes: expanded, network: 'none', executed: false, releases,
  } };
}
