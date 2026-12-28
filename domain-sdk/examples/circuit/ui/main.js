import { launch } from '/sdk.js';

const sdk = await launch();
const get = id => document.getElementById(id);
const editor = get('editor'), status = get('status'), raw = get('raw');
let input, available, running, busy = false;
function controls() {
  const dirty = input && editor.value !== editor.defaultValue;
  editor.disabled = busy || !input;
  get('save').disabled = busy || !dirty;
  get('run').disabled = busy || dirty || !available || !input;
  get('cancel').hidden = !running;
}
async function perform(action) {
  busy = true;
  controls();
  try { await action(); }
  catch (error) { status.textContent = error.message; }
  finally { busy = false; running = undefined; controls(); }
}
editor.oninput = () => {
  raw.textContent = '';
  status.textContent = editor.value === editor.defaultValue ? input.id : '请先保存，再运行此版本';
  controls();
};
get('save').onclick = () => perform(async () => {
  const text = input.text.includes('\r\n') ? editor.value.replaceAll('\n', '\r\n') : editor.value;
  input = await sdk.commit(input, text);
  editor.defaultValue = editor.value;
  status.textContent = '已保存 · ' + input.id;
});
get('run').onclick = () => perform(async () => {
  raw.textContent = '';
  running = await sdk.run('ngspice', input);
  controls();
  for await (const event of sdk.subscribe(running.id)) {
    status.textContent = event.status + ' · ' + event.id;
    if (event.status === 'failed' || event.status === 'interrupted') throw new Error(event.reason ?? event.status);
    if (event.status === 'succeeded') raw.textContent = (await sdk.artifact(event.id)).text;
  }
});
get('cancel').onclick = async () => {
  try { await sdk.cancel(running.id); }
  catch (error) { status.textContent = error.message; }
};
await perform(async () => {
  const project = await sdk.project();
  const doc = project.revisions.find(v => v.media === 'text/x-spice' && v.id === project.heads[v.name]);
  if (!doc) throw new Error('找不到 SPICE 网表');
  available = (await sdk.catalog()).tools.some(t => t.name === 'ngspice');
  get('ready').textContent = available ? 'ngspice 已就绪' : '缺少 ngspice 或可用沙箱，仍可编辑和保存网表。';
  get('file').textContent = doc.name;
  input = await sdk.read(doc);
  editor.value = input.text;
  editor.defaultValue = editor.value;
  status.textContent = input.id;
});
