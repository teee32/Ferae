import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { User } from '../types.js';
import { HttpError } from '../errors.js';
import { formatOf, maxBytes } from './formats.js';

export interface EditorFile {
  user: User;
  projectId: string;
  sessionId: string;
  filename: string;
}

// The environment owns authorization, location and editor launch. A session is
// addressed by server-generated ID, never by a path from an HTTP request.
export interface EditorWorkspace {
  id: string;
  available(user: User, projectId: string): Promise<boolean>;
  openEditor(file: EditorFile, source: Buffer): Promise<{ location: string }>;
  readFile(file: EditorFile, limit: number): Promise<{ data: Buffer; stamp: string }>;
}

function pending(): never {
  throw new HttpError(409, 'SAVE_PENDING', '文件尚未稳定或暂时不可读，请确认编辑器已完成保存');
}

export async function stableSource(workspace: EditorWorkspace, file: EditorFile) {
  const first = await workspace.readFile(file, maxBytes);
  await delay(500);
  const second = await workspace.readFile(file, maxBytes);
  if (second.stamp !== first.stamp || !second.data.equals(first.data) || second.data.length > maxBytes) pending();
  formatOf(file.filename).validate(second.data);
  return second.data;
}

// Local single-machine distribution only. Keep the editable root separate from
// credentials and never grant access to arbitrary server files.
export function localWorkspace(root: string): EditorWorkspace {
  return {
    id: 'local',
    async available(user) { return user.role === 'owner'; },
    async openEditor({ sessionId, filename }, source) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const directory = join(root, sessionId);
      await mkdir(directory, { mode: 0o700 });
      const location = join(directory, filename);
      await writeFile(location, source, { flag: 'wx', mode: 0o600 });
      return { location };
    },
    async readFile({ sessionId, filename }, limit) {
      // Pin the directory during lookup, and reopen the name on every poll
      // so atomic rename saves work even when the inode changes.
      const darwin = process.platform === 'darwin';
      // Darwin's sys/fcntl.h defines O_NOFOLLOW_ANY. Node exposes only the
      // final-component flag. Resolve the trusted root, never the session.
      const noLinks = darwin ? 0x20000000 : constants.O_NOFOLLOW;
      const directory = join(darwin ? await realpath(root).catch(pending) : root, sessionId);
      const dir = await open(directory, constants.O_DIRECTORY | noLinks).catch(pending);
      try {
        const location = join(darwin ? directory : join('/proc/self/fd', String(dir.fd)), filename);
        const file = await open(location, noLinks | constants.O_NONBLOCK);
        try {
          const stat = await file.stat({ bigint: true });
          if (!stat.isFile() || stat.nlink !== 1n || stat.size <= 0n || stat.size > limit) pending();
          if (darwin) {
            const pinned = await dir.stat({ bigint: true });
            const parent = await lstat(directory, { bigint: true });
            const entry = await lstat(location, { bigint: true });
            if (pinned.dev !== parent.dev || pinned.ino !== parent.ino ||
              stat.dev !== entry.dev || stat.ino !== entry.ino) pending();
          }
          const data = Buffer.alloc(Number(stat.size));
          let offset = 0;
          while (offset < data.length) {
            const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
            if (!bytesRead) pending();
            offset += bytesRead;
          }
          const end = await file.stat({ bigint: true });
          if (stat.ctimeNs !== end.ctimeNs || stat.mtimeNs !== end.mtimeNs || stat.size !== end.size) pending();
          return { data, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('-') };
        } finally { await file.close(); }
      } catch { return pending(); } finally { await dir.close(); }
    },
  };
}
