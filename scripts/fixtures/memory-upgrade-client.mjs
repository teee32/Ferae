// Software WebAuthn authenticator for this isolated test only. Requests use the
// ordinary HTTP challenge, Origin, cookie and CSRF path, over a Unix socket
// or a loopback TCP port allocated by the acceptance harness.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { request } from 'node:http';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const sha = data => createHash('sha256').update(data).digest();
const encode = data => Buffer.from(data).toString('base64url');
const origin = process.env.PUBLIC_ORIGIN;

export function client(address, session = { cookies: {} }) {
  const transport = Number.isInteger(address) ? { hostname: '127.0.0.1', port: address } : { socketPath: address };
  async function send(method, path, body, headers = {}, expected = 200, raw = false) {
    const cookie = Object.entries(session.cookies).map(pair => pair.join('=')).join('; ');
    let bytes;
    if (body !== undefined) {
      const entity = body instanceof FormData || Buffer.isBuffer(body) ? new Response(body) : Response.json(body);
      bytes = Buffer.from(await entity.arrayBuffer());
      headers = { 'content-type': entity.headers.get('content-type') ?? 'application/octet-stream',
        'content-length': bytes.length, ...headers };
    }
    const response = await new Promise((resolve, reject) => {
      const req = request({
        ...transport, method, path: '/api/v1' + path, agent: false, signal: AbortSignal.timeout(15_000),
        headers: { origin, cookie, ...session.csrf && { 'x-csrf-token': session.csrf }, ...headers },
      }, resolve);
      req.once('error', reject);
      req.end(bytes);
    });
    const chunks = await Array.fromAsync(response);
    for (const header of response.headers['set-cookie'] ?? []) {
      const [name, value] = header.split(';', 1)[0].split('=');
      if (value) session.cookies[name] = value;
      else delete session.cookies[name];
    }
    const payload = Buffer.concat(chunks);
    const valid = expected === 200 ? response.statusCode >= 200 && response.statusCode < 300 : response.statusCode === expected;
    if (!valid) {
      const code = payload.toString().match(/"code":"([a-zA-Z_0-9]+)"/u)?.[1] ?? 'error';
      throw new Error(`${method} ${path} returned ${response.statusCode} ${code}`);
    }
    return raw ? payload : JSON.parse(payload);
  }
  const post = (path, body, headers) => send('POST', path, body, headers);
  async function authenticate(mode, options, device) {
    const registering = mode === 'register';
    const route = '/auth/' + mode;
    const start = await post(route + '/options', options);
    const clientData = Buffer.from(JSON.stringify({
      type: registering ? 'webauthn.create' : 'webauthn.get', challenge: start.options.challenge, origin,
    }));
    const response = { clientDataJSON: encode(clientData) };
    const rp = sha(new URL(origin).hostname);
    if (registering) {
      const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const { x, y } = publicKey.export({ format: 'jwk' });
      const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1],
        [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
      const id = randomBytes(32);
      device = { id: encode(id), key: privateKey.export({ format: 'jwk' }) };
      // User presence, verification and attested credential data, zero counter.
      const authData = Buffer.concat([rp, Buffer.from([0x45]), Buffer.alloc(20), Buffer.from([0, id.length]), id, cose]);
      response.attestationObject = encode(isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])));
    } else {
      const counter = Buffer.alloc(4);
      device.counter = (device.counter ?? 0) + 1;
      counter.writeUInt32BE(device.counter);
      const authData = Buffer.concat([rp, Buffer.from([0x05]), counter]);
      response.authenticatorData = encode(authData);
      response.signature = encode(sign('sha256', Buffer.concat([authData, sha(clientData)]), { key: device.key, format: 'jwk' }));
    }
    const { user, csrf_token } = await post(route + '/verify', {
      challenge_id: start.challenge_id,
      response: { id: device.id, rawId: device.id, type: 'public-key', response, clientExtensionResults: {} },
    });
    assert.ok(user.id && csrf_token && (session.cookies.ferae_session ?? session.cookies.vibe_session));
    session.csrf = csrf_token;
    return { user, session, device };
  }
  return {
    post, send, get: path => send('GET', path), put: (path, body) => send('PUT', path, body),
    patch: (path, body) => send('PATCH', path, body), denied: path => send('GET', path, undefined, {}, 404),
    file: path => send('GET', path, undefined, {}, 200, true),
    register: options => authenticate('register', options),
    login: device => authenticate('login', {}, device),
  };
}
