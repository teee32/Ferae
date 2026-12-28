import { type Requester, jsonRequest } from '../../api.js';

// The Linux executor is optional. Use only its project-scoped public REST API.
// No connection settings, server paths, or credentials in the handoff.
export interface ExecutionList {
  enabled: boolean;
  environments: { id: string; mode: string; target: string }[];
}
const segment = (id: string) => {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new TypeError('Invalid execution identifier');
  return id;
};
export const executionRoot = (project: string) => '/projects/' + segment(project) + '/execution';

export function executionEditor(project: string, environment: string, session: string, filename: string, request: Requester) {
  const root = executionRoot(project) + '/environments/' + segment(environment);
  const name = filename.toLowerCase().endsWith('.ipynb') ? 'source.ipynb' : 'source.md';
  const task = root + '/tasks/' + segment(session);
  const relative = 'runs/' + session + '/files/' + name;
  const post = async <T>(path: string, data: unknown): Promise<T> =>
    (await request('/api/v1' + root + path, jsonRequest('POST', data))).json();
  async function read() {
    const response = await request('/api/v1' + task + '/artifacts/' + name, { cache: 'no-store' });
    const buffer = await response.arrayBuffer();
    if (!buffer.byteLength || buffer.byteLength > 8 * 1024 * 1024) throw new Error('请等待文件保存完成，最大 8 MiB');
    const hash = await crypto.subtle.digest('SHA-256', buffer);
    const sha256 = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
    return { sha256, file: new File([buffer], filename) };
  }
  return {
    relative,
    async open(source: ArrayBuffer) {
      const { manifest } = await post<{ manifest: unknown }>('/actions/attach', {});
      if (!manifest) throw new Error('请先在科研环境中应用清单');
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source);
      // The public submit operation stages UTF-8 files. A fixed shell no-op
      // never evaluates any document text, filename or notebook cell.
      await post('/tasks', { id: session, kind: 'submit', command: ':', manifest, files: { [name]: content } });
    },
    async lab() {
      const { url } = await post<{ url: string }>('/actions/lab', {});
      const link = new URL(url);
      if (link.protocol !== 'http:' || link.hostname !== '127.0.0.1') throw new Error('编辑器会话地址无效');
      link.pathname = '/lab/tree/' + relative;
      return link.href;
    },
    async inspect() {
      const first = await read();
      await new Promise(resolve => setTimeout(resolve, 500));
      const next = await read();
      if (next.sha256 !== first.sha256) throw new Error('文件仍在写入，请稍后再试');
      return next;
    },
  };
}
