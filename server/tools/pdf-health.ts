/** Probe only the administrator-configured internal service; never return its URL or body. */
export async function pdfEngineVersion(url: string): Promise<string | null> {
  const response = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(1500), redirect: 'error' });
  if (!response.ok || !response.body) { await response.body?.cancel(); return null; }
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const value = await reader.read(); if (value.done) break;
      length += value.value.byteLength;
      if (length > 4096) { await reader.cancel(); return null; }
      chunks.push(value.value);
    }
  } finally { reader.releaseLock(); }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { engine?: unknown; engine_version?: unknown };
  return value.engine === 'poppler' && typeof value.engine_version === 'string' && /^[a-zA-Z0-9.+~_-]{1,160}$/.test(value.engine_version) ? value.engine_version : null;
}
