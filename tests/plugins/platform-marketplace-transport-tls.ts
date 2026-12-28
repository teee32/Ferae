import { execFileSync } from 'node:child_process';
import type { RequestListener } from 'node:http';
import { createServer } from 'node:https';
import type { TestContext } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

/** Local-only trust and ephemeral binding, as in mcpFixture. No CA on disk. */
export async function transportServer(t: TestContext, listen: RequestListener) {
  const pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', '-', '-out', '-'],
  { encoding: 'utf8', stdio: ['ignore','pipe','ignore'] });
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----'));
  const previous = getCACertificates();
  const server = createServer({ cert, key: pem.slice(0, pem.indexOf('-----BEGIN CERTIFICATE-----')) }, listen);
  setDefaultCACertificates([...previous, cert]);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    setDefaultCACertificates(previous);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback TLS test server');
  return 'https://127.0.0.1:' + address.port;
}
