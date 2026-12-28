import { selectedProject } from '../project-session.js';
import { createHash, randomUUID } from 'node:crypto';
import { trustedSession } from '../lib/settings.mjs';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createFeraeClient } from '../../domain-sdk/browser-client.js';
import type { operations } from '../../domain-sdk/public-types.js';
import { comparisons, comparisonClaim } from '../../domain-sdk/science.js';
import type { Draft, Evidence, Study } from '../../domain-sdk/science-types.js';

type Upload = operations['post_documents']['responses'][201]['content']['application/json'];
type Save = operations['put_projects__projectId_science__id']['requestBody']['content']['application/json'];
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
type Service = {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, data: object): Promise<T>;
  request(path: string, options: { method: 'POST'; raw: FormData } | { method: 'PUT'; data: Save }): Promise<Response>;
};
type Blocks = operations['get_documents__id_blocks']['responses'][200]['content']['application/json'];
type Pin = operations['post_projects__projectId_science_sources'];
type Citations = Pin['requestBody']['content']['application/json'];
type Sources = Pin['responses'][200]['content']['application/json'];

type DocumentDetail = operations['get_documents__id']['responses'][200]['content']['application/json'];
type Revision = Pick<Blocks['items'][number], 'document_id' | 'revision_id'>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// The example already knows the editions and the two abstract measurements.
// A different PDF needs a human to select its own evidence.
const papers = [
  { ref: '1807.06209v4', value: '67.4±0.5', sha256: '8e172730faf07c9f4ff3fdcc7043f76ed67df6f76066d47df30d693025b6ce77' },
  { ref: '2112.04510v3', value: '73.04±1.04', sha256: '572e5d2c0f32bf6e80a118eec13ed0107e1e2830f9ebe90b5bc4e9d1b7fa5df1' },
] as const;

/** Omit pdfs to upload the two short excerpts. With explicit selections this
 * reads only the chosen revisions. The study stays private in either case. */
export async function prepareComparison(api: Service, project: string, pdfs?: readonly [Revision, Revision]): Promise<Study> {
  if (!uuid.test(project)) throw new Error('Missing project UUID');
  const root = '/projects/' + project + '/science';
  const hypothesis = randomUUID();
  async function pin({ document_id, revision_id }: Revision, name: string, matches: (row: Blocks['items'][number]) => boolean) {
    // Find the expected excerpt in this revision. A project-wide search may
    // rank unrelated papers first. Preserve the original text and locator.
    const page: Blocks = await api.get('/documents/' + document_id + '/blocks?revision_id=' + revision_id + '&limit=20');
    const block = page.items.find(item => item.document_id === document_id && item.revision_id === revision_id && matches(item));
    if (page.revision_id !== revision_id || !page.index?.fingerprint || !block ||
      block.content_hash !== sha(block.text)) throw new Error('Could not verify the indexed excerpt for ' + name);
    const citation = { document_id, revision_id, source_block_id: block.id, locator: block.locator, quote: block.text };
    return { citation, fingerprint: page.index.fingerprint, hash: block.content_hash };
  }
  async function selectPdf(ref: Revision, paper: typeof papers[number]) {
    const detail: DocumentDetail = await api.get('/documents/' + ref.document_id);
    const revision = detail.revisions.find(r => r.id === ref.revision_id && r.document_id === ref.document_id);
    if (revision?.hash !== paper.sha256) throw new Error('Expected arXiv PDF ' + paper.ref);
    return pin(ref, paper.ref, row => row.locator.type === 'pdf' && row.locator.page === 1 &&
      row.text.replace(/\s/gu, '').includes(paper.value));
  }
  async function upload(name: string) {
    const text = await readFile(new URL(name, import.meta.url), 'utf8');
    const raw = new FormData();
    raw.set('project_id', project);
    raw.set('file', new Blob([text], { type: 'text/markdown' }), name);
    const result = await api.request('/documents', { method: 'POST', raw });
    const doc: Upload = await result.json();
    if (!doc.job_id) throw new Error('Document was not scheduled for parsing');
    const signal = AbortSignal.timeout(30_000);
    for (;;) {
      const job: operations['get_jobs__id']['responses'][200]['content']['application/json'] = await api.get('/jobs/' + doc.job_id);
      if (job.status === 'succeeded') break;
      if (!['queued', 'running'].includes(job.status)) throw new Error('Parse failed: ' + job.status);
      await delay(500, undefined, { signal });
    }

    return pin({ document_id: doc.id, revision_id: doc.revision_id }, name, row => row.text === text.trim());
  }
  if (pdfs !== undefined && (!Array.isArray(pdfs) || pdfs.length !== 2 ||
    !pdfs.every(row => uuid.test(row?.document_id) && uuid.test(row?.revision_id)))) {
    throw new Error('Choose two document and revision pairs');
  }
  const pins = pdfs
    ? await Promise.all([selectPdf(pdfs[0], papers[0]), selectPdf(pdfs[1], papers[1])])
    : await Promise.all([upload('planck.md'), upload('shoes.md')]);
  const citations = pins.map(row => row.citation);
  const { items }: Sources = await api.post(root + '/sources', { citations } satisfies Citations);
  function select(index: 0 | 1, stance: Evidence['stance'], note: string): Evidence {
    const expected = pins[index];
    const source = items[index];
    if (!source || source.source_fingerprint !== expected.fingerprint || source.content_hash !== expected.hash ||
      source.document_id !== expected.citation.document_id || source.revision_id !== expected.citation.revision_id ||
      source.source_block_id !== expected.citation.source_block_id || source.quote !== expected.citation.quote ||
      !isDeepStrictEqual(source.locator, expected.citation.locator)) {
      throw new Error('The cited excerpt changed before it could be pinned');
    }
    return { id: randomUUID(), hypothesis_id: hypothesis, stance, note, source };
  }
  const evidence = [
    select(0, 'support', 'Planck · 基础 ΛCDM 推断，67.4 ± 0.5 km/s/Mpc'),
    select(1, 'refute', 'SH0ES · 造父变星与超新星距离阶梯，73.04 ± 1.04 km/s/Mpc'),
  ];
  const record: Study = await api.post(root, { question: '两种方法报告的哈勃常数中心值是否都低于 70 km/s/Mpc？' });
  const draft: Draft = {
    ...record.draft, evidence, selected_id: hypothesis,
    hypotheses: [{ id: hypothesis, statement: '两篇文献报告的中心值均低于 70 km/s/Mpc', rationale: '', counterexample: '' }],
    plan: {
      ...record.draft.plan, data_sources: pdfs ? '两篇论文指定 PDF 版本的摘要原文' : '两篇论文指定版本的摘要摘录', variables: '测量或推断方法',
      controls: '单位统一为 km/s/Mpc', steps: '分别核对基线值和不确定度', metrics: '哈勃常数中心值',
      criteria: '分别与 70 对照', limitations: '仅比较论文摘要，未复算原始观测或合并估计',
    },
    claims: [comparisonClaim(evidence)],
  };
  const saved = await api.request(root + '/' + record.id, { method: 'PUT', data: { version: record.version, draft } });
  return saved.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const project = selectedProject();
  const { origin, token, publicOrigin } = trustedSession();
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 5 || args[0] !== '--pdf-revisions')) {
    throw new Error('Usage: run.ts [--pdf-revisions planckDocument planckRevision shoesDocument shoesRevision]');
  }
  const sdk = createFeraeClient({
    baseUrl: origin,
    fetch(request) {
      request.headers.set('cookie', 'ferae_session=' + token);
      request.headers.set('origin', publicOrigin);
      return fetch(request);
    },
  });
  await sdk.auth.me();
  const { request } = sdk.bindSession();
  const json = (method: string, data: object) => ({
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const api: Service = {
    get: async path => (await request('/api/v1' + path)).json(),
    post: async (path, data) => (await request('/api/v1' + path, json('POST', data))).json(),
    request: (path, options) => request('/api/v1' + path, options.method === 'POST'
      ? { method: 'POST', body: options.raw } : json('PUT', options.data)),
  };
  const study = await prepareComparison(api, project, args.length ? [
    { document_id: args[1]!, revision_id: args[2]! }, { document_id: args[3]!, revision_id: args[4]! },
  ] : undefined);
  sdk.close();
  console.table(comparisons(study.draft).map(({ count, conflict }) => ({ count, conflict })));
  console.log('通过项目研究 API 核验计划并填写主张', origin + '/api/v1/projects/' + project + '/science/' + study.id);
}
