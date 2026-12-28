/** Local distribution changes the host, never the account or authorization model. */
export function validateLocalOrigin(origin: string, host: string): void {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || url.hostname !== 'localhost' || !url.port || origin !== url.origin || !['127.0.0.1', '::1'].includes(host)) {
    throw new Error('Local mode requires an explicit http://localhost:port origin and a loopback bind address');
  }
}

export function acceptsLocalRequest(expectedOrigin: string, host: string | undefined, origin: string | undefined): boolean {
  const expected = new URL(expectedOrigin);
  return host?.toLowerCase() === expected.host.toLowerCase() && (origin === undefined || origin === expectedOrigin);
}

// Only the loopback launcher uses this IPC channel. Old launchers select
// local mode with the previous environment variable and await one ready event.
export function localReadyMessage(env: NodeJS.ProcessEnv = process.env) {
  const current = env.FERAE_LOCAL_MODE !== undefined || !!env.FERAE_LOCAL_MODE_FILE;
  const previous = env.VIBE_LOCAL_MODE !== undefined || !!env.VIBE_LOCAL_MODE_FILE;
  return { type: previous && !current ? 'vibe:ready' : 'ferae:ready' };
}

export function isLocalShutdown(message: unknown): boolean {
  return !!message && typeof message === 'object' && 'type' in message
    && (message.type === 'ferae:shutdown' || message.type === 'vibe:shutdown');
}
