// Public HTTP client. Uses only the standalone service, no database access.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const token =
  process.env.WORKBENCH_TOKEN ||
  (await readFile(
    process.env.WORKBENCH_HOME
      ? process.env.WORKBENCH_HOME + '/access.key'
      : new URL('../work/agent-workbench/access.key', import.meta.url),
    'utf8',
  ));
const base = 'http://127.0.0.1:' + (process.env.WORKBENCH_PORT || 4370) + '/api/v1';
async function api(path, body, raw = false) {
  const r = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    headers: {
      authorization: 'Bearer ' + token.trim(),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw Error(path + ' ' + r.status + ' ' + (await r.text()));
  return raw ? r.text() : r.json();
}
const catalog = await api('/catalog');
const { id } = await api('/workspaces', { title: 'Workbench smoke' });
const root = '/workspaces/' + id;
const session = (await api(root + '/sessions', { title: 'Acceptance' })).id;
const read = (id) => api(root + '/versions/' + id + '/content', undefined, true);
const edit = (name, media, content, base = null) => api(root + '/versions', { name, media, content, base });
async function run(name, inputs = [], parent = null) {
  const template = catalog.templates.find((x) => x.name === name);
  assert(template, 'missing template ' + name);
  const task = await api(root + '/tasks' + (parent ? '/' + parent + '/continue' : ''), {
    session,
    template: name,
    tools: template.tools,
    goal: template.example,
    inputs,
  });
  const events = await api(root + '/tasks/' + task.id + '/events', undefined, true);
  const done = await api(root + '/tasks/' + task.id);
  console.log(
    name,
    done.status,
    done.reason ?? '',
    done.steps.map((s) => s.summary),
    done.models,
    'model calls',
  );
  assert.match(events, /^id: /m);
  assert(['succeeded', 'waiting'].includes(done.status), done.reason);
  return done;
}
const opening = '# 归途\n\n雨停了。林岚把地图摊在饭桌上。父亲伸出一根手指，按住了那条翻过山脊的虚线。';
const original = await edit('chapter.md', 'text/markdown', opening + '\n\n“我不去了。”');
const body = opening + '\n\n“我改签了，周五去秦岭。”';
const changed = await edit('chapter.md', 'text/markdown', body, original.id);
const inputs = [changed.id];
if (catalog.provider) {
  const cast = await edit(
    'characters.md',
    'text/markdown',
    '林岚是地质队员。父亲一直不肯让她一个人进山，他珍藏着一只旧指南针。',
  );
  inputs.push(cast.id);
}
const suggestions = await run(catalog.provider ? 'endings' : 'outline', inputs);
assert.equal(suggestions.status, 'waiting');
assert.equal(suggestions.models, catalog.provider ? 2 : 0);
assert.deepEqual(suggestions.steps[0].inputs, inputs);
const [a, b] = suggestions.steps[0].outputs;
assert.notEqual(await read(a), await read(b));
for (const id of [a, b]) {
  const output = await read(id);
  assert(output.startsWith(body + '\n\n'));
  assert(!output.includes('“我不去了。”'));
  assert(output.slice(body.length).trim());
}
await api(root + '/tasks/' + suggestions.id + '/review', { choice: null });
assert.equal((await api(root)).heads['chapter.md'], changed.id);
assert.equal(await read(changed.id), body);
const syntax = await edit('main.mjs', 'text/javascript', 'throw Error("must not run");');
assert.equal((await run('syntax', [syntax.id])).steps[0].validation, 'passed');
const design = await run('design');
const v1 = design.pins['circuit.json'];
const before = JSON.parse(await read(v1));
const manual = await edit(
  'circuit.json',
  'application/json',
  JSON.stringify({ ...before, capacitanceNF: 22 }),
  v1,
);
if (catalog.templates.some((t) => t.name === 'retune')) {
  const missed = await run('simulate', [manual.id], design.id);
  assert.equal(missed.steps[0].validation, 'failed');
  const rerun = await run('retune', [manual.id], missed.id);
  assert.deepEqual(rerun.steps[0].inputs, [manual.id]);
  assert.deepEqual(rerun.steps[1].inputs, [rerun.pins['circuit.json']]);
  assert.equal(rerun.steps[1].validation, 'passed');
  assert.equal(JSON.parse(await read(rerun.pins['circuit.json'])).capacitanceNF, 22);
  assert.match(await read(rerun.pins['filter.cir']), /22n/);
  assert.match(await read(rerun.pins['bode.svg']), /<polyline/);
  assert.equal((await read(rerun.pins['sweep.csv'])).trim().split('\n').length, 402);
  console.log(await read(rerun.pins['verification.json']));
  assert.deepEqual(JSON.parse(await read(v1)), before);
} else console.log('SKIP ngspice missing');
const proposal = await run('configure');
const approved = await api(root + '/tasks/' + proposal.id + '/review', {
  choice: proposal.steps[0].outputs[0],
});
await run('verify', [approved.accepted]);
console.log('OK', id);
