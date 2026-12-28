#!/usr/bin/env node
// Integration demo only. The handoff is intentionally written by an explicit
// user action. A fresh process resumes from the project, without previous IDs.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client, cliSession, cliSetting } from './work-client.mjs';

const project = cliSetting('PROJECT_ID') ?? process.env.PROJECT;
const [action, first, second, noteId] = process.argv.slice(2);
const uuid = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
if (!uuid(project)) throw Error('invalid_demo_settings');

const api = client(cliSetting('ORIGIN'), cliSession(), cliSetting('PUBLIC_ORIGIN'));
const path = '/projects/' + project + '/handoff';
const check = (passed) => {
  if (!passed) throw Error('unexpected_demo_version');
};
async function load(id) {
  check(uuid(id));
  const row = await api.version(id);
  check(row.project_id === project && row.id === id && row.sealed_at);
  return row;
}
async function pair(chart, note) {
  check(chart.kind === 'svg' && chart.run_id && chart.input_version_ids.length === 1 && note.kind === 'markdown');
  const csv = await load(chart.input_version_ids[0]);
  check(csv.kind === 'csv' && csv.run_id === null);
  const old = await load(chart.parent_id);
  const original = await load(csv.parent_id);
  check(original.artifact_id === csv.artifact_id && old.artifact_id === chart.artifact_id);
  check(old.input_version_ids.length === 1 && old.input_version_ids[0] === original.id);
  check([old, original].every((v) => note.input_version_ids.includes(v.id)));
  return { old, original, csv };
}

if (action === 'check') {
  if ((await api.get(path)).version || (await api.get('/projects/' + project + '/artifacts')).items.length) {
    throw Error('use_empty_demo_project');
  }
} else if (action === 'select') {
  const chart = await load(second);
  const note = await load(noteId);
  const { old } = await pair(chart, note);
  check(old.id === first);
  const update = async (version, chosen, decisions, todos, suggestions) => {
    const selected = [chosen, note].map((v) => ({ artifact_id: v.artifact_id, version_id: v.id }));
    const data = { version, decisions, todos, suggestions, selected };
    const response = await api.request(path, { method: 'PUT', data });
    check((await response.json()).version === version + 1);
  };
  // A racing user edit returns 409. Never retry with someone else's new head.
  await update(0, old, '暂用第一次观测', '', []);
  await update(1, chart, '采用手工修正后的第二次读数', '校验量纲', ['待确认是否增加误差范围']);
  console.log(JSON.stringify({ handoff_version: 2, selected_chart: chart.id, original_note: note.id }));
} else if (action === 'resume') {
  const thread = await api.post('/threads', { project_id: project, title: '复核图表与笔记' });
  check(uuid(thread.id));
  const handoff = await api.get('/threads/' + thread.id + '/handoff');
  check(handoff.project_id === project && handoff.version === 2 && handoff.selected.length === 2);
  const versions = await Promise.all(handoff.selected.map(async (pin) => {
    const row = await load(pin.version_id);
    check(row.artifact_id === pin.artifact_id);
    return row;
  }));
  const chart = versions.find((v) => v.kind === 'svg');
  const note = versions.find((v) => v.kind === 'markdown');
  check(chart && note);
  const { old, original, csv } = await pair(chart, note);
  const dir = await mkdtemp(join(tmpdir(), 'chart-review-'));
  try {
    for (const [name, row] of Object.entries({ 'v1.csv': original, 'v2.csv': csv, 'v1.svg': old, 'v2.svg': chart, 'note.md': note })) {
      await api.download(row.id, join(dir, name));
    }
    const read = (filename) => readFile(join(dir, filename), 'utf8');
    check((await read('v1.csv')).includes('B,14') && (await read('v2.csv')).includes('B,54'));
    const markdown = await read('note.md');
    check(markdown.includes(original.id) && markdown.includes(old.id) && !markdown.includes(chart.id));
    check((await read('v1.svg')) !== (await read('v2.svg')));
    const { decisions, todos, suggestions } = handoff;
    console.log(JSON.stringify({
      thread_id: thread.id, decisions, todos, suggestions, chart_version: chart.id, manual_version: csv.id,
      run_id: chart.run_id, old_link: old.id, verified_files: 5,
    }));
    console.log(dir);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
} else throw Error('Use chart-demo.sh --handoff or --resume');
