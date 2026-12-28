// Native fetch. Works in browsers and Node.js 24 without the SDK.
export function trustedOrigin(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new Error('Use an HTTPS origin, or HTTP on localhost.');
  }
  return url.origin;
}

export async function read(origin, path, signal, headers = {}) {
  const base = trustedOrigin(origin);
  if (!['system/status', 'system/capabilities', 'auth/me', 'projects'].includes(path)) {
    throw new Error('Unknown example route');
  }
  const response = await fetch(base + '/api/v1/' + path, {
    method: 'GET', headers: { accept: 'application/json', ...headers },
    credentials: 'include', cache: 'no-store', redirect: 'error', signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const code = body?.error?.code ?? 'request_failed';
    throw Object.assign(new Error(code), { code, status: response.status });
  }
  return response.json();
}

export async function probe(origin, signal = AbortSignal.timeout(20_000)) {
  const [status, info] = await Promise.all([
    read(origin, 'system/status', signal), read(origin, 'system/capabilities', signal),
  ]);
  if (info.product !== 'Ferae' || !info.api_versions?.includes('v1')) {
    throw Object.assign(new Error('Ferae API v1 required'), { code: 'unsupported_api' });
  }
  return { status, info };
}

// After browser login, bind this read to the exact session observed above.
// Never serialize this token, send it to another host, or log the identity body.
export async function myProjects(origin, signal = AbortSignal.timeout(20_000)) {
  const { user, csrf_token } = await read(origin, 'auth/me', signal);
  if (!user || !csrf_token) return { user: null, projects: [] };
  const projects = await read(origin, 'projects', signal, { 'X-CSRF-Token': csrf_token });
  return { user, projects: projects.items };
}
