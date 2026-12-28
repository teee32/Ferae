import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';

// HTTP can keep its listener and let the kernel assign a port directly.
export function fixturePort(value) {
  if (value === undefined || value === '') return 0;
  const port = Number(value);
  assert.ok(Number.isInteger(port) && port > 1024 && port < 65536, 'Expected an unprivileged test port');
  return port;
}

// sshd needs a concrete port in its config and the matching known_hosts entry.
// Release only our own loopback listener. Explicit overrides are never retried
// on another port, and a failed daemon launch still fails the test.
export async function sshFixturePort(value) {
  const configured = fixturePort(value);
  if (configured) return configured;
  await using listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}
