import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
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
      const dir = await open(join(root, sessionId), constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(pending);
      try {
        const file = await open(join('/proc/self/fd', String(dir.fd), filename), constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat({ bigint: true });
          if (!stat.isFile() || stat.nlink !== 1n || stat.size <= 0n || stat.size > limit) pending();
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
