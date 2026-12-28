import { HttpError } from '../../errors.js';
import { invalid, json, readText, type Files } from '../../plugins/adapter-input.js';
import { unpackPlugin } from '../../plugins/archive.js';
import { cliPrograms, limits, type ExecutionTool } from './manifest.js';

function wheel(tree: Files, name: string, version: string) {
  const records = [...tree.keys()].filter(k => /^[^/]+\.dist-info\/METADATA$/u.test(k));
  if (records.length !== 1) invalid('需要单个 wheel 元数据目录');
  const [file] = records;
  const metadata = readText(tree, file).split('\n\n', 1)[0];
  const header = readText(tree, file.replace(/METADATA$/u, 'WHEEL'));
  const normalized = (value: string) => value.toLowerCase().replace(/[-_.]+/gu, '-');
  if (normalized(/^Name:\s*(.+)$/imu.exec(metadata)?.[1] ?? '') !== normalized(name)
      || /^Version:\s*(.+)$/imu.exec(metadata)?.[1] !== version
      || !/^Wheel-Version: 1\.\d+$/mu.test(header) || !/^Root-Is-Purelib: true$/imu.test(header)
      || !/^Tag: py3-none-any$/mu.test(header)) invalid('wheel 名称、版本或平台不匹配');
  for (const key of tree.keys()) {
    if (/(?:^|\/)(?:[^/]+\.data\/|__pycache__\/)|\.(?:pth|so|pyd|pyc)$/iu.test(key)) {
      invalid('仅允许纯 Python 模块，不支持安装脚本、路径文件或原生扩展');
    }
  }
}

// Reuse the package archive limits and path/link checks. Extract only into a
// private read-only module tree. No setup.py, package lifecycle, registry or shell.
async function dependencies(files: Files, tool: ExecutionTool, check: () => Promise<void>) {
  const tree = new Map<string, Buffer>();
  let size = 0;
  for (const { name, path, version } of tool.dependencies) {
    await check();
    const python = tool.runtime === 'python';
    const entries = await unpackPlugin(files.get(path)!, python ? 'dependency.zip' : path);
    if (python) wheel(entries, name, version);
    else {
      const manifest = json(entries, 'package/package.json');
      if (manifest.name !== name || manifest.version !== version) invalid('npm 包名称或版本不匹配');
    }
    for (const [key, bytes] of entries) {
      if (!python && (!key.startsWith('package/') || /(?:^|\/)node_modules\//u.test(key))) {
        invalid('npm 依赖必须是独立的 package/ 包');
      }
      const dest = python ? 'python/' + key : 'node_modules/' + name + '/' + key.slice('package/'.length);
      if (tree.has(dest)) invalid('执行依赖的文件路径冲突');
      if (tree.size >= 4096 || (size += bytes.length) > limits.dependencyBytes) invalid('执行依赖解包后超限');
      tree.set(dest, bytes);
    }
  }
  return tree;
}

export function snapshotInputs(tool: ExecutionTool, inputs: Record<string, Uint8Array>) {
  let size = 0;
  if (Object.keys(inputs).length !== tool.inputs.length) invalid('执行输入与清单不匹配');
  return new Map(tool.inputs.map(name => {
    if (!Object.hasOwn(inputs, name) || !(inputs[name] instanceof Uint8Array)) invalid('缺少已授权的输入文件');
    if ((size += inputs[name].byteLength) > limits.inputBytes) {
      throw new HttpError(413, 'input_too_large', '执行输入超过限额');
    }
    return [name, Buffer.from(inputs[name])];
  }));
}

// Flatten filenames for the existing Environment contract. Neither archive
// paths nor task arguments become host paths or executable command lines.
export async function prepare(files: Files, inputs: Files, tool: ExecutionTool, check: () => Promise<void>) {
  const sources: Record<string, Buffer> = Object.create(null);
  const paths: string[] = [];
  function add(path: string, bytes: Buffer) {
    sources['f' + paths.length] = bytes;
    paths.push(path);
  }
  for (const [path, bytes] of files) {
    if (tool.dependencies.length && /(?:^|\/)node_modules\//u.test(path)) invalid('依赖不可被包内 node_modules 覆盖');
    add('plugin/' + path, bytes);
  }
  for (const [path, bytes] of inputs) add('input/' + path, bytes);
  for (const [path, bytes] of await dependencies(files, tool, check)) add(path, bytes);
  const { runtime, entry, args, outputs, stdio, timeout_ms } = tool;
  const request = { paths, runtime, entry, args, outputs, stdio, timeout_ms, cli: cliPrograms,
    output_bytes: limits.outputBytes, stream_bytes: limits.streamBytes };
  sources['request.json'] = Buffer.from(JSON.stringify(request));
  return sources;
}
