import { feraeFileSetting } from './environment.js';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { clientOrigins } from './client-origins.js';
import { validateLocalOrigin } from './local-mode.js';

function value(name: string, fallback = ''): string {
  const file = process.env[`${name}_FILE`];
  return file ? readFileSync(file, 'utf8').trim() : (process.env[name] ?? fallback);
}

// Development conveniences (default origin, generated master key, default database password) are opt-in.
// An unset or unknown NODE_ENV is held to production rules so a bare `node dist-server/index.js` cannot start with them.
const isProduction = !['development', 'test'].includes(process.env.NODE_ENV ?? '');
const developmentHint = process.env.NODE_ENV ? '' : '; set NODE_ENV=development to use local development defaults';
const localMode = feraeFileSetting('LOCAL_MODE') === '1';
const publicOrigin = value('PUBLIC_ORIGIN', isProduction ? '' : 'http://localhost:5173');
if (!publicOrigin || new URL(publicOrigin).origin !== publicOrigin) {
  throw new Error(`PUBLIC_ORIGIN must be an exact origin without a trailing slash or path${publicOrigin ? '' : developmentHint}`);
}
const origin = new URL(publicOrigin);
if (origin.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) {
  throw new Error('PUBLIC_ORIGIN requires HTTPS outside localhost');
}
const rpId = value('WEBAUTHN_RP_ID', origin.hostname);
if (rpId.includes(':') || rpId.includes('/') || !(origin.hostname === rpId || origin.hostname.endsWith(`.${rpId}`))) {
  throw new Error('WEBAUTHN_RP_ID must be the public origin hostname or its parent domain');
}
const trustedOrigins = clientOrigins(origin, rpId, value('FERAE_CLIENT_ORIGINS'), localMode);
const clientOrigin = value('FERAE_DEFAULT_CLIENT_ORIGIN') || publicOrigin;
if (!trustedOrigins.includes(clientOrigin)) throw new Error('FERAE_DEFAULT_CLIENT_ORIGIN must be a trusted client origin');
const dataDir = resolve(value('DATA_DIR', './data'));
let masterKey = value('MASTER_KEY');
if (!masterKey && !isProduction) {
  // Development restarts must not invalidate persisted execution grants.
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = resolve(dataDir, '.development-master-key');
  try { writeFileSync(path, randomBytes(32).toString('base64'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  masterKey = readFileSync(path, 'utf8').trim();
}
if (Buffer.from(masterKey, 'base64').length !== 32) throw new Error(`MASTER_KEY must contain a base64 encoded 32-byte key${masterKey ? '' : developmentHint}`);
const bootstrapToken = value('BOOTSTRAP_TOKEN');
if (bootstrapToken && bootstrapToken.length < 24) throw new Error('BOOTSTRAP_TOKEN must contain at least 24 characters');
const databasePassword = value('DATABASE_PASSWORD', isProduction ? '' : 'vibe');
const databaseUrl = value('DATABASE_URL') || `postgresql://${encodeURIComponent(value('DATABASE_USER', 'vibe'))}:${encodeURIComponent(databasePassword)}@${value('DATABASE_HOST', '127.0.0.1')}:${value('DATABASE_PORT', '5432')}/${encodeURIComponent(value('DATABASE_NAME', 'vibe'))}`;
if (isProduction && !value('DATABASE_URL') && !databasePassword) throw new Error(`DATABASE_PASSWORD or DATABASE_URL is required${developmentHint}`);
const requestsPerMinute = Number(value('RATE_LIMIT_PER_MINUTE', '600'));
if (!Number.isInteger(requestsPerMinute) || requestsPerMinute < 1) throw new Error('RATE_LIMIT_PER_MINUTE must be a positive integer');
const host = value('HOST', localMode ? '127.0.0.1' : '0.0.0.0');
if (localMode) validateLocalOrigin(publicOrigin, host);

export const config = {
  dataDir,
  publicOrigin,
  trustedOrigins,
  clientOrigin,
  rpId,
  port: Number(value('PORT', '3000')),
  host,
  localMode,
  databaseUrl,
  bootstrapToken,
  masterKey,
  isProduction,
  secureCookies: origin.protocol === 'https:',
  maxUploadBytes: Number(value('MAX_UPLOAD_BYTES', String(2 * 1024 * 1024 * 1024))),
  sessionDays: 30,
  /** Requests one client address may make per minute. */
  requestsPerMinute,
  runWorker: value('RUN_WORKER', 'true') !== 'false',
};
