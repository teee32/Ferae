import { launch } from '/sdk.js';

const sdk = await launch();
const get = id => document.getElementById(id);
const editor = get('editor'), versions = get('versions'), status = get('status');
let selected, doc, busy = false;

function controls() {
  const dirty = selected && editor.value !== editor.defaultValue;
  editor.disabled = busy || !selected;
  editor.readOnly = selected?.id !== doc?.id;
  versions.disabled = busy || dirty;
  get('save').disabled = busy || !dirty || editor.readOnly;
  get('stats').disabled = busy || !selected || dirty;
}
async function perform(action) {
  busy = true;
  controls();
  try { await action(); }
  catch (error) {
    if (selected) versions.value = selected.id;
    status.textContent = error.message;
  } finally { busy = false; controls(); }
}
async function open(revision_id) {
  selected = await sdk.read({ artifactId: doc.artifactId, id: revision_id });
  editor.value = selected.text;
  // HTML textareas normalize CRLF. Compare against what the reader actually sees.
  editor.defaultValue = editor.value;
  get('file').textContent = doc.name + ' · ' + revision_id;
  status.textContent = revision_id === doc.id ? '当前版本' : '历史版本 · 只读';
}
async function refresh() {
  const { heads, revisions } = await sdk.project();
  doc = revisions.find(v => v.media === 'text/markdown' && v.id === heads[v.name]);
  if (!doc) throw new Error('找不到 Markdown 章节');
  const history = revisions.filter(v => v.artifactId === doc.artifactId).reverse();
  versions.replaceChildren(...history.map(({ id }, i) => new Option('v' + (i + 1), id)));
  versions.value = doc.id;
  await open(versions.value);
}
editor.oninput = () => { status.textContent = editor.value === editor.defaultValue ? '当前版本' : '尚未保存'; controls(); };
versions.onchange = () => perform(() => open(versions.value));
get('save').onclick = () => perform(async () => {
  const text = selected.text.includes('\r\n') ? editor.value.replaceAll('\n', '\r\n') : editor.value;
  await sdk.commit(selected, text);
  await refresh();
});
get('stats').onclick = () => perform(async () => {
  const run = await sdk.run('text_stats', selected);
  for await (const event of sdk.subscribe(run.id)) {
    status.textContent = event.status;
    if (event.status === 'failed' || event.status === 'interrupted') throw new Error(event.reason ?? event.status);
    if (event.status === 'cancelled') return;
  }
  const result = JSON.parse((await sdk.artifact(run.id)).text);
  status.textContent = result.characters + ' 个字符 · ' + result.lines + ' 行';
});
await perform(refresh);
