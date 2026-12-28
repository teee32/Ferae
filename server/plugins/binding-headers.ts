import type { RemoteServer } from './model.js';

// A server grant binds at most one authenticated header. Validate everything
// else without resolving credentials, contacting the host or reading process.env.
export function bindingHeaders(server: RemoteServer, authHeader?: string) {
  const headers: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(server.headers)) {
    if (key.toLowerCase() === authHeader?.toLowerCase()) continue;
    if (!('literal' in value)) return { ok: false, reason: '请为单个密钥变量绑定对应认证头，当前不支持其他动态请求头' } as const;
    if (!/^x-[a-z0-9_-]{1,60}$/iu.test(key)) return { ok: false, reason: '仅支持静态 X- 请求头' } as const;
    if (!/^[ -~]+$/u.test(value.literal)) return { ok: false, reason: '静态请求头必须是非空的可打印 ASCII 文本' } as const;
    headers[key] = value.literal;
  }
  return { ok: true, headers } as const;
}
