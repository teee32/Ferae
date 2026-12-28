import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function digest(path) {
  const hash = createHash('sha256'); let size = 0;
  for await (const chunk of createReadStream(path)) { size += chunk.length; hash.update(chunk); }
  return { size, sha256: hash.digest('hex') };
}
export async function collectRustLicenses({ metadata, lockPath, output, registryPrefix = '', registryRoot = '', toolchainDocs, target }) {
  const locked = new Map(); const lock = await readFile(lockPath, 'utf8');
  for (const section of lock.split('[[package]]').slice(1)) {
    const name = /^name = "([^"]+)"/m.exec(section)?.[1]; const version = /^version = "([^"]+)"/m.exec(section)?.[1];
    const checksum = /^checksum = "([a-f0-9]{64})"/m.exec(section)?.[1];
    if (name && version && checksum) locked.set(name + '@' + version, checksum);
  }
  if (!Array.isArray(metadata.packages) || !metadata.resolve?.nodes || !target || !toolchainDocs) throw new Error('Complete target-filtered Cargo metadata and toolchain notices are required');
  const used = new Set(metadata.resolve.nodes.map(node => node.id));
  // This is a generated build-output directory supplied by the caller.
  await rm(output, { recursive: true, force: true }); await mkdir(output, { recursive: true });
  const packages = []; const files = [];
  async function copyNotice(source, destination) {
    const path = join(output, destination); await mkdir(dirname(path), { recursive: true }); await copyFile(source, path);
    const record = { file: destination.replaceAll('\\', '/'), ...await digest(path) }; files.push(record); return record;
  }
  for (const pkg of metadata.packages.filter(pkg => pkg.source && used.has(pkg.id)).sort((a, b) => (a.name + '@' + a.version).localeCompare(b.name + '@' + b.version, 'en'))) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(pkg.name) || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(pkg.version)) throw new Error('Invalid Cargo package identity');
    const checksum = locked.get(pkg.name + '@' + pkg.version);
    if (!checksum) throw new Error(`No locked registry checksum for ${pkg.name}@${pkg.version}`);
    let manifest = pkg.manifest_path;
    if (registryPrefix && registryRoot) {
      const prefix = registryPrefix.replaceAll('\\', '/').replace(/\/$/, '') + '/';
      if (!manifest.replaceAll('\\', '/').startsWith(prefix)) throw new Error('Cargo source is outside the copied registry');
      manifest = join(registryRoot, manifest.replaceAll('\\', '/').slice(prefix.length));
    }
    const sourceRoot = await realpath(dirname(manifest)); const notices = []; let hasLicenseNotice = false;
    const licenseRelative = pkg.license_file ? relative(dirname(pkg.manifest_path), resolve(dirname(pkg.manifest_path), pkg.license_file)) : null;
    if (licenseRelative && (licenseRelative.startsWith('..') || isAbsolute(licenseRelative))) throw new Error('Declared Cargo license is outside its package');
    const declaredLicense = licenseRelative ? resolve(sourceRoot, licenseRelative) : null;
    async function walk(directory, prefix = '', licenseDirectory = false) {
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
        const path = join(directory, entry.name); const rel = prefix + entry.name;
        const namedLicense = /^(licen[cs]es?|copying|notices?|copyright)(?:[._-]|$)/i.test(entry.name);
        const namedNotice = namedLicense || /^authors(?:[._-]|$)/i.test(entry.name);
        if (entry.isDirectory()) { if (entry.name !== '.git' && entry.name !== 'target') await walk(path, rel + '/', licenseDirectory || namedLicense); }
        else if (licenseDirectory || namedNotice || declaredLicense === resolve(path)) {
          const canonical = await realpath(path); const boundary = relative(sourceRoot, canonical);
          if (boundary.startsWith('..') || isAbsolute(boundary) || !(await stat(canonical)).isFile()) throw new Error('Cargo license file escapes its package');
          notices.push(await copyNotice(canonical, `crates/${pkg.name}-${pkg.version}/${rel}`));
          if (licenseDirectory || namedLicense || declaredLicense === resolve(path)) hasLicenseNotice = true;
        }
      }
    }
    await walk(sourceRoot);
    if (!hasLicenseNotice) throw new Error(`The locked package lacks redistributable license/NOTICE files: ${pkg.name}@${pkg.version}`);
    packages.push({ name: pkg.name, version: pkg.version, source: pkg.source, source_sha256: checksum, repository: pkg.repository ?? null, license_expression: pkg.license ?? null, license_file: licenseRelative?.replaceAll('\\', '/') ?? null, notices });
  }
  const rustNotices = [];
  async function toolchain(directory, prefix = '') {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const path = join(directory, entry.name); const rel = prefix + entry.name;
      if (entry.isDirectory()) { if (entry.name === 'licenses' || prefix.startsWith('licenses/')) await toolchain(path, rel + '/'); }
      else if (/^COPYRIGHT(?:-library)?\.html$/i.test(entry.name) || prefix.startsWith('licenses/') || /^(license|notice)(?:[._-]|$)/i.test(entry.name)) rustNotices.push(await copyNotice(path, 'rust-toolchain/' + rel));
    }
  }
  await toolchain(toolchainDocs);
  if (!rustNotices.some(file => file.file.endsWith('/COPYRIGHT-library.html'))) throw new Error('Rust standard-library copyright notices are missing');
  const inventory = { version: 1, target, scope: 'Target-filtered locked Cargo dependency graph, including build and proc-macro dependencies', cargo_lock_sha256: createHash('sha256').update(lock).digest('hex'), workspace: metadata.packages.filter(pkg => metadata.workspace_members.includes(pkg.id)).map(pkg => ({ name: pkg.name, version: pkg.version, license_expression: pkg.license ?? null })), packages, rust_toolchain_notices: rustNotices };
  await writeFile(join(output, 'inventory.json'), JSON.stringify(inventory, null, 2) + '\n');
  files.push({ file: 'inventory.json', ...await digest(join(output, 'inventory.json')) });
  return { package_count: packages.length, files };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [metadataPath, lockPath, output, registryPrefix, registryRoot, toolchainDocs, target = `${process.platform}-${process.arch}`] = process.argv.slice(2);
  if (!metadataPath || !lockPath || !output) throw new Error('Usage: node scripts/collect-rust-licenses.mjs METADATA LOCK OUTPUT REGISTRY_PREFIX REGISTRY_ROOT TOOLCHAIN_DOCS TARGET');
  const result = await collectRustLicenses({ metadata: JSON.parse(await readFile(metadataPath, 'utf8')), lockPath, output, registryPrefix, registryRoot, toolchainDocs, target });
  console.log(`Collected ${result.package_count} locked third-party packages and ${result.files.length} checked Rust notice files.`);
}
