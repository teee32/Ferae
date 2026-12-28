import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { beamProvider, type BeamProvider } from '../lib/beam-provider.js';
import { modelSettings } from '../lib/model-settings.js';
import { outputName, setting } from '../lib/settings.mjs';
import { DomainError } from '../../domain-sdk/client.js';
import { analyzeBeam, openBeamModel, type BeamOptions, type BeamStudy } from '../../domain-sdk/engineering.js';
import { projectSession } from '../project-session.js';

const schema = z.strictObject({});
const name = 'analyze_selected_beam';
const description =
  'Compute a finite element study on the already selected beam and prepare the checked report. No arguments.';
const tools = [{ name, description, parameters: z.toJSONSchema(schema) }];

/** A trusted application handles the login. The model may request one
 * pre-authorized operation. It never sees the session, file, IDs or results. */
export async function requestBeamStudy(
  client: ReturnType<typeof projectSession>,
  provider: BeamProvider,
  selectedVersion: string,
  options: BeamOptions = {},
): Promise<BeamStudy> {
  const signal = options.signal ?? AbortSignal.timeout(90_000);
  signal.throwIfAborted();
  const { model } = await openBeamModel(client, selectedVersion);
  signal.throwIfAborted();
  const { calls } = await provider.decide([
    { role: 'system', content: 'Request the supplied tool only for a matching task. Never invent a calculation.' },
    { role: 'user', content: 'Perform a static analysis on the selected beam and produce its verified report.' },
  ], tools, signal);
  signal.throwIfAborted();
  if (!calls.length) throw new DomainError(422, 'analysis_not_requested');
  if (calls.length > 1) throw new DomainError(422, 'tool_budget_exceeded');
  if (calls[0].name !== name) throw new DomainError(403, 'unexpected_tool');
  schema.parse(calls[0].arguments);
  // Only the validated, pinned operation can run. The numeric results come
  // directly from the solver, with no second model turn.
  return analyzeBeam(client, { version_id: model.id }, { ...options, signal });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url, model, key: secret } = modelSettings();
  const version = setting('MODEL_VERSION');
  const key = setting('REQUEST_KEY') ?? randomUUID();
  if (!url || !model || !version)
    throw new Error('Supply the trusted model endpoint, model and selected model version');
  if (!z.uuid().safeParse(key).success) throw new Error('Use a UUID request key');
  console.log(outputName('REQUEST_KEY') + '=' + key);
  const study = await requestBeamStudy(projectSession(), beamProvider(url, model, secret), version, { key });
  console.log(JSON.stringify({ ...study.metrics, model_id: study.model.id, report_id: study.report.id }));
}
