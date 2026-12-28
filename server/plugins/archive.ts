import { pipeline } from 'node:stream/promises';
import { createGunzip, crc32 } from 'node:zlib';
import { extract } from 'tar-stream';
import { fromBufferPromise, parseExtraFields } from 'yauzl';
import { HttpError } from '../errors.js';

const MiB = 1024 * 1024;
const maxFiles = 2000;
const maxFileSize = 16 * MiB;
const maxTotal = 64 * MiB;

function invalid(reason: string): never {
  throw new HttpError(422, 'plugin_package_invalid', reason);
}
function tooLarge(): never {
  throw new HttpError(413, 'plugin_package_too_large', '插件文件大小、数量或路径深度超限');
}

// No archive entry is passed to a filesystem API. Directory aliases are checked
// even when the archive contains only their children and no directory headers.
class PackageFiles {
  readonly files = new Map<string, Buffer>();
  private readonly names = new Map<string, { path: string; directory: boolean; explicit: boolean }>();
  private total = 0;
  private entries = 0;

  async add(raw: string, directory: boolean, size: number, open: () => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>, checksum?: number) {
    if (!Number.isSafeInteger(size) || size < 0 || (directory && size !== 0)) invalid('归档条目大小无效');
    if (++this.entries > 2 * maxFiles || size > maxFileSize || (this.total += size) > maxTotal) tooLarge();
    if (!directory && this.files.size >= maxFiles) tooLarge();
    let path = raw.replace(/^\.\//u, '');
    if (directory && path.endsWith('/')) path = path.slice(0, -1);
    if (path.length > 4096) tooLarge();
    if (directory && (raw === './' || raw === '.')) {
      if (this.names.has('')) invalid('插件根目录重复');
      this.names.set('', { path: '', directory, explicit: true });
      path = '';
    } else if (!path) invalid('插件路径为空');
    const parts = path ? path.split('/') : [];
    if (parts.length > 12) tooLarge();
    if (/[\\:\uFFFD]/u.test(path) || Array.from(path).some(char => char.charCodeAt(0) < 32)) invalid('插件路径含非法字符');
    let prefix = '';
    for (const [i, part] of parts.entries()) {
      if (!part || part === '.' || part === '..' || Buffer.byteLength(part) > 255) invalid('插件路径必须是包内相对路径');
      prefix = prefix ? prefix + '/' + part : part;
      const key = prefix.normalize('NFC').toUpperCase().normalize('NFC');
      const prior = this.names.get(key);
      const explicit = i === parts.length - 1;
      const dir = !explicit || directory;
      if (prior && (prior.path !== prefix || prior.directory !== dir || (prior.explicit && explicit))) invalid('插件含重名或冲突的路径');
      this.names.set(key, { path: prefix, directory: dir, explicit: explicit || !!prior?.explicit });
    }

    const content = Buffer.alloc(size);
    let written = 0;
    for await (const chunk of await open()) {
      if (!(chunk instanceof Uint8Array) || written + chunk.byteLength > size) invalid('解压内容超过声明的大小');
      content.set(chunk, written);
      written += chunk.byteLength;
    }
    if (written !== size || (checksum !== undefined && crc32(content) !== checksum)) invalid('归档内容大小或校验和不符');
    if (!directory) this.files.set(path, content);
  }
}

async function unpackZip(data: Buffer, files: PackageFiles) {
  const zip = await fromBufferPromise(data, { strictFileNames: true, validateEntrySizes: true });
  try {
    if (zip.entryCount > 2 * maxFiles) tooLarge();
    let compressed = 0;
    for await (const entry of zip.eachEntry()) {
      const attrs = entry.externalFileAttributes;
      const mode = (attrs >>> 16) & 0o170000;
      const directory = entry.fileName.endsWith('/');
      if ((mode && mode !== (directory ? 0o040000 : 0o100000)) || (attrs & 0x408) || (!directory && (attrs & 0x10))) {
        invalid('ZIP 仅接受普通文件和目录');
      }
      if ((entry.generalPurposeBitFlag & ~0x80e) || ![0, 8].includes(entry.compressionMethod)) invalid('不支持此 ZIP 编码');
      const local = await zip.readLocalFileHeaderPromise(entry);
      if (!entry.fileNameRaw.equals(local.fileName) || !entry.fileNameRaw.equals(Buffer.from(entry.fileName)) ||
          local.generalPurposeBitFlag !== entry.generalPurposeBitFlag || local.compressionMethod !== entry.compressionMethod ||
          (!(entry.generalPurposeBitFlag & 8) && (local.crc32 !== entry.crc32 || local.compressedSize !== entry.compressedSize || local.uncompressedSize !== entry.uncompressedSize))) {
        invalid('ZIP 本地文件头与目录不符');
      }
      // Alternate Unix file types, link targets and path overrides are not portable.
      const fields = [...entry.extraFields, ...parseExtraFields(local.extraField)];
      if (fields.some(field => [0x000d, 0x756e, 0x7075].includes(field.id))) invalid('ZIP 含不支持的扩展属性');
      if ((compressed += entry.compressedSize) > data.length) invalid('ZIP 条目重叠');
      await files.add(entry.fileName, directory, entry.uncompressedSize, () => zip.openReadStreamPromise(entry), entry.crc32);
    }
  } finally { zip.close(); }
}

// Validate lengths before handing PAX metadata to the parser and forbid
// overrides of stream layout, links and sparse files. Git archives add a
// global comment containing the commit hash. Paths are local only.
function checkPax(body: Buffer, global: boolean) {
  const keys = new Set<string>();
  while (body.length) {
    const length = /^([1-9]\d{0,4}) /u.exec(body.toString('latin1', 0, 6));
    if (!length) invalid('PAX 记录长度无效');
    const size = Number(length[1]);
    if (size > body.length || size <= length[0].length || body[size - 1] !== 10) invalid('PAX 记录无效');
    const record = body.toString('utf8', length[0].length, size - 1);
    const separator = record.indexOf('=');
    const key = record.slice(0, separator);
    const allowed = ['comment', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'].includes(key) || (!global && key === 'path');
    if (!allowed || separator <= 0 || keys.has(key) || record.includes('\0')) invalid('不支持此 PAX 属性');
    keys.add(key);
    body = body.subarray(size);
  }
}

// The tar parser interprets NUL as an end marker and consumes metadata without
// exposing it as an entry. Guard those frames while the gzip stream inflates.
async function* checkedTar(chunks: AsyncIterable<Buffer>) {
  let pending: Buffer = Buffer.alloc(0);
  let remaining = 0;
  let inflated = 0;
  let endBlocks = 0;
  let awaitingFile = false;
  let headers = 0;
  for await (const chunk of chunks) {
    if ((inflated += chunk.length) > maxTotal + 8 * MiB) tooLarge();
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 512) {
      if (remaining) {
        const bytes = Math.min(remaining, pending.length - pending.length % 512);
        yield pending.subarray(0, bytes);
        remaining -= bytes;
        pending = pending.subarray(bytes);
        continue;
      }
      const header = pending.subarray(0, 512);
      if (header.every(byte => byte === 0)) {
        endBlocks++;
        pending = pending.subarray(512);
        continue;
      }
      const type = header[156];
      const metadata = type === 120 || type === 103 || type === 76; // PAX x/g or GNU long name
      if (endBlocks || (metadata ? awaitingFile : ![0, 48, 53].includes(type))) invalid('TAR 仅接受普通文件和目录');
      for (const field of [header.subarray(0, 100), header.subarray(345, 500)]) {
        const zero = field.indexOf(0);
        if (zero >= 0 && field.subarray(zero).some(byte => byte !== 0)) invalid('TAR 路径含 NUL');
      }
      const octal = header.toString('latin1', 124, 136);
      if (!/^ *[0-7]+[ \0]*$/u.test(octal)) invalid('TAR 大小无效');
      const size = Number.parseInt(octal, 8);
      if (size > maxFileSize || (metadata && size > 8192)) tooLarge();
      const padded = Math.ceil(size / 512) * 512;
      if (metadata) {
        if (!size) invalid('TAR 元数据为空');
        if (pending.length < 512 + padded) break;
        const body = pending.subarray(512, 512 + size);
        if (type === 76) {
          if (body.indexOf(0) !== body.length - 1) invalid('TAR 长路径无效');
        } else checkPax(body, type === 103);
      }
      if (++headers > 4 * maxFiles + 1) tooLarge();
      awaitingFile = metadata && type !== 103;
      yield header;
      pending = pending.subarray(512);
      remaining = padded;
    }
  }
  if (pending.length || remaining || endBlocks < 2 || awaitingFile) invalid('TAR 归档不完整');
}

async function unpackTarGz(data: Buffer, files: PackageFiles) {
  const parser = extract();
  parser.on('entry', (header, stream, next) => {
    if ((header.type !== 'file' && header.type !== 'directory') || header.linkname) {
      next(new HttpError(422, 'plugin_package_invalid', 'TAR 仅接受普通文件和目录'));
      return;
    }
    void files.add(header.name, header.type === 'directory', header.size, () => stream).then(() => next(), next);
  });
  // tar-stream exposes a streamx writable compatible with Node's pipeline.
  await pipeline([data], createGunzip(), checkedTar, parser as unknown as NodeJS.WritableStream);
}

export async function unpackPlugin(data: Buffer, filename: string): Promise<Map<string, Buffer>> {
  if (data.length > maxTotal) tooLarge();
  if (filename === 'SKILL.md') {
    if (data.length > MiB) tooLarge();
    return new Map([[filename, Buffer.from(data)]]);
  }
  const archive = new PackageFiles();
  try {
    if (/\.zip$/iu.test(filename)) await unpackZip(data, archive);
    else if (/\.(?:tar\.gz|tgz)$/iu.test(filename)) await unpackTarGz(data, archive);
    else invalid('请上传 ZIP、TAR.GZ 或独立 SKILL.md');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    invalid('压缩包已损坏或包含不受支持的条目');
  }
  if (!archive.files.size) invalid('插件包中没有普通文件');
  return archive.files;
}
