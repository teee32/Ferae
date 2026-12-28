// Read-only connectivity check. Run with Node.js 24 and a public service origin.
import { ApiError, createFeraeClient } from '@ferae/client';

const baseUrl = process.argv[2];
if (!baseUrl) throw new Error('Usage: node examples/check.mjs https://ferae.example.org');
const client = createFeraeClient({ baseUrl, signal: AbortSignal.timeout(15_000) });
try {
  const { product, version, api_versions } = await client.capabilities();
  if (product !== 'Ferae' || typeof version !== 'string' || !api_versions?.includes('v1')) {
    throw new Error('This service does not advertise Ferae API v1');
  }
  const { user } = await client.auth.me();
  console.log(JSON.stringify({ product, version, api_versions, signedIn: Boolean(user) }));
} catch (error) {
  if (error instanceof ApiError) console.error(error.status, error.code);
  else console.error(error instanceof Error ? error.message : 'Connection failed');
  process.exitCode = 1;
} finally {
  client.close();
}
