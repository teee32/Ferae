// Execute the installation guide and research tutorial against the same
// installed browser SDK and HTTP service as the example application.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';

async function snippets(guide) {
  const markdown = await readFile(new URL('../docs/frontend/' + guide + '.md', import.meta.url), 'utf8');
  const blocks = [...markdown.matchAll(/^```ts\n([\s\S]+?)^```\s*$/gmu)].map(match => match[1]);
  assert(blocks.length, 'Missing examples from ' + guide);
  return blocks.join('\n');
}

export async function browserGuides(page, site, api) {
  // Only serve this static module. All API requests and credentials use
  // the application's normal cross-origin paths and server checks.
  const module = site + '/installed-guide.js';
  const docs = [await snippets('upgrade-1.0.1'), await snippets('research')].join('\n');
  const { code } = await transform(docs.replaceAll("'@ferae/client'", "'/sdk/browser.js'"), { loader: 'ts', format: 'esm' });
  await page.route(module, route => route.fulfill({ body: code, contentType: 'text/javascript' }));
  const state = () => page.evaluate(async api => {
    const { connectApp } = await import('/installed-guide.js');
    return (await connectApp(api).readPanel()).state;
  }, api);
  const research = projectId => page.evaluate(async ({ api, projectId }) => {
    const guide = await import('/installed-guide.js');
    const { client, readPanel } = guide.connectApp(api);
    if ((await readPanel()).state !== 'ready') throw Error('Session did not survive reload');
    const { signal } = new AbortController();
    const study = await guide.startStudy(client, projectId, signal);
    const sources = await guide.findSources(client, study, 'turbine', signal);
    const source = sources.find(row => row.quote.includes('pressure ratio'));
    if (!source) throw Error('No source for research example');
    const saved = await guide.addEvidence(client, study, source, {
      statement: 'The example discusses pressure ratio.', stance: 'support', note: 'Check the source block.',
    }, signal);
    const reviewed = await guide.confirmPlanAndClaim(client, saved, {
      plan: { data_sources: 'sample.md', variables: 'pressure ratio', controls: 'same passage',
        steps: 'Read the passage', metrics: 'mentions', criteria: 'At least one explicit mention' },
      evidenceId: saved.draft.evidence[0].id, kind: 'fact', text: 'The example mentions pressure ratio.',
    }, signal);
    const report = await guide.exportStudy(client, reviewed, signal);
    const fragment = /#(view=reader&[^)]+)/u.exec(report)?.[1];
    if (!fragment) throw Error('Missing report citation');
    const link = new URLSearchParams(fragment);
    const locator = JSON.parse(link.get('locator'));
    return reviewed.version > saved.version && report.includes('The example mentions pressure ratio.')
      && link.get('id') === source.document_id && locator.source_revision_id === source.revision_id
      && locator.source_block_id === source.source_block_id;
  }, { api, projectId });
  return { state, research, close: () => page.unroute(module) };
}
