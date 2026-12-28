import { feraeSetting } from '../environment.js';
import { readFileSync } from 'node:fs';
import { toolResources } from '../scheduling/external.js';
import { z } from 'zod';
import type { readingBeamExecutor } from '../external/linux-beam.js';
import { linuxExecutor } from './runs.js';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$/);
const filename = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,90}$/).refine((s) => s !== 'stdout');
const host = z.strictObject({
  binding: z.strictObject({ user_id: z.uuid(), project_id: z.uuid() }),
  environmentId: z.uuid(),
  resources: toolResources.optional(),
  requireMode: z.enum(['workspace', 'container', 'vm']),
  environment: identifier,
  enabled: z.boolean(),
});
const beam = host.extend({ tool: z.literal('beam.solve'), connection: z.enum(['local', 'ssh']) });
const tool = host.extend({
  tool: identifier,
  version: identifier,
  program: z.enum(['python', 'node', 'ngspice', 'gmsh', 'calculix', 'jupyterlab']),
  args: z.array(z.string().refine((arg) => !arg.includes('\0'))),
  inputNames: z.array(filename).min(1).max(64),
  inputKinds: z.array(identifier).min(1).max(64),
  output: filename,
  kind: identifier,
});

/** Trusted server configuration only. Never load executable arguments from a domain package or request. */
export function configuredLinuxExecutors(
  path = feraeSetting('EXECUTION_TOOLS_FILE'), beamExecutor?: typeof readingBeamExecutor,
) {
  if (!path) return [];
  const parsed = z.array(z.union([tool, beam])).safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new Error('Invalid FERAE_EXECUTION_TOOLS_FILE or VIBE_EXECUTION_TOOLS_FILE');
  return parsed.data.flatMap(({ enabled, ...definition }) => {
    if ('program' in definition) return [linuxExecutor({ ...definition, enabled: () => enabled })];
    // The optional domain contributes code, not operator-supplied Python.
    if (!beamExecutor) return [];
    const { binding, environmentId, environment, requireMode: runtime, connection } = definition;
    return [beamExecutor({ binding, environmentId, environment, runtime, connection, enabled: () => enabled })];
  });
}
