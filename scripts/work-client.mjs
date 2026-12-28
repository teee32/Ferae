#!/usr/bin/env node
// Ferae HTTP-only client. Never accept a session token on the command line.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { link, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Keep this script portable as a single file, including benchmark checkouts.
export function clientOrigin(value) {
  if (!value || !URL.canParse(value)) throw Error('Set FERAE_ORIGIN (formerly VIBE_ORIGIN)');
  const url = new URL(value);
  if (url.origin !== value || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw Error('Use an HTTPS origin or loopback HTTP origin');
  }
  return value;
}

export const cliSetting = name => process.env['FERAE_' + name] ?? process.env['VIBE_' + name];
export function cliSession(name = 'SESSION') {
  for (const prefix of ['FERAE_', 'VIBE_']) {
    const key = prefix + name;
    const file = process.env[key + '_FILE'];
    if (file) {
      try { return readFileSync(file, 'utf8').trim(); }
      catch { throw Error('Cannot read ' + key + '_FILE'); }
    }
    if (process.env[key] !== undefined) return process.env[key];
  }
}

const terminal = ['succeeded', 'failed', 'cancelled'];
const statuses = [...terminal, 'queued', 'running', 'waiting_authorization', 'unknown'];
const backoff = [500, 1000, 2000, 4000, 8000];
const streamError = code => Object.assign(new Error(code), { code });
const transient = error => [502, 503, 504].includes(error.status) ||
  ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code);

export const sha = (content) => createHash('sha256').update(content).digest('hex');
export function client(origin, token, publicOrigin = origin) {
  clientOrigin(origin);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token))
    throw Error('Set FERAE_SESSION_FILE or FERAE_SESSION (formerly VIBE_SESSION)');
  const headers = { cookie: 'ferae_session=' + token, origin: clientOrigin(publicOrigin) };
  async function request(path, { method = 'GET', data, key, raw, extra, signal } = {}) {
    const response = await fetch(origin + '/api/v1' + path, {
      method,
      signal,
      redirect: 'error',
      headers: {
        ...headers,
        ...(key ? { 'idempotency-key': key } : {}),
        ...(data ? { 'content-type': 'application/json' } : {}),
        ...extra,
      },
      body: raw ?? (data ? JSON.stringify(data) : undefined),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => null);
      const remoteCode = problem?.error?.code;
      const code = typeof remoteCode === 'string' && /^[a-z0-9_]{1,96}$/i.test(remoteCode) && !remoteCode.includes(token)
        ? remoteCode : 'http_' + response.status;
      throw Object.assign(new Error(code), { code, status: response.status });
    }
    return response;
  }
  const get = async (path) => (await request(path)).json();
  const post = async (path, data, key) => (await request(path, { data, key, method: 'POST' })).json();
  const chunk = async (id, index, bytes) =>
    (
      await request('/artifact-uploads/' + id + '/chunks/' + index, {
        method: 'PUT',
        raw: bytes,
        extra: { 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha(bytes) },
      })
    ).json();
  async function upload(target, size, hash, read, key = randomUUID()) {
    const row = await post('/artifact-uploads', { ...target, byte_size: size, sha256: hash }, key);
    if (row.sealed_at) return row;
    for (let i = 0; i * row.chunk_bytes < size; i++) {
      if (!row.received_chunks.includes(i))
        await chunk(row.id, i, await read(i * row.chunk_bytes, Math.min(row.chunk_bytes, size - i * row.chunk_bytes)));
    }
    return post('/artifact-uploads/' + row.id + '/complete');
  }
  const save = (target, bytes, key) =>
    upload(target, bytes.length, sha(bytes), (start, size) => bytes.subarray(start, start + size), key);
  async function file(target, path, key) {
    const hash = createHash('sha256');
    for await (const data of createReadStream(path)) hash.update(data);
    const handle = await open(path, 'r');
    try {
      return await upload(
        target,
        (await handle.stat()).size,
        hash.digest('hex'),
        async (offset, size) => {
          const buffer = Buffer.alloc(size);
          for (let i = 0; i < size; ) {
            const { bytesRead } = await handle.read(buffer, i, size - i, offset + i);
            if (!bytesRead) throw Error('file changed');
            i += bytesRead;
          }
          return buffer;
        },
        key,
      );
    } finally {
      await handle.close();
    }
  }
  const submit = (input, key = randomUUID()) => post('/runs', input, key);
  const content = (id) => request('/artifact-versions/' + id + '/content');
  const version = (id) => get('/artifact-versions/' + id);
  async function download(id, path) {
    const row = await version(id);
    const scratch = await mkdtemp(join(dirname(path), '.ferae-download-'));
    const file = join(scratch, 'data');
    try {
      const hash = createHash('sha256');
      let size = 0;
      await pipeline(
        (await content(id)).body,
        async function* (source) {
          for await (const part of source) {
            size += part.length;
            if (size > row.byte_size) throw Error('download_size_mismatch');
            hash.update(part);
            yield part;
          }
        },
        createWriteStream(file, { flags: 'wx', mode: 0o600 }),
      );
      if (size !== row.byte_size || hash.digest('hex') !== row.sha256) throw Error('download_hash_mismatch');
      // Same filesystem, atomic publication, never replace a user's file.
      await link(file, path);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  // watch exposes a single connection, including clean EOF. Only follow
  // requires resumable checkpoints and stops at the terminal snapshot.
  const watch = (id, cursor = '', signal) => events(id, cursor, signal, false);
  async function* events(id, cursor, signal, strict) {
    const response = await request('/runs/' + id + '/events', {
      extra: cursor ? { 'Last-Event-ID': cursor } : {},
      signal,
    });
    if (strict && (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type')))) {
      await response.body?.cancel();
      throw streamError('invalid_run_event');
    }
    let pending = '';
    for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
      pending = (pending + part).replaceAll('\r\n', '\n');
      let end;
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const event = frame.match(/^event: (.+)$/m)?.[1];
        if (!event && (!frame || frame.startsWith(':'))) continue;
        // follow stops on a terminal run. A lone complete cannot recover its result.
        if (strict && event !== 'run' && event !== 'error') throw streamError('invalid_run_event');
        if (!event || event === 'complete') continue;
        let data;
        try {
          data = JSON.parse(frame.match(/^data: (.+)$/m)[1]);
        } catch (error) {
          if (!strict) throw error;
          throw streamError('invalid_run_event');
        }
        if (event === 'error') throw streamError(data?.code || 'invalid_run_event');
        if (strict) {
          const frameId = frame.match(/^id: (.*)$/m)?.[1];
          if (data?.id !== id.toLowerCase() || typeof data.event_cursor !== 'string' ||
              !/^\d{1,19}$/.test(data.event_cursor) || (frameId !== undefined && frameId !== data.event_cursor) ||
              !statuses.includes(data.status))
            throw streamError('invalid_run_event');
        }
        yield data;
      }
    }
    // Only a blank line commits an SSE frame. On EOF, follow reconnects from
    // the last complete snapshot and discards an unfinished event (including its ID).
  }

  async function* follow(id, cursor = '', signal, retries = backoff.length) {
    if (!Number.isInteger(retries) || retries < 0 || retries > backoff.length) throw RangeError('invalid_retries');
    for (let attempt = 0; attempt <= retries; attempt++) {
      signal?.throwIfAborted();
      if (attempt) await delay(backoff[attempt - 1], undefined, { signal });
      try {
        for await (const run of events(id, cursor, signal, true)) {
          cursor = run.event_cursor;
          const done = terminal.includes(run.status);
          yield run;
          if (done) return;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (!transient(error) || attempt === retries) throw error;
      }
    }
    throw streamError('stream_interrupted');
  }
  return { request, get, post, chunk, save, file, submit, watch, follow, content, version, download };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = cliSetting('REQUEST_KEY');
  const token = cliSession();
  const api = client(cliSetting('ORIGIN'), token, cliSetting('PUBLIC_ORIGIN')),
    [command, arg, option] = process.argv.slice(2);
  const show = value => {
    const line = JSON.stringify(value);
    if (!line || line.includes(token)) throw Error('Unsafe CLI output');
    console.log(line);
  };
  switch (command) {
    case 'tools':
      show(await api.get('/run-tools' + (arg ? '?project_id=' + encodeURIComponent(arg) : '')));
      break;
    case 'list':
      show(await api.get('/projects/' + arg + '/runs' + (option ? '?before=' + encodeURIComponent(option) : '')));
      break;
    case 'status':
      show(await api.get('/runs/' + arg));
      break;
    case 'save':
      show(await api.file(JSON.parse(arg), option, key));
      break;
    case 'run':
      show(await api.submit(JSON.parse(arg), key));
      break;
    case 'watch':
    case 'follow':
      try {
        for await (const run of api.follow(arg, option, undefined, command === 'watch' ? 0 : undefined)) show(run);
      } catch (error) {
        if (error.code !== 'stream_interrupted') throw error;
        console.error(error.code);
        process.exitCode = 1;
      }
      break;
    case 'cancel':
      show(await api.post('/jobs/' + arg + '/cancel'));
      break;
    case 'head':
      show(await api.get('/artifacts/' + arg));
      break;
    case 'version':
      show(await api.version(arg));
      break;
    case 'get':
      await api.download(arg, option);
      break;
    default:
      throw Error(
        'tools [PROJECT] | list PROJECT [BEFORE] | save JSON FILE | run JSON | status RUN | watch RUN [CURSOR] | follow RUN [CURSOR] | cancel RUN | head ARTIFACT | version VERSION | get VERSION FILE',
      );
  }
}
