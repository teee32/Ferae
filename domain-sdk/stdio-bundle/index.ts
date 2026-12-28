import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { limits, toolSchema, type ExecutionTool } from '../../server/platform/execution/schema.js';
import { pluginSchema } from '../../server/plugins/adapters.js';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { digest } from '../../server/research/text.js';
import { MiB, readLocal, readLock, verifiedArchive } from './offline.js';
import { checkClosure, release, requireCheck, reviewRelease, type PackageInfo } from './review.js';

const lockSchema = z.strictObject({
  name: z.string().regex(/^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
  entry: toolSchema.shape.entry.regex(/\.[cm]?js$/), server: release.shape.name,
  releases: z.array(release).min(1).max(17),
});
export type StdioLock = z.infer<typeof lockSchema>;

function checked(input: unknown) {
  const parsed = lockSchema.safeParse(input);
  requireCheck(parsed.success, 'Expected an explicit lock with exact stable npm releases and SHA-512 integrity');
  return parsed.data;
}

export async function readStdioLock(path: string): Promise<StdioLock> {
  return checked(await readLock(path));
}

/** Offline conversion only. The caller controls the cache, never an npm manifest. */
export async function bundleStdio(input: StdioLock, cache: string) {
  const lock = checked(input);
  const { name, server, entry, releases } = lock;
  releases.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const root = releases.find(item => item.name === server);
  requireCheck(root && new Set(releases.map(r => r.name)).size === releases.length, 'Missing server or duplicate release');
  const files = new Map<string, Buffer>();
  const packages = new Map<string, PackageInfo>();
  const dependencies: ExecutionTool['dependencies'] = [];
  const reviewed = [];
  const used = new Set<string>();
  let total = 0, expanded = 0, count = 0;
  for (const pin of releases) {
    const key = pin.name.replace('/', '_') + '-' + pin.version + '.tgz';
    requireCheck(!used.has(key), 'Ambiguous cache filename');
    used.add(key);
    const bytes = await readLocal(join(cache, key), 16 * MiB);
    requireCheck((total += bytes.length) <= 64 * MiB, 'Archive inputs exceed 64 MiB');
    requireCheck('sha512-' + createHash('sha512').update(bytes).digest('base64') === pin.integrity, 'Release integrity mismatch');
    const tree = await unpackPlugin(bytes, key);
    const { pkg, licenses, scripts } = reviewRelease(tree, pin, pin === root);
    packages.set(pin.name, pkg);
    const sha256 = digest(bytes);
    reviewed.push({ ...pin, sha256, license_files: licenses, ignored_script_count: scripts.length });
    if (pin === root) {
      const bins = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {});
      requireCheck(bins.some(bin => bin.replace(/^\.\//, '') === entry), 'Entry must match a published npm bin');
      for (const [path, data] of tree) files.set(path.slice('package/'.length), data);
    } else {
      for (const data of tree.values()) {
        requireCheck(++count <= 4096 && (expanded += data.length) <= limits.dependencyBytes, 'Expanded dependencies exceed limits');
      }
      const path = 'deps/dependency' + dependencies.length + '.tgz';
      files.set(path, bytes);
      dependencies.push({ name: pin.name, version: pin.version, path, sha256 });
    }
  }
  checkClosure(server, packages);
  const tool = { name, entry, runtime: 'node', stdio: true, dependencies };
  files.set('plugin.json', Buffer.from(JSON.stringify({
    $schema: pluginSchema, name, version: root.version,
    extensions: { 'ferae-execution': { schema_version: 1, tools: [tool] } },
  })));
  const { zip, ...facts } = await verifiedArchive(files, 'node', true);
  return { zip, review: {
    name, version: root.version, server, entry, ...facts,
    dependency_files: count, dependency_bytes: expanded, network: 'none', executed: false, releases: reviewed,
  } };
}
