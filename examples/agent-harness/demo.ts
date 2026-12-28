// Local demonstration only. The independent package ships the HTTP client.
import { startSpecimen } from '../../domain-sdk/examples/specimen-host/host.js';
import { exercise } from './client.js';

export async function demo(provider?: Parameters<typeof startSpecimen>[0], port = 0) {
  const host = await startSpecimen(provider, port);
  try { return await exercise(host); }
  finally { await host.close(); }
}
