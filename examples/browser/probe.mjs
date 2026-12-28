#!/usr/bin/env node
import { probe, myProjects, trustedOrigin } from './public/http.js';

try {
  const origin = trustedOrigin(process.argv[2] || process.env.FERAE_ORIGIN || 'http://localhost:3000');
  const { status, info } = await probe(origin);
  const { user } = await myProjects(origin);
  console.log(JSON.stringify({
    origin, product: info.product, version: info.version, api_versions: info.api_versions,
    initialized: status.initialized, registration: status.registration,
    rp_id: status.rp_id, scope: info.scope, signed_in: Boolean(user),
  }, null, 2));
} catch (error) {
  console.error('Ferae probe failed', error.status ?? '', error.code ?? error.name);
  process.exitCode = 1;
}
