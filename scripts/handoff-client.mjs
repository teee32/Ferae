#!/usr/bin/env node
// A second frontend for the Markdown package. Reuse only IDs returned by the
// authenticated Reading host. The project will see the draft and the note.
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { client, cliSession, cliSetting, sha } from './work-client.mjs';

const id = value => {
  if (!/^[a-f0-9-]{36}$/i.test(value)) throw Error('invalid_id');
  return value;
};
export async function createNote(api, project, chartId, markdown, key = randomUUID()) {
  const read = async version => {
    const row = await api.get('/artifact-versions/' + id(version));
    if (row.project_id !== id(project)) throw Error('wrong_project');
    return row;
  };
  const tool = (await api.get('/run-tools?project_id=' + id(project))).items.find(t =>
    t.tool === 'markdown_note' && t.version === '1' && t.environment === 'local');
  if (!tool) throw Error('missing markdown_note v1 · local');
  const chart = await read(chartId);
  if (chart.kind !== 'svg' || !chart.input_version_ids.length) throw Error('expected_chart_with_csv');
  const csv = await read(chart.input_version_ids[0]);
  if (csv.kind !== 'csv') throw Error('expected_csv');
  if (!markdown.trim() || Buffer.byteLength(markdown) > 512 * 1024) throw Error('invalid_draft');
  const draft = await api.save({ project_id: project, kind: 'draft' }, Buffer.from(markdown), sha('draft/' + key));
  const run = await api.submit({ ...tool, project_id: project, kind: 'markdown',
    input_version_ids: [draft.id, csv.id, chart.id] }, sha('note/' + key));
  const events = api.watch(run.id, '', AbortSignal.timeout(90000));
  const end = (await Array.fromAsync(events)).at(-1);
  if (end?.status !== 'succeeded') throw Error(end?.error_code ?? end?.status ?? 'interrupted');
  return read(end.result.version_id);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = cliSetting('REQUEST_KEY');
  const api = client(cliSetting('ORIGIN'), cliSession(), cliSetting('PUBLIC_ORIGIN'));
  const [mode, ref, chart, path] = process.argv.slice(2);
  if (mode === 'resume') {
    const handoff = await api.get('/threads/' + id(ref) + '/handoff');
    console.log(JSON.stringify(handoff));
  } else if (mode === 'note' && path) {
    const info = await stat(path);
    if (!info.isFile() || info.size > 512 * 1024) throw Error('invalid_draft');
    const markdown = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
    console.log(JSON.stringify(await createNote(api, id(ref), id(chart), markdown, key)));
  } else throw Error('note PROJECT_ID CHART_VERSION_ID FILE.md | resume THREAD_ID');
}
