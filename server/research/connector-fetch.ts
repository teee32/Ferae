import { HttpError } from '../errors.js';

/** Source files and service credentials must stay at the configured endpoint. */
export async function fetchDocumentService(url: string, options: RequestInit, service: 'docling' | 'compiler'): Promise<Response> {
  try {
    return await fetch(url, { ...options, redirect: 'error' });
  } catch {
    // Preserve cancellation and timeout semantics without exposing request details.
    options.signal?.throwIfAborted();
    const name = service === 'docling' ? 'Docling' : 'LaTeX 编译';
    throw new HttpError(502, `${service}_connection_failed`, `${name}服务连接失败；请检查网络并配置无需重定向的服务地址`);
  }
}
