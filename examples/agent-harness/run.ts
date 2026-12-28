import { setting } from '../lib/settings.mjs';
import { logResults, remote } from './client.js';

if (setting('WORKBENCH_ORIGIN') !== undefined) {
  logResults(await remote());
} else {
  // Keep the original local, self-contained command for a source checkout.
  const { configuredProvider } = await import('../../domain-sdk/examples/specimen-host/host.js');
  const { demo } = await import('./demo.js');
  logResults(await demo(configuredProvider(), Number(process.env.EXAMPLE_PORT ?? 0)));
}
