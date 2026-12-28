import { createFeraeClient } from './sdk/browser.js';
import { probe, myProjects } from './http.js';
import * as flow from './flows.js';

const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value ?? ''; };
const required = id => flow.check($(id).value.trim(), 'empty_input');
const take = id => {
  const value = $(id).value;
  $(id).value = '';
  return value;
};
function options(id, entries, selected) {
  const empty = {
    projects: '暂无项目', providers: '暂无可选聊天模型', pending: '没有待恢复的上传',
    documents: '暂无资料', blocks: '没有可用的原文块',
  };
  if (!entries.length) entries = [['', empty[id]]];
  $(id).replaceChildren(...entries.map(([key, label]) => new Option(label, key)));
  if (entries.some(([key]) => key === selected)) $(id).value = selected;
}
function items(id, values) {
  $(id).replaceChildren(...values.map(value => {
    const item = document.createElement('li');
    item.textContent = value;
    return item;
  }));
}
function download(blob, name) {
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = name.replace(/[^\p{L}\p{N}._-]/gu, '_');
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const messages = {
  NotAllowedError: '设备验证未完成，请检查安全上下文和凭证后重试。',
  TypeError: '连接中断或来源不可用。请核对地址、网络、CORS 和代理设置。',
  password_too_short: '保险箱密码至少需要 12 个字符。',
  empty_input: '请填写必填项或先选择记录。',
  SESSION_CHANGED: '登录已变化，请重新检查会话。',
  AUTH_REQUIRED: '请先登录。',
  version_conflict: '其他页面已更新，重新读取后再决定如何修改。',
  VERSION_CONFLICT: '已有更新。请先核对服务器上的记录，再决定保留哪个版本。',
  IDEMPOTENCY_CONFLICT: '已有同一操作号的不同请求，请核对原请求和执行结果。',
  REVISION_CONFLICT: '已有新的资料修订，请重新读取后核对。',
  RATE_LIMITED: '请求过于频繁，请稍后重新读取状态。',
  revision_changed: '资料修订已更改，请重新打开原文。',
  review_changed: '待审节点已变更，请重新核对。',
  workflow_changed: '工作流已变化，重新获取预览后再确认。',
  revision_conflict: '任务组版本已变化，请重新查看任务组。',
  tool_unavailable: '当前项目缺少示例所需的内置工具。',
  authorization_required: '此模型修订没有有效执行许可，请检查模型授权。',
  model_auth_failed: '上游模型拒绝了凭据或调用权限。',
  no_file: '请选择需要上传的原文件。',
  empty_blocks: '暂时没有原文块，请检查解析状态。',
  invalid_progress: '百分数必须在 0 到 100 之间。',
};
let client, user, info, setup, operation;
let project, library, source, page, blockOffset, uploadKey;
let providers = [], vaultId, csvVersion, group, template, job, review;
const projectClient = signal => client.project(project.id, signal);
const profile = () => providers.find(p => p.id === $('providers').value);
const block = () => page?.blocks.items.find(b => b.id === $('blocks').value);
const reportId = () => group?.tasks.find(t => t.key === 'report' && t.status === 'succeeded')?.result?.version_id;
const publishedId = () => job?.status === 'succeeded' && job.result?.published?.version_id;
const optionPending = () => client?.uploads.snapshot().entries.find(e => e.key === $('pending').value);
const waiting = () => flow.pendingReport(group);

function controls() {
  const busy = Boolean(operation);
  $('stop').disabled = !busy;
  $('restore').disabled = busy;
  $('signIn').disabled = busy || !setup || !!user;
  $('signIn').hidden = !!user;
  $('logout').disabled = busy || !user;
  $('account').disabled = busy || !user;
  $('createProject').disabled = !info?.account?.can_create_project;
  $('useProject').disabled = !$('projects').value;
  $('library').disabled = !project;
  $('history').disabled = !project;
  $('automation').disabled = !project?.can_write;
  $('reader').disabled = !source || !page;
  $('dialogue').disabled = !source || !page;
  const canUpload = info?.account?.can_upload && project?.can_write;
  for (const id of ['sample', 'upload']) $(id).disabled = !canUpload;
  for (const id of ['resume', 'cancelUpload']) $(id).disabled = !optionPending();
  $('open').disabled = !$('documents').value;
  $('prevDocs').disabled = !library?.offset;
  $('nextDocs').disabled = !library || library.offset + library.items.length >= library.total;
  $('prev').disabled = !blockOffset;
  $('next').disabled = !page?.blocks.has_more;
  for (const id of ['savePosition', 'highlight', 'saveNote']) $(id).disabled = !block();
  const sameGroup = group?.id === $('groupId').value.trim();
  const sameJob = job?.id === $('jobId').value.trim();
  const activeGroup = group && !['succeeded', 'failed', 'partial', 'cancelled'].includes(group.status);
  const activeJob = job && ['queued', 'running'].includes(job.status);
  $('prepare').disabled = !!activeGroup || !!activeJob;
  $('startGroup').disabled = !csvVersion || !!activeGroup || !!activeJob;
  $('refreshGroup').disabled = !$('groupId').value.trim();
  $('refreshWorkflow').disabled = !$('jobId').value.trim();
  $('cancelGroup').disabled = !sameGroup || !activeGroup;
  $('approveGroup').disabled = !sameGroup || !waiting();
  $('report').disabled = !sameGroup || !reportId();
  $('startWorkflow').disabled = !sameGroup || !reportId() || !!activeJob;
  $('cancelWorkflow').disabled = !sameJob || !activeJob;
  $('approveWorkflow').disabled = !sameJob || review?.preview.op.kind !== 'publish' || !$('publication').textContent;
  $('published').disabled = !sameJob || !publishedId();
  $('newProvider').disabled = !vaultId || !client?.credentials.isUnlocked(vaultId);
  $('ask').disabled = !profile();
  $('temporary').disabled = profile()?.scope !== 'personal' || !profile()?.can_manage ||
    !client?.credentials.isUnlocked(profile()?.vault_id);
}

function status(message, state) {
  text('status', message);
  $('status').dataset.state = state;
}
async function perform(action) {
  if (operation) return;
  operation = new AbortController();
  controls();
  status('正在处理…', 'busy');
  try {
    const message = await action(operation.signal);
    status(message || '操作完成', 'done');
  } catch (error) {
    if (['SESSION_CHANGED', 'AUTH_REQUIRED'].includes(error.code)) resetAccount();
    if (error.name === 'AbortError') {
      status('已停止本地等待。已提交的任务和请求请查询服务器状态。', 'stopped');
    } else {
      const code = typeof error.code === 'string' ? error.code : error.name || 'unknown_error';
      const reason = messages[code] || '请检查输入、权限和服务状态。写入失败时先查询结果再重试。';
      status([error.status, code, reason].filter(Boolean).join(' · '), 'error');
    }
  } finally {
    operation = undefined;
    controls();
  }
}
function action(id, run) {
  $(id).addEventListener('click', () => perform(run));
}
$('stop').onclick = () => operation?.abort();

function confirmAction(title, message, label, required = false) {
  const dialog = $('confirm');
  text('promptTitle', title);
  text('promptText', message);
  text('accept', label);
  $('reject').hidden = required;
  dialog.returnValue = '';
  dialog.oncancel = event => { if (required) event.preventDefault(); };
  $('reject').onclick = () => dialog.close('no');
  $('accept').onclick = () => dialog.close('yes');
  return new Promise(resolve => {
    dialog.onclose = () => {
      text('promptText', '');
      resolve(dialog.returnValue === 'yes');
    };
    dialog.showModal();
    $(required ? 'accept' : 'reject').focus();
  });
}

function clearSource() {
  source = page = undefined;
  blockOffset = 0;
  options('blocks', []);
  for (const id of ['source', 'excerpt', 'position', 'answer', 'stages']) text(id, '');
  for (const id of ['annotations', 'hits', 'citations']) items(id, []);
  $('note').value = '';
  $('progress').value = '';
}
function clearRun() {
  group = job = review = template = undefined;
  for (const id of ['group', 'statistics', 'groupReview', 'job', 'publication', 'review']) text(id, '');
  $('groupId').value = $('jobId').value = '';
}
function clearProject() {
  clearSource();
  clearRun();
  project = library = csvVersion = uploadKey = undefined;
  items('past', []);
  for (const id of ['pending', 'documents']) options(id, []);
  for (const id of ['parse', 'inputVersion', 'scope', 'transfer']) text(id, '');
  $('file').value = '';
  $('checked').value = $('received').value = 0;
}
function resetAccount() {
  clearProject();
  if ($('confirm').open) $('confirm').close();
  client?.credentials.lock();
  user = info = vaultId = undefined;
  providers = [];
  for (const id of ['projects', 'providers']) options(id, []);
  for (const id of ['vault', 'grant', 'capabilities']) text(id, '');
  for (const id of ['token', 'name', 'password', 'secret', 'model', 'endpoint', 'title']) $(id).value = '';
  for (const id of ['query', 'question']) $(id).value = $(id).defaultValue;
  text('identity', '未登录');
  controls();
}
window.addEventListener('pagehide', () => {
  operation?.abort();
  resetAccount();
  client?.close();
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

async function loadProjects(signal) {
  // Native fetch against the same API. Validate identity before rendering.
  const result = await myProjects(client.baseUrl, signal);
  flow.check(result.user?.id === user.id, 'SESSION_CHANGED');
  options('projects', result.projects.map(p => [p.id, p.title]), project?.id);
}
async function loadProviders(signal, selected) {
  const { data } = await client.api.GET('/api/v1/providers', { signal });
  providers = data.items.filter(p => p.purpose === 'chat');
  options('providers', providers.map(p => [p.id, p.name + ' · ' + p.model + ' · ' + p.scope]), selected);
}
async function restore(signal) {
  resetAccount();
  if (!client) {
    const config = await fetch('/config.json', { signal, cache: 'no-store' }).then(response => response.json());
    client = createFeraeClient({ baseUrl: config.api, credentials: 'include', onSessionExpired: resetAccount });
  }
  const result = await probe(client.baseUrl, signal);
  setup = result.status;
  text('service', [client.baseUrl, result.info.product, result.info.version, 'API v1'].join(' · '));
  text('tokenLabel', setup.registration === 'bootstrap' ? '初始化凭据' : '邀请令牌');
  user = (await client.auth.me(signal)).user;
  info = await client.capabilities({ signal });
  text('capabilities', JSON.stringify({
    scope: info.scope, modules: info.modules, uploads: info.uploads, events: info.events,
  }, null, 2));
  if (!user) return '服务可用，请登录或注册。';
  text('identity', user.name + ' · ' + user.role);
  await loadProjects(signal);
  await loadProviders(signal);
  return '已恢复会话。新建或选择一个项目。';
}
action('restore', restore);
action('login', async signal => {
  await client.auth.login(signal);
  return restore(signal);
});
action('register', async signal => {
  const name = required('name');
  const token = flow.check(take('token'), 'empty_input');
  await client.auth.register(setup.registration === 'bootstrap' ?
    { name, bootstrap_token: token } : { name, invitation_token: token }, signal);
  return restore(signal);
});
action('logout', async signal => {
  try { await client.auth.logout({ signal }); }
  finally { resetAccount(); }
  return restore(signal);
});

function pendingUploads() {
  const pending = client.uploads.snapshot().entries.filter(entry => entry.target.project_id === project?.id &&
    !['expired', 'cancelled', 'completed'].includes(entry.stage));
  options('pending', pending.map(entry => [entry.key, entry.filename + ' · ' + entry.stage]), uploadKey);
}
async function list(signal, offset = 0, selected) {
  library = { ...await flow.documents(client, project.id, signal, offset), offset };
  options('documents', library.items.map(d => [d.id, d.title + ' · ' + d.parse_status]), selected);
  return library.total ? '找到 ' + library.total + ' 份资料。' : '项目中暂时没有资料。';
}
async function useProject(id, signal) {
  clearProject();
  const capabilities = await client.capabilities({ projectId: id, signal });
  const current = await client.project(id, signal).project();
  project = current;
  $('projects').value = id;
  text('scope', [current.title, current.id, capabilities.project.can_write ? '可写入' : '只读'].join(' · '));
  await client.uploads.initialize();
  pendingUploads();
  return list(signal);
}
$('projects').onchange = () => { clearProject(); controls(); };
action('useProject', signal => useProject(required('projects'), signal));
action('createProject', async signal => {
  const { data } = await client.api.POST('/api/v1/projects', { signal, body: { title: required('title') } });
  await loadProjects(signal);
  $('title').value = '';
  return useProject(data.id, signal);
});
action('list', signal => list(signal, 0, source?.id));
action('prevDocs', signal => list(signal, Math.max(0, library.offset - 20)));
action('nextDocs', signal => list(signal, library.offset + 20));
$('documents').onchange = () => { clearSource(); controls(); };

function showBlock() {
  text('excerpt', block()?.text ?? '当前页没有原文块。');
}
function showPosition() {
  const p = page.position;
  const here = p?.revision_id === source.revision_id;
  $('progress').value = here ? Math.round(p.progress * 10_000) / 100 : 0;
  text('position', !p ? '暂无位置' : !here ? '已有位置属于其他修订' :
    '已保存 ' + $('progress').value + '% · 版本 ' + p.version);
}
function showNotes() {
  items('annotations', page.notes.map(n => (n.kind === 'note' ? '笔记 · ' : '标注 · ') + (n.note || n.quote)));
}
async function open(sourceDoc, offset, signal) {
  const snapshot = await flow.openSource(client, sourceDoc, offset, signal);
  clearSource();
  source = sourceDoc;
  page = snapshot;
  blockOffset = offset;
  text('source', [source.title || source.filename, '修订 ' + source.revision_id].join(' · '));
  options('blocks', page.blocks.items.map((b, i) => [b.id, (offset + i + 1) + ' · ' + b.text.slice(0, 50)]));
  showBlock();
  showPosition();
  showNotes();
  flow.check(page.blocks.items.length, 'empty_blocks');
  return '已读取 ' + page.blocks.items.length + ' 个固定修订的原文块。';
}
action('open', signal => {
  const doc = library.items.find(d => d.id === required('documents'));
  return open({ ...doc, revision_id: flow.check(doc.current_revision_id, 'revision_changed') }, 0, signal);
});
$('blocks').onchange = showBlock;
action('prev', signal => open(source, Math.max(0, blockOffset - 20), signal));
action('next', signal => open(source, blockOffset + 20, signal));
action('original', async signal => {
  download(await flow.originalFile(client, source, signal), source.filename || 'ferae-source');
  return '已请求下载当前修订的原始文件。';
});

function showTransfer() {
  const entry = client.uploads.snapshot().entries.find(e => e.key === uploadKey);
  if (!entry) return;
  $('checked').value = entry.checkedBytes / entry.byteSize;
  $('received').value = entry.receivedBytes / entry.byteSize;
  text('transfer', [entry.filename, entry.stage, entry.receivedBytes + ' / ' + entry.byteSize + ' B',
    '分片 ' + (entry.session?.received_chunks.length ?? 0) + ' / ' + (entry.session?.total_chunks ?? '…')].join(' · '));
}
async function transfer(file, signal, previous) {
  if (previous) {
    uploadKey = previous.key;
    await client.uploads.resume(uploadKey, previous.hasFile ? undefined : flow.check(file, 'no_file'));
  } else {
    uploadKey = await client.uploads.start(flow.check(file, 'no_file'), { project_id: project.id }, signal);
  }
  const unsubscribe = client.uploads.subscribe(showTransfer);
  showTransfer();
  try {
    const saved = await flow.finishUpload(client, uploadKey, signal, job =>
      text('parse', '解析任务 ' + job.id + ' · ' + job.status));
    $('file').value = '';
    await list(signal, 0, saved.id);
    const doc = library.items.find(d => d.id === saved.id);
    return await open({ ...doc, id: saved.id, filename: file?.name || doc?.filename,
      revision_id: saved.revision_id }, 0, signal);
  } finally {
    unsubscribe();
    if (project) pendingUploads();
  }
}
action('upload', signal => transfer($('file').files[0], signal));
action('sample', async signal => {
  const sample = await fetch('/sample.md', { signal });
  flow.check(sample.ok, 'sample_unavailable');
  return transfer(new File([await sample.blob()], 'turbine.md', { type: 'text/markdown' }), signal);
});
action('resume', signal => transfer($('file').files[0], signal, optionPending()));
action('cancelUpload', async () => {
  const key = optionPending().key;
  uploadKey = key;
  await client.uploads.cancel(key);
  showTransfer();
  pendingUploads();
  return '已更新上传状态，请核对接收进度。';
});

action('savePosition', async signal => {
  const progress = $('progress').valueAsNumber / 100;
  page.position = await flow.setPosition(client, source, block(), page.position, progress, crypto.randomUUID(), signal);
  showPosition();
  return '已保存当前位置。';
});
for (const kind of ['note', 'highlight']) {
  action(kind === 'note' ? 'saveNote' : 'highlight', async signal => {
    const note = kind === 'note' ? required('note') : '';
    const saved = await flow.annotate(client, source, block(), kind, note, crypto.randomUUID(), signal);
    page.notes.unshift(saved);
    if (kind === 'note') $('note').value = '';
    showNotes();
    return '已保存到当前修订。';
  });
}
action('find', async signal => {
  const hits = await flow.find(client, source, required('query'), signal);
  items('hits', hits.map(hit => [hit.text, '修订 ' + hit.revision_id, JSON.stringify(hit.locator)].join('\n')));
  return '全文检索返回 ' + hits.length + ' 条结果。';
});

text('csv', flow.csv);
$('groupId').oninput = controls;
$('jobId').oninput = controls;
action('prepare', async signal => {
  const saved = await flow.prepareCsv(projectClient(signal), crypto.randomUUID());
  clearRun();
  csvVersion = saved;
  text('inputVersion', 'CSV 版本 ' + csvVersion.id);
  return '示例 CSV 已封存，可用于当前项目的 Agent。';
});
function showGroup(snapshot) {
  group = snapshot;
  $('groupId').value = group.id;
  text('group', '任务组 ' + group.status + ' · 修订 ' + group.revision);
  const stats = group.tasks.find(t => t.key === 'stats' && t.tool === 'csv.stats');
  let preview = stats?.result?.text;
  if (preview) {
    try { preview = JSON.stringify(JSON.parse(preview), null, 2); }
    catch { /* Some tool versions return plain text. */ }
  }
  text('statistics', preview ? 'CSV 统计结果\n' + preview : '');
  text('groupReview', JSON.stringify({
    goal: group.goal, revision: group.revision,
    tasks: group.tasks.map(t => ({
      key: t.key, goal: t.goal, status: t.status, tool: t.tool, version: t.version,
      environment: t.environment, inputs: t.input_version_ids,
      depends_on: t.depends_on, share_from: t.share_from, result: t.result, error: t.error_code,
    })),
  }, null, 2));
}
async function observeGroup(p, id, signal) {
  const snapshot = await flow.observeAgent(p, id, signal, showGroup);
  showGroup(snapshot);
  return waiting() ? '请核对统计结果和报告节点，再决定是否批准。' : '任务组状态 · ' + snapshot.status;
}
action('startGroup', async signal => {
  const p = projectClient(signal);
  const created = await flow.startAgent(p, csvVersion, crypto.randomUUID());
  clearRun();
  showGroup(created);
  return observeGroup(p, created.id, signal);
});
action('refreshGroup', async signal => {
  const id = required('groupId');
  const p = projectClient(signal);
  if (id !== group?.id) {
    const existing = await p.agents.show(id);
    clearRun();
    showGroup(existing);
  }
  return observeGroup(p, id, signal);
});
action('approveGroup', async signal => {
  const p = projectClient(signal);
  const updated = await flow.approveReport(p, group);
  showGroup(updated);
  return observeGroup(p, updated.id, signal);
});
action('cancelGroup', async signal => {
  const p = projectClient(signal);
  showGroup(await p.agents.act(group.id, { action: 'cancel', revision: group.revision }));
  return observeGroup(p, group.id, signal);
});

function showJob(p, snapshot) {
  job = snapshot;
  $('jobId').value = job.id;
  const stage = ['queued', 'running'].includes(job.status) ? job.progress?.stage : undefined;
  text('job', ['工作流 ' + job.status, stage, publishedId() || ''].filter(Boolean).join(' · '));
  review = undefined;
  text('publication', '');
  text('review', '');
  review = p.workflows.pendingApproval(job);
  if (review?.preview.op.kind === 'publish') {
    const report = flow.check(review.preview.inputs[0]?.output.report, 'review_changed');
    text('publication', '待发布的项目报告\n' + report);
  }
  text('review', review ? JSON.stringify(review, null, 2) : '');
}
async function observeJob(p, id, signal) {
  const result = await flow.observeWorkflow(p, id, signal, snapshot => showJob(p, snapshot));
  showJob(p, result);
  return review ? '请核对输入、操作和摘要。批准后会生成项目可见的产物。' : '工作流状态 · ' + job.status;
}
action('startWorkflow', async signal => {
  const p = projectClient(signal);
  template ??= await flow.publication(p);
  const created = await flow.startPublication(p, template, reportId(), crypto.randomUUID());
  showJob(p, created);
  return observeJob(p, created.id, signal);
});
action('refreshWorkflow', signal => observeJob(projectClient(signal), required('jobId'), signal));
action('approveWorkflow', async signal => {
  const p = projectClient(signal);
  flow.check(review?.preview.op.kind === 'publish', 'review_changed');
  // The SDK checks the exact cursor, node and operation hash in this preview.
  const submitted = await p.workflows.approve(review);
  showJob(p, submitted);
  return observeJob(p, submitted.id, signal);
});
action('cancelWorkflow', async signal => {
  const p = projectClient(signal);
  let receipt = await p.workflows.cancel(job.id);
  if (['queued', 'running'].includes(receipt.status)) receipt = await client.waitForJob(job.id, { signal });
  showJob(p, receipt);
  return '取消请求后的实际状态 · ' + job.status;
});
for (const [id, target] of [['report', reportId], ['published', publishedId]]) {
  action(id, async signal => {
    const version = target();
    download(await flow.artifact(projectClient(signal), version), 'ferae-' + version + '.md');
    return '已校验产物的 SHA-256 并请求下载。';
  });
}

action('newVault', async signal => {
  const password = take('password');
  flow.check(password.length >= 12, 'password_too_short');
  const { vault, recovery } = await client.credentials.createVault({
    scope: 'personal', name: '浏览器示例', primary: { kind: 'password', password },
  }, signal);
  const kept = await confirmAction('请离线保存恢复密钥',
    '只显示一次。它用于解锁这个保险箱。账号恢复不会自动恢复保险箱。\n\n' + recovery, '我已离线保管', true);
  signal.throwIfAborted();
  if (!kept) return '没有确认离线保管。';
  vaultId = vault.id;
  text('vault', '已解锁个人保险箱 ' + vaultId);
  return '保险箱已建立，可以保存模型配置。';
});
action('newProvider', async signal => {
  const key = take('secret');
  const saved = await client.credentials.createProvider({
    name: '浏览器示例', vault_id: vaultId, scope: 'personal', purpose: 'chat', protocol: 'openai',
    base_url: required('endpoint'), model: required('model'),
  }, key, signal);
  await loadProviders(signal, saved.id);
  return '配置已加密保存。还没有授予新的服务器执行许可。';
});
action('refreshProviders', signal => loadProviders(signal, $('providers').value));
$('providers').onchange = controls;
action('lock', () => {
  client.credentials.lock();
  text('vault', '保险箱已在本页锁定。');
  return '本地已锁定，既有服务器许可不受影响。';
});

async function question(temporary, signal) {
  const { signal: session } = client.bindSession();
  const chosen = profile();
  const request = {
    project_id: project.id, document_id: source.id, provider_id: chosen.id, question: required('question'),
  };
  const expires_at = new Date(Date.now() + 3 * 60_000).toISOString();
  const warning = temporary ?
    '向 Ferae 提交可用密钥，允许此个人模型修订在 ' + expires_at + ' 前执行。范围不限于这一次提问。完成后尝试撤销。' :
    '仅使用已经存在的服务器执行许可，不会新建授权。';
  const accepted = await confirmAction('确认模型调用', [
    '将把问题及文档检索片段发给此服务，可能产生费用。',
    chosen.base_url, chosen.model, '修订 ' + chosen.revision_id, '资料 ' + (source.title || source.filename),
    '资料 ID ' + source.id, request.question, warning,
  ].join('\n'), temporary ? '同意短期授权并发送' : '确认发送');
  if (!accepted) return '已返回，没有发送问题或创建授权。';
  session.throwIfAborted();
  signal.throwIfAborted();
  const { data } = await client.api.GET('/api/v1/providers', { signal, cache: 'no-store' });
  flow.check(data.items.some(p => p.id === chosen.id && p.revision_id === chosen.revision_id), 'revision_changed');
  const stages = [];
  items('citations', []);
  text('answer', '');
  text('stages', '正在连接 SSE…');
  let grant;
  if (temporary) {
    flow.check(chosen.scope === 'personal' && Date.parse(expires_at) > Date.now(), 'invalid_execution_permission');
    text('grant', '正在申请短期授权。若连接中断，请检查当前账号的授权记录。');
    grant = await client.credentials.grant(chosen, { mode: 'temporary', expires_at }, signal);
    text('grant', '临时许可 ' + grant.id + ' · ' + expires_at);
  }
  try {
    const result = await flow.ask(client, request, signal, stage => {
      stages.push(stage);
      text('stages', stages.join(' → '));
    });
    text('stages', [...stages, 'complete'].join(' → '));
    text('answer', result.answer);
    items('citations', result.citations.map(c => [
      c.quote || c.text, '资料 ' + c.document_id, '修订 ' + c.revision_id, '原文块 ' + c.source_block_id,
    ].join('\n')));
    return '对话已完成，收到 ' + result.citations.length + ' 条引用。';
  } finally {
    // A local abort must not suppress cleanup. A different session must not inherit it.
    if (grant) {
      try {
        await client.credentials.revoke(grant.id, session);
        text('grant', '本次临时授权已撤销。');
      } catch (error) {
        if (!session.aborted) text('grant', '无法确认撤销，请检查授权 ' + grant.id + ' · ' + expires_at);
        throw error;
      }
    }
  }
}
action('temporary', signal => question(true, signal));
action('ask', signal => question(false, signal));
action('history', async signal => {
  items('past', []);
  const { data } = await client.api.GET('/api/v1/conversations', {
    params: { query: { project_id: project.id } }, signal, cache: 'no-store',
  });
  items('past', data.items.map(row => [
    row.created_at, row.question, row.answer, row.citations.length + ' 条引用',
  ].join(' · ')));
  return data.items.length ? '已读取个人问答记录。' : '本项目暂无可见的个人问答。';
});
void perform(restore);
