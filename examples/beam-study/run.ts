import { setting } from '../lib/settings.mjs';
import { pathToFileURL } from 'node:url';
import {
  analyzeBeam,
  canAnalyze,
  openBeamStudy,
  regenerateBeamReport,
  sampleBeam,
  type BeamStudy,
} from '../../domain-sdk/engineering.js';
import { projectSession } from '../project-session.js';

/** The caller owns the experiment. Editing an input creates successors for
 * its dependants. Rewriting only the report never resubmits the solver. */
export async function compareBeams(client: ReturnType<typeof projectSession>, width = 44) {
  if (!canAnalyze((await client.catalog()).items))
    throw new Error('Enable beam.solve and plot_csv on the Ferae host');
  const a = await analyzeBeam(client, sampleBeam);
  const b = await analyzeBeam(client, { ...sampleBeam, width_mm: width }, { previous: a });
  const final = await regenerateBeamReport(client, b);
  const historical = await openBeamStudy(client, a.report.id);
  if (
    historical.result.id !== a.result.id ||
    final.result.id !== b.result.id ||
    b.model.parent_id !== a.model.id ||
    final.report.parent_id !== b.report.id
  )
    throw new Error('The experiment lost a pinned revision');
  return { historical, final };
}

function summary(study: BeamStudy) {
  return { width_mm: study.parameters.width_mm, ...study.metrics, report_id: study.report.id };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const client = projectSession();
  const report = setting('REPORT'), model = setting('MODEL_VERSION'), rawWidth = setting('WIDTH_MM');
  if (report && model) throw new Error('Select one report or one input version');
  if (report) console.table([summary(await openBeamStudy(client, report))]);
  else if (model) {
    const result = await analyzeBeam(client, { version_id: model });
    console.table([summary(result)]);
  } else {
    const width = rawWidth === undefined ? 44 : Number(rawWidth);
    if (!Number.isFinite(width) || width < 1 || width > 20000) throw new Error('Invalid width in mm');
    const { historical, final } = await compareBeams(client, width);
    console.table([summary(historical), summary(final)]);
  }
}
