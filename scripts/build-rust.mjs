import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { collectRustLicenses } from './collect-rust-licenses.mjs';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = `${process.platform}-${process.arch}`;
if (!['linux-x64', 'darwin-arm64', 'win32-x64'].includes(target)) throw new Error('Build Rust binaries on a supported target runner');
const output = resolve(process.env.FERAE_RUST_OUTPUT || process.env.VIBE_RUST_OUTPUT || join(repo, 'work', 'rust', target));
const windowsTarget = process.platform === 'win32' ? 'x86_64-pc-windows-msvc' : null;
const buildEnv = { ...process.env };
if (windowsTarget && (buildEnv.RUSTFLAGS || buildEnv.CARGO_ENCODED_RUSTFLAGS)) throw new Error('Use CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS for Windows release flags; global flags override the required static CRT');
if (windowsTarget) {
  delete buildEnv.RUSTFLAGS;
  delete buildEnv.CARGO_ENCODED_RUSTFLAGS;
  buildEnv.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS = ((buildEnv.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS || '') + ' -C target-feature=+crt-static').trim();
}
async function run(command, args) {
  await new Promise((accept, reject) => { const child = spawn(command, args, { cwd: repo, env: buildEnv, stdio: 'inherit' }); child.once('error', reject); child.once('exit', code => code === 0 ? accept() : reject(new Error(`${command} exited ${code}`))); });
}
const execute = promisify(execFile);
const triple = windowsTarget ?? (process.platform === 'darwin' ? 'aarch64-apple-darwin' : 'x86_64-unknown-linux-gnu');
const metadata = JSON.parse((await execute('cargo', ['metadata', '--locked', '--format-version', '1', '--filter-platform', triple], { cwd: repo, env: buildEnv, maxBuffer: 16 * 1024 * 1024 })).stdout);
// Rust includes source paths in panic messages even after stripping debug information.
const registryRoots = new Set(metadata.packages.filter(pkg => pkg.source?.startsWith('registry+'))
  .map(pkg => dirname(dirname(pkg.manifest_path))));
const remap = [
  // Apple ld hashes debug-map object paths before stripping them. Omit the
  // working directory prefix so the UUID and signed pages survive relocation.
  ...(process.platform === 'darwin' ? ['-Clink-arg=-Wl,-reproducible', '-Clink-arg=-Wl,-oso_prefix,.'] : []),
  `--remap-path-prefix=${metadata.workspace_root}=.`,
  ...Array.from(registryRoots, root => `--remap-path-prefix=${root}=cargo-registry`),
];
const forPathComparison = value => windowsTarget ? value.replaceAll('\\', '/').toLowerCase() : value;
const homeDirectory = homedir();
const homePrefix = forPathComparison(homeDirectory);
const privateSourceRoots = [metadata.workspace_root, ...registryRoots].map(forPathComparison)
  .filter(root => dirname(homeDirectory) !== homeDirectory && (root === homePrefix || root.startsWith(homePrefix + '/')));
const buildArgs = ['build', '--locked', '--release', '--workspace', ...(windowsTarget ? ['--target', windowsTarget] : [])];
if (buildEnv.CARGO_ENCODED_RUSTFLAGS !== undefined || buildEnv.RUSTFLAGS !== undefined) {
  // Cargo's encoded form keeps each path, including spaces, in one rustc argument.
  const previous = buildEnv.CARGO_ENCODED_RUSTFLAGS ?? (buildEnv.RUSTFLAGS.match(/\S+/gu) ?? []).join('\x1f');
  buildEnv.CARGO_ENCODED_RUSTFLAGS = [previous, ...remap].filter(Boolean).join('\x1f');
} else {
  const targetFlags = `CARGO_TARGET_${triple.toUpperCase().replaceAll('-', '_')}_RUSTFLAGS`;
  const setting = buildEnv[targetFlags] ? `target.${triple}.rustflags` : 'build.rustflags';
  buildArgs.push('--config', setting + '=' + JSON.stringify(remap));
}
await run('cargo', buildArgs);
const checked = [];
for (const name of ['ferae-processing-worker', 'ferae-pdf-service']) {
  const filename = name + (process.platform === 'win32' ? '.exe' : '');
  const source = join(resolve(process.env.CARGO_TARGET_DIR || join(repo, 'target')), ...(windowsTarget ? [windowsTarget] : []), 'release', filename);
  const bytes = await readFile(source);
  if (privateSourceRoots.length) {
    const contents = forPathComparison(bytes.toString('utf8'));
    if (privateSourceRoots.some(root => contents.includes(root))) throw new Error(`${name} contains a private build-machine source path`);
  }
  checked.push({ name, filename, bytes });
}
await mkdir(output, { recursive: true });
const sysroot = (await execute('rustc', ['--print', 'sysroot'], { cwd: repo, env: buildEnv })).stdout.trim();
const notices = await collectRustLicenses({ metadata, lockPath: join(repo, 'Cargo.lock'), output: join(output, 'licenses'), toolchainDocs: join(sysroot, 'share', 'doc', 'rust'), target });
const binaries = [];
for (const { name, filename, bytes } of checked) {
  const destination = join(output, filename);
  await writeFile(destination, bytes); await chmod(destination, 0o755);
  binaries.push({ name, file: filename, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
}
const toolchain = await readFile(join(repo, 'rust-toolchain.toml'), 'utf8');
const lock = createHash('sha256').update(await readFile(join(repo, 'Cargo.lock'))).digest('hex');
await writeFile(join(output, 'manifest.json'), JSON.stringify({ version: 1, target, protocol_version: 1, windows_crt: windowsTarget ? 'static' : null, toolchain: toolchain.trim(), cargo_lock_sha256: lock, binaries, license_packages: notices.package_count, license_files: notices.files.map(file => ({ ...file, file: 'licenses/' + file.file })) }, null, 2) + '\n');
console.log(`Rust release binaries staged for ${target}`);
