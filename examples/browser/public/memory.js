import { createFeraeClient } from './sdk/browser.js';

const $ = id => document.getElementById(id);
const set = (id, value) => { $(id).textContent = value; };
const limit = 10;
let settings, page, offset = 0;
let busy = false;

function clearAccount() {
  settings = page = undefined;
  offset = 0;
  $('panel').hidden = $('signOut').hidden = $('signIn').hidden = true;
  $('list').replaceChildren();
  $('hits').replaceChildren();
  for (const id of ['identity', 'job', 'source', 'summary', 'status']) set(id, '');
  for (const id of ['draft', 'content', 'query']) $(id).value = '';
}

function choose() {
  const entry = page?.items[$('list').selectedIndex];
  $('details').hidden = !entry;
  $('content').value = entry?.content ?? '';
  if (!entry) return;
  set('source', [entry.origin, entry.source.kind, entry.policy, entry.status,
    '版本 ' + entry.version, entry.expired ? '已过期' : '', entry.conflict ? '与现有偏好冲突' : ''].filter(Boolean).join(' · '));
  $('edit').disabled = entry.status === 'superseded' || entry.expired;
  $('confirm').hidden = entry.status !== 'pending' || entry.expired;
  $('reject').hidden = entry.status !== 'pending';
  $('content').readOnly = $('edit').disabled;
}

async function loadPage(start = 0, focus) {
  const [config, result] = await Promise.all([
    memory.settings(), memory.search({ category: 'preference', limit, offset: start }),
  ]);
  if (!result.items.length && start) return loadPage();
  page = result;
  settings = config;
  offset = start;
  const flags = ['auto_capture', 'across_projects', 'background', 'learn_from_tasks', 'include_shared'];
  const scope = flags.filter(name => config[name]).join('、') || '未开启附加选项';
  set('summary', [config.enabled ? '使用中' : '已暂停', scope, config.provider_revision_ids.length + ' 个许可的模型修订'].join(' · '));
  set('switch', config.enabled ? '暂停记忆' : '开启记忆');
  $('preview').disabled = $('organize').disabled = !config.enabled;
  $('hits').replaceChildren();
  $('list').replaceChildren(...result.items.map(item => new Option(item.status + ' · ' + item.content.slice(0, 46), item.id)));
  if (result.items.some(item => item.id === focus)) $('list').value = focus;
  $('list').disabled = !result.items.length;
  $('previous').disabled = !offset;
  $('next').disabled = !page.has_more;
  choose();
  $('panel').hidden = false;
}

async function connect() {
  clearAccount();
  const { user } = await client.auth.me();
  $('signIn').hidden = !!user;
  if (!user) return '请先登录。';
  $('signOut').hidden = false;
  set('identity', user.name + ' · ' + client.baseUrl);
  if (!memory || !(await client.capabilities()).memory?.available) return '此服务或客户端暂不支持长期记忆。';
  await loadPage();
  return '已读取本人的设置和全局偏好。';
}

// Keep one session-bound request active. After a failed mutation, re-read
// before retrying. In particular, never reuse a past confirmation.
async function run(action) {
  if (busy) return;
  busy = $('panel').disabled = true;
  for (const id of ['signIn', 'signOut', 'refresh']) $(id).disabled = true;
  $('status').dataset.state = '';
  set('status', '正在处理…');
  try {
    const message = await action(page?.items[$('list').selectedIndex]);
    set('status', message ?? '已读取当前页。');
  } catch (error) {
    const code = error.code ?? error.name;
    if (error.status === 400) {
      set('status', code + ' · 检查内容，切勿填入密钥或他人隐私。');
    } else {
      clearAccount();
      set('status', code + ' · 结果待核实，请重新读取并确认账号、内容与版本。');
    }
    $('status').dataset.state = 'error';
  } finally {
    busy = $('panel').disabled = false;
    for (const id of ['signIn', 'signOut', 'refresh']) $(id).disabled = false;
  }
}

let client, memory;
function action(id, handler) { $(id).onclick = () => run(handler); }
action('refresh', () => client ? connect() : location.reload());
action('signIn', async () => { await client.auth.login(); return connect(); });
action('signOut', async () => { clearAccount(); await client.auth.logout(); return connect(); });
action('previous', () => loadPage(Math.max(0, offset - limit)));
action('next', () => loadPage(offset + limit));
$('list').onchange = choose;

action('switch', async () => {
  const enabled = !settings.enabled;
  if (enabled && !confirm('确认启用以上设置？如已有许可，适用的后续模型请求可使用记忆。')) return '未更改设置。';
  await memory.configure({ expected_version: settings.version, enabled });
  await loadPage(offset);
  return enabled ? '已开启。' : '已暂停。';
});
action('save', async () => {
  const content = $('draft').value.trim();
  if (!content) return '请先输入偏好。';
  const entry = await memory.create({ category: 'preference', content });
  $('draft').value = '';
  await loadPage(0, entry.id);
  return '已添加，请核对候选。';
});
action('edit', async entry => {
  const content = $('content').value.trim();
  if (!content || content === entry.content) return '没有要保存的更正。';
  await memory.edit(entry.id, { expected_version: entry.version, content });
  await loadPage(0, entry.id);
  return '更正已保存，请核对当前状态。';
});
for (const operation of ['confirm', 'reject', 'forget']) {
  action(operation, async entry => {
    if ($('content').value !== entry.content) return '请先保存更正，或重新读取已保存内容。';
    if (operation === 'confirm') {
      const prior = entry.conflict && await memory.get(entry.conflict.id);
      if (prior && prior.version !== entry.conflict.version) { await loadPage(); return '先前偏好已更改，请重新核对。'; }
      const replace = prior ? '\n将替换以下偏好\n' + prior.content : '';
      if (!confirm('确认这条偏好？\n' + entry.content + replace)) return '未确认。';
      await memory.confirm(entry, prior ?? undefined);
    } else {
      if (!confirm('确认移除正文与历史版本？依赖它的回答可能不再可见。\n' + entry.content)) return '已保留。';
      await memory[operation](entry);
    }
    await loadPage(0, entry.id);
    return operation === 'confirm' ? '已确认。' : '已移除。';
  });
}
action('preview', async () => {
  $('hits').replaceChildren();
  const q = $('query').value.trim();
  if (!q) return '请先输入问题。';
  const result = await memory.recall({ q, mode: 'fulltext' });
  $('hits').replaceChildren(...result.items.map(({ item, reason }) => {
    const li = document.createElement('li');
    li.textContent = reason + ' · ' + item.content;
    return li;
  }));
  return '命中 ' + result.items.length + ' 条，预计 ' + result.tokens + ' 个 Token。';
});
action('organize', async () => {
  const job = await memory.organize();
  const show = row => set('job', row.id + ' · ' + row.status);
  show(job);
  try {
    for await (const row of memory.jobEvents(job.id, { signal: AbortSignal.timeout(20_000) })) show(row);
  } catch {
    // A disconnected stream has no bearing on the job's status.
    show(await memory.job(job.id));
  }
  await loadPage();
  return '请查看任务状态。超时后任务仍可能在服务端继续。';
});

window.addEventListener('pagehide', () => { clearAccount(); client?.close(); });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
void run(async () => {
  const { api } = await (await fetch('/config.json', { redirect: 'error', cache: 'no-store' })).json();
  client = createFeraeClient({ baseUrl: api, credentials: 'include', onSessionExpired: clearAccount });
  memory = client.memory;
  return connect();
});
