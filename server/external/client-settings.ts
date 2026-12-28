import { feraeSetting, feraeFileSetting } from '../environment.js';

/** Node-only settings for the stdio bridge and standalone client. */
export function clientOrigin(origin = feraeSetting('ORIGIN')) {
  if (!origin || !URL.canParse(origin)) throw new Error('Set FERAE_ORIGIN (formerly VIBE_ORIGIN)');
  const url = new URL(origin);
  if (url.origin !== origin || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))))
    throw new Error('FERAE_ORIGIN or VIBE_ORIGIN must be an HTTPS origin or loopback HTTP origin');
  return origin;
}

export function externalSettings() {
  const origin = clientOrigin();
  const token = feraeFileSetting('EXTERNAL_TOKEN');
  if (!token || !/^vrc_[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error('Set FERAE_EXTERNAL_TOKEN_FILE or FERAE_EXTERNAL_TOKEN (legacy VIBE_EXTERNAL_TOKEN_FILE or VIBE_EXTERNAL_TOKEN)');
  return { endpoint: new URL('/api/v1/external/mcp', origin), authorization: 'Bearer ' + token };
}
