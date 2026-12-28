import { cliSession, cliSetting } from '../scripts/work-client.mjs';

// Remember only the actual value used for this invocation's redaction.
// Do not re-read an operator's session file for every event.
let activeSession: string | undefined;
function origin(raw: string) {
  const url = new URL(raw);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('Expected HTTPS or a loopback HTTP origin');
  }
  return url.origin;
}

// No credentials in argv, config files or error messages. A separate
// public origin can be required behind the developer's reverse proxy.
export function readingCliConnection() {
  const server = cliSetting('ORIGIN'), external = cliSetting('PUBLIC_ORIGIN');
  const token = cliSession();
  if (!server || !token) throw new Error('Set FERAE_ORIGIN and FERAE_SESSION_FILE');
  if (!/^[a-zA-Z0-9_.-]+$/.test(token)) throw new Error('Invalid session format');
  const endpoint = origin(server);
  activeSession = token;
  return {
    api: endpoint + '/api/v1',
    headers: { cookie: 'ferae_session=' + token, origin: external ? origin(external) : endpoint },
  };
}

export async function readJsonInput<T>(): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 512 * 1024) throw new Error('Input exceeds 512 KiB');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Expected a JSON object on stdin'); }
}

// A remote error code or a syntactically valid response can reflect a cookie.
// Check the serialized line before writing it, including each watch event.
export function writeCliResult(result: unknown, omit?: RegExp) {
  if (result === undefined) return;
  const line = JSON.stringify(result, (key, value) => omit?.test(key) ? undefined : value);
  const session = activeSession;
  if (!line || !session || line.includes(session)) throw new Error('Unsafe CLI output');
  console.log(line);
}
