import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const exporter = fileURLToPath(new URL('../../scripts/export-browser-sdk.mjs', import.meta.url));
const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));

test('export a standalone typed browser SDK, import it as a local package and refuse overwrites', async t => {
  const app = await mkdtemp(join(tmpdir(), 'ferae-browser-'));
  t.after(() => rm(app, { recursive: true, force: true }));
  const sdk = join(app, 'node_modules', '@ferae', 'client');
  await run(process.execPath, [exporter, sdk], { cwd: app });
  const manifest = JSON.parse(await readFile(join(sdk, 'package.json')));
  assert.ok(manifest.private);
  assert.equal(manifest.dependencies, undefined);
  assert.deepEqual((await readdir(sdk)).sort(), ['domain', 'generated-api.d.ts', 'package.json']);
  assert.equal(manifest.name, '@ferae/client');
  assert.ok((await readFile(join(sdk, 'generated-api.d.ts'), 'utf8')).includes('interface paths'));
  assert.deepEqual((await readdir(join(sdk, 'domain/platform'))).sort(), ['index.d.ts', 'index.js']);
  await writeFile(join(sdk, 'local.txt'), 'preserve');
  await assert.rejects(run(process.execPath, [exporter, sdk], { cwd: app }), /empty directory/);
  assert.equal(await readFile(join(sdk, 'local.txt'), 'utf8'), 'preserve');

  // No parent app, @types/node, provider, worker, database or tsconfig from this repo.
  await writeFile(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    target: 'ES2023', module: 'NodeNext', strict: true, types: [], noEmitOnError: true,
    lib: ['ES2023', 'DOM', 'DOM.Iterable', 'DOM.AsyncIterable'],
  }, files: ['app.mts'] }));
  await writeFile(join(app, 'app.mts'), `
    import { connect, DomainError } from '@ferae/client/client';
    import { agentCalls } from '@ferae/client/harness';
    import { connectReading } from '@ferae/client/reading';
    import { pendingApproval } from '@ferae/client/workflow-approval';
    import { analyzeBeam, BeamApprovalRequired, sampleBeam } from '@ferae/client/engineering';
    import { connect as plugin } from '@ferae/client/platform';
    import type { AgentGroup } from '@ferae/client/agent-types';
    export const groupId = (g: AgentGroup) => g.id;
    const project = connectReading({ project_id: '0f3483ec-89dd-458a-9f56-600db8286344' });
    if (!(BeamApprovalRequired.prototype instanceof DomainError)) throw Error('inconsistent error classes');
    if ([connect, agentCalls, pendingApproval, project.approvals.approveBatch, plugin, project.agents.start].some(f => typeof f !== 'function'))
      throw Error('missing exports');
    export const solve = () => analyzeBeam(project, sampleBeam);
    export async function plot() {
      const csv = await project.save({ kind: 'csv' }, 'x,y\\n1,2\\n2,4');
      return project.run({ tool: 'plot_csv', version: '1', environment: 'local' },
        { kind: 'svg', input_version_ids: [csv.id] });
    }
  `);
  try {
    await run(process.execPath, [compiler, '-p', app, '--pretty', 'false'], { cwd: app });
  } catch (error) {
    assert.fail(error.stdout || error.message);
  }
  await run(process.execPath, ['app.mjs'], { cwd: app });
});
