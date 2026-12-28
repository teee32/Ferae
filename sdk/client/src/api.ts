import createClient, { type Client } from 'openapi-fetch';
import { DomainError } from './domain/client.js';
import type { operations, paths } from './generated-api.js';

export type Session = operations['get_auth_me']['responses'][200]['content']['application/json'];
export type SignedInSession = operations['post_auth_login_verify']['responses'][200]['content']['application/json'];

export class ApiError extends DomainError {
  constructor(
    status: number,
    code: string,
    message = code,
    readonly retryAfterMs: number | null = null,
  ) {
    super(status, code, message);
    this.name = 'ApiError';
  }
}

export function retryAfter(value: string | null, now = Date.now()): number | null {
  if (!value?.trim()) return null;
  const seconds = Number(value);
  const result = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(result) ? Math.max(0, result) : null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败';
}

export function jsonRequest(method: string, body?: unknown): RequestInit {
  return body === undefined ? { method } : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
}

/** Do not reflect the full response body, credentials, request or headers in the error. */
export function apiError(detail: unknown, status: number, delay: number | null = null): ApiError {
  const error = detail && typeof detail === 'object' ? detail : {};
  const code = 'code' in error && typeof error.code === 'string' ? error.code : 'request_failed';
  const message = 'message' in error && typeof error.message === 'string' ? error.message : code;
  return new ApiError(status, code, message, delay);
}

export type Requester = (path: string, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  /** HTTP(S) deployment origin, e.g. https://workspace.example.org, without /api/v1. */
  baseUrl?: string;
  /** The default requires the same origin. "include" needs an explicitly trusted CORS configuration. */
  credentials?: 'same-origin' | 'include';
  /** Optional application fetch, e.g. a Node client with its own cookie jar. */
  fetch?: (request: Request) => Promise<Response>;
  signal?: AbortSignal;
  onSessionExpired?: (error: ApiError) => void;
}

const identity = '/api/v1/auth/me';

function anonymous(url: URL): boolean {
  return url.pathname === '/health' || url.pathname === identity ||
    url.pathname === '/api/v1/system/status' ||
    (url.pathname === '/api/v1/system/capabilities' && !url.searchParams.has('project_id')) ||
    /^\/api\/v1\/auth\/(register|login|recovery)\/(options|verify)$/.test(url.pathname);
}

export function serviceOrigin(value = globalThis.location?.origin): string {
  if (!value) throw new TypeError('Provide baseUrl outside a browser.');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    url.search || url.hash || url.pathname !== '/') throw new TypeError('Expected an HTTP(S) origin without a path.');
  return url.origin;
}

/** One binding per client. Never retry a mutation, or silently assume a replacement cookie has the same owner. */
export class Transport {
  readonly baseUrl: string;
  readonly api: Client<paths>;
  #token: string | null = null;
  #epoch = new AbortController();
  #fetch: (request: Request) => Promise<Response>;
  #credentials: 'same-origin' | 'include';
  #onSessionExpired?: (error: ApiError) => void;
  #clear: () => void;

  constructor(options: ClientOptions, clear: () => void) {
    this.baseUrl = serviceOrigin(options.baseUrl);
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#credentials = options.credentials ?? 'same-origin';
    this.#onSessionExpired = options.onSessionExpired;
    this.#clear = clear;
    this.api = createClient<paths>({ baseUrl: this.baseUrl, fetch: request => this.#send(request) });
  }

  get signal(): AbortSignal { return this.#epoch.signal; }

  /** Capture the session before any asynchronous work, including local hashing or WebAuthn. */
  bind(signal?: AbortSignal | null): AbortSignal {
    this.signal.throwIfAborted();
    return signal ? AbortSignal.any([this.signal, signal]) : this.signal;
  }

  #retire(next: string | null, closed = false) {
    const old = this.#epoch;
    this.#epoch = new AbortController();
    this.#token = next;
    if (closed) this.#epoch.abort();
    old.abort();
    this.#clear();
  }

  forget(): void {
    if (!this.signal.aborted) this.#retire(null);
  }

  close(): void {
    if (!this.signal.aborted) this.#retire(null, true);
  }

  expire(error: ApiError): void {
    if (this.#token && ['session_expired', 'AUTH_REQUIRED', 'SESSION_CHANGED'].includes(error.code)) {
      this.forget();
      this.#onSessionExpired?.(error);
    }
  }

  accept(session: Session, replace: boolean): void {
    this.signal.throwIfAborted();
    if (!session || (session.user === null ? session.csrf_token !== null :
      !session.user?.id || typeof session.csrf_token !== 'string' || !session.csrf_token)) {
      throw new ApiError(502, 'invalid_session');
    }
    if (this.#token === session.csrf_token) return;
    if (this.#token && !replace) {
      const error = new ApiError(401, 'SESSION_CHANGED');
      this.expire(error);
      throw error;
    }
    this.#retire(session.csrf_token);
  }

  requireToken(): string {
    if (!this.#token) throw new ApiError(401, 'AUTH_REQUIRED', 'Call auth.me() or sign in first.');
    return this.#token;
  }

  /** Pass a literal, revision-bound URL here when PDF.js needs to do its own Range reads. */
  fileHeaders(path: string): Record<string, string> {
    if (!/^\/api\/v1\/documents\/[\w-]+\/(?:file|pdf\/pages\/\d+\/image)\?revision_id=[\w-]+$/.test(path)) {
      throw new TypeError('Expected a local document file or PDF page with an immutable revision_id.');
    }
    return { 'x-csrf-token': this.requireToken() };
  }

  #input(path: string, init?: RequestInit): Request {
    if (!path.startsWith('/') || path.startsWith('//')) throw new TypeError('Use a local /api/v1/ path.');
    return new Request(this.baseUrl + path, init);
  }

  request: Requester = async (path, init) => this.#send(this.#input(path, init));

  async json<T>(path: string, init?: RequestInit): Promise<T> {
    const signal = this.bind(init?.signal);
    // Internal authentication helpers validate and adopt the parsed response themselves.
    const data = await (await this.#send(this.#input(path, init), false)).json();
    signal.throwIfAborted();
    return data as T;
  }

  async #send(input: Request, observeAuth = true): Promise<Response> {
    const url = new URL(input.url);
    if (url.origin !== this.baseUrl || !(url.pathname.startsWith('/api/v1/') || url.pathname === '/health')) {
      throw new TypeError('Requests must target this Ferae origin and API.');
    }
    const signal = this.bind(input.signal);
    signal.throwIfAborted();
    const headers = new Headers(input.headers);
    headers.delete('x-csrf-token');
    if (!anonymous(url) || (this.#token && url.pathname !== identity && url.pathname !== '/health')) {
      headers.set('x-csrf-token', this.requireToken());
    }
    const request = new Request(input, {
      headers, signal, redirect: 'error', credentials: this.#credentials,
      mode: this.#credentials === 'same-origin' ? 'same-origin' : 'cors',
      cache: url.pathname === identity ? 'no-store' : input.cache,
    });
    const response = await this.#fetch(request);
    signal.throwIfAborted();
    if (!response.ok && response.status !== 304) {
      const body: unknown = await response.json().catch(() => null);
      signal.throwIfAborted();
      const detail = body && typeof body === 'object' && 'error' in body ? body.error : null;
      const error = apiError(detail, response.status, retryAfter(response.headers.get('Retry-After')));
      if (error.status === 401) this.expire(error);
      throw error;
    }
    // A caller using the public raw or generated API gets the same session fencing
    // as auth.me/login/logout. Finish receiving the small body before aborting
    // the previous session, leaving the caller's copy readable.
    if (observeAuth && response.ok && url.pathname.startsWith('/api/v1/auth/')) {
      const lookup = request.method === 'GET' && url.pathname === identity;
      const verify = request.method === 'POST' &&
        /^\/api\/v1\/auth\/(register|login|recovery|passkeys)\/verify$/.test(url.pathname);
      const logout = request.method === 'POST' && /^\/api\/v1\/auth\/logout(-all)?$/.test(url.pathname);
      if (lookup || verify || logout) {
        // Chromium also aborts an unread clone. Retain only the completed JSON
        // bytes so the response is independent of the newly retired epoch.
        const bytes = await response.arrayBuffer();
        signal.throwIfAborted();
        if (logout) this.forget();
        else {
          const session = JSON.parse(new TextDecoder().decode(bytes)) as Session;
          if (verify && !session?.user) throw new ApiError(502, 'invalid_session');
          this.accept(session, verify && !url.pathname.endsWith('/passkeys/verify'));
        }
        return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
    }
    return response;
  }
}
