// Node-only settings for independent Ferae consumers. Never bundle in a web page.
import { readFileSync } from 'node:fs';

/** @param {string} name @param {NodeJS.ProcessEnv} [env] */
export function setting(name, env = process.env) {
  return env['FERAE_' + name] ?? env['VIBE_' + name];
}

/** @param {string} name @param {NodeJS.ProcessEnv} [env] */
export function credential(name, env = process.env) {
  for (const prefix of ['FERAE_', 'VIBE_']) {
    const key = prefix + name;
    const file = env[key + '_FILE'];
    if (file) {
      try { return readFileSync(file, 'utf8').trim(); }
      catch { throw new Error('Cannot read ' + key + '_FILE'); }
    }
    if (env[key] !== undefined) return env[key];
  }
}

/** @param {string} name @param {NodeJS.ProcessEnv} [env] */
export function outputName(name, env = process.env) {
  // Preserve shell receipts consumed by existing VIBE_* scripts.
  return (env['FERAE_' + name] !== undefined || env.FERAE_ORIGIN !== undefined ? 'FERAE_' : 'VIBE_') + name;
}

/** @param {string | undefined} [value] */
export function clientOrigin(value = setting('ORIGIN')) {
  if (!value || !URL.canParse(value)) throw new Error('Set FERAE_ORIGIN (formerly VIBE_ORIGIN)');
  const url = new URL(value);
  if (url.origin !== value || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('FERAE_ORIGIN or VIBE_ORIGIN must be an HTTPS origin or loopback HTTP origin');
  }
  return value;
}

/** @param {string | undefined} value */
export function sessionToken(value) {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Set FERAE_SESSION_FILE or FERAE_SESSION (formerly VIBE_SESSION)');
  }
  return value;
}

/** @param {NodeJS.ProcessEnv} [env] */
export function trustedSession(env = process.env) {
  const origin = clientOrigin(setting('ORIGIN', env) ?? '');
  const publicOrigin = clientOrigin(setting('PUBLIC_ORIGIN', env) ?? origin);
  return { origin, publicOrigin, token: sessionToken(credential('SESSION', env)) };
}

/** @param {NodeJS.ProcessEnv} [env] */
export function externalSettings(env = process.env) {
  const origin = clientOrigin(setting('ORIGIN', env) ?? '');
  const token = credential('EXTERNAL_TOKEN', env);
  if (!token || !/^vrc_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('Set FERAE_EXTERNAL_TOKEN_FILE or FERAE_EXTERNAL_TOKEN (legacy VIBE_EXTERNAL_TOKEN_FILE or VIBE_EXTERNAL_TOKEN)');
  }
  return { endpoint: new URL('/api/v1/external/mcp', origin), authorization: 'Bearer ' + token };
}
