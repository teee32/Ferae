import { feraeSetting } from './environment.js';
import { projectExecutors } from './handoff/domains.js';
import { configuredLinuxExecutors } from './execution/configured.js';
import { createApp } from './app.js';
import { config } from './config.js';
import { closeDb, migrate } from './db.js';
import { startResearchWorker } from './research/worker.js';
import { closeProcessingWorker } from './processing/client.js';

await migrate();
// API replicas need the same catalog and immutable bindings to admit runs.
// Only consumption is conditional on RUN_WORKER.
const executors = projectExecutors();
let linuxBeam;
if (feraeSetting('BEAM_ENABLED') === 'true') {
  // API-only replicas also verify manually submitted beam results.
  const beam = (await import('./engineering/beam.js')).installBeam();
  executors.push(beam);
  if (feraeSetting('EXECUTION_TOOLS_FILE'))
    linuxBeam = (await import('./external/linux-beam.js')).readingBeamExecutor;
}
executors.push(...configuredLinuxExecutors(undefined, linuxBeam));
const app=await createApp({ executors, agentWorker: config.runWorker, executorWorker: config.runWorker });
const stopWorker=config.runWorker?await startResearchWorker(executors):async()=>{};
let closing=false;
async function shutdown():Promise<void>{
  if(closing) return;
  closing=true;
  await stopWorker();
  await app.close();
  await closeProcessingWorker();
  await closeDb();
  if (process.connected) process.disconnect();
}
const stop = (): void => { void shutdown().catch(() => { process.exitCode=1; if (process.connected) process.disconnect(); }); };
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
if (config.localMode && process.send) {
  process.on('message', (message: unknown) => {
    if (message && typeof message === 'object' && 'type' in message && message.type === 'vibe:shutdown') stop();
  });
  process.once('disconnect', stop);
}
try {
  await app.listen({host:config.host,port:config.port});
  if (config.localMode && process.send) process.send({type:'vibe:ready'});
} catch (error) {
  await shutdown();
  throw error;
}
