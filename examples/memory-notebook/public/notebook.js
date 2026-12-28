import { createFeraeClient, protocol } from '/sdk/browser.js'

const $ = id => document.getElementById(id)
const text = (tag, body, cls = '') => {
  const element = document.createElement(tag)
  element.className = cls
  element.textContent = body
  return element
}
function notice(body, error = false) {
  $('notice').textContent = body
  $('notice').className = error ? 'error' : ''
}
const client = createFeraeClient({
  baseUrl: 'http://localhost:4333', credentials: 'include', onSessionExpired: reset
})
const m = client.memory
const labels = {pending: '待确认', confirmed: '已确认', superseded: '已取代',
  preference: '偏好', decision: '决策', goal: '目标', observation: '观察', profile: '个人信息',
  lesson: '教训', hypothesis: '假设', method: '方法', local: '仅管理', auto: '自动', selected: '仅选中',
  direct: '直接使用', inherited: '历史依赖', capture: '新候选', manual: '手工录入', source: '材料',
  inferred: '自动提议', explicit: '明确要求', outcome: '任务结果', agent: '工具', import: '导入'}
const toggles = ['enabled','auto_capture','across_projects','include_shared','background','learn_from_tasks']
const pageSize = 8
let registration, signal, settings, shown, prior, project, models = [], rows = [], offset = 0
let busy = false, jobId, watch, timer
const idOf = item => ({ id:item.id, version:item.version })
const revision = () => $('agent').value || undefined
const shared = () => $('shared').checked
const scope = () => ({ project_id: $('project').value || undefined, agent_id: shared() ? undefined : revision() })
const query = () => ({ ...scope(), shared: shared() || undefined, q: $('q').value.trim() || undefined,
  status: $('status').value || undefined })
const selected = () => rows.filter(row => $('list').querySelector('[data-pin="' + row.id + '"]')?.checked)
const age = item => item.expired ? '已过期' : labels[item.status]
const valid = item => !item.expired && item.status === 'confirmed' && item.policy !== 'local'

function reset() {
  watch?.abort()
  clearTimeout(timer)
  client.close()
  document.body.replaceChildren(text('p', '正在重新检查登录状态…'))
  location.reload()
}

async function data(result) {
  const { data, error, response } = await result
  if (!response.ok || !data) throw Object.assign(new Error(), {status:response.status, code:error?.code})
  return data
}
async function run(action) {
  if (busy) return
  busy = true
  document.body.dataset.busy = 'yes'
  $('book').inert = $('entry').inert = true
  notice('处理中…')
  try {
    const message = await action()
    notice(message || '已更新')
  } catch (error) {
    if (signal?.aborted || !document.body.isConnected || !$('book')) return
    const code = /^[a-z_]{2,55}$/i.test(error.code) ? error.code : '操作未完成'
    if ([403,404].includes(error.status)) {
      clearView()
      notice('内容不可用，请刷新权限。' + code, true)
    } else if (error.status === 409 && settings) {
      const draft = shown ? { id:shown.id, text:$('correction').value } : null
      try {
        await loadSettings()
        await loadScope()
        if (draft && rows.some(i => i.id === draft.id)) {
          await detail(draft.id)
          $('correction').value = draft.text
        }
      } catch { clearView() }
      notice('已重查，请对照当前内容再决定。' + code, true)
    } else notice((error.status ? error.status + ' · ' : '') + code + '，请核对后重试', true)
  } finally {
    if ($('book')) {
      $('book').inert = $('entry').inert = false
      document.body.dataset.busy = 'no'
      busy = false
    }
  }
}
function on(id, event, task) {
  $(id).addEventListener(event, e => {
    e.preventDefault()
    void run(task)
  })
}
const click = (id, task) => on(id, 'click', task)
const submit = (id, task) => on(id, 'submit', task)
function options(id, list, first, name = item => item.name) {
  $(id).replaceChildren(new Option(first, ''), ...list.map(item => new Option(name(item), item.id)))
}
async function session() {
  const { user } = await client.auth.me()
  if (!user) {
    $('entry').hidden = false
    $('joinInfo').textContent = registration === 'bootstrap'
      ? '实例尚未初始化，请使用一次性凭据注册首位所有者。' : '新成员请使用邀请注册。'
    $('login').hidden = registration === 'bootstrap'
    return '请完成身份验证'
  }
  signal = client.bindSession().signal
  const info = await client.capabilities({signal})
  $('entry').hidden = true
  $('exit').hidden = false
  $('who').textContent = user.name
  if (!info.account || !info.memory?.available || !m) return '此服务暂未提供个人记忆'
  $('newProject').hidden = !info.account.can_create_project
  await Promise.all([loadSettings(), loadScopes(), recentJobs()])
  await loadScope()
  $('book').hidden = false
  return '已连接'
}
async function start() {
  const health = await fetch(client.baseUrl + '/health', {cache:'no-store', credentials:'omit'})
  if (!health.ok || (await health.json()).status !== 'ok') throw new Error()
  const status = await data(client.api.GET('/api/v1/system/status'))
  const info = await client.capabilities()
  if (info.product !== 'Ferae' || !info.api_versions.includes('v1') || status.rp_id !== 'localhost') {
    throw new Error()
  }
  $('version').textContent = info.product + ' ' + info.version + '  ·  API v1  ·  契约 ' + info.contract_version
  registration = status.registration
  return session()
}
submit('registration', async () => {
  const token = $('token').value.trim()
  $('token').value = ''
  await client.auth.register({name:$('name').value.trim(),
    ...(registration === 'bootstrap' ? {bootstrap_token:token} : {invitation_token:token})})
  $('registration').reset()
  return session()
})
click('login', async () => { $('registration').reset(); await client.auth.login(); return session() })
click('exit', async () => { await client.auth.logout(); reset() })
$('refresh').onclick = () => location.reload()
window.addEventListener('pageshow', e => { if (e.persisted) reset() })

async function loadSettings() {
  const [prefs, providers] = await Promise.all([m.settings(signal), data(client.api.GET('/api/v1/providers', {signal}))])
  settings = prefs
  $('flag').hidden = false
  $('flag').className = prefs.enabled ? '' : 'off'
  $('flag').textContent = prefs.enabled ? '已开启' : '已暂停'
  $('settingVersion').textContent = '设置第 ' + prefs.version + ' 版 · 许可 ' + prefs.provider_revision_ids.length + ' 个修订'
  toggles.forEach(key => { $(key).checked = prefs[key] })
  $('token_budget').value = prefs.token_budget
  models = providers.items.map(({id,revision_id,model,base_url,purpose}) => ({id,revision_id,model,base_url,purpose}))
  const byId = new Map(models.map(p => [p.revision_id, p]))
  for (const id of prefs.provider_revision_ids) if (!byId.has(id)) byId.set(id, null)
  $('destinations').replaceChildren()
  if (!byId.size) $('destinations').append(text('p', '暂无可用模型'))
  for (const [id, p] of byId) {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.value = id
    box.checked = prefs.provider_revision_ids.includes(id)
    const label = text('label', (p ? [p.model,p.purpose,p.base_url].join(' · ') : '旧修订，仅可取消') + '\n' + id)
    label.prepend(box)
    $('destinations').append(label)
  }
  $('organize').disabled = !prefs.enabled
}
submit('prefs', async () => {
  const patch = { expected_version:settings.version }
  for (const key of toggles) if ($(key).checked !== settings[key]) patch[key] = $(key).checked
  const budget = Number($('token_budget').value)
  if (budget !== settings.token_budget) patch.token_budget = budget
  const ids = [...$('destinations').querySelectorAll('input:checked')].map(x => x.value)
  if (ids.length !== settings.provider_revision_ids.length || ids.some(id=>!settings.provider_revision_ids.includes(id))) {
    const targets = ids.map(id => {
      const model = models.find(item => item.revision_id === id)
      return [model?.model,model?.purpose,model?.base_url,id].filter(Boolean).join(' · ')
    })
    if (!confirm('更新整个账号的记忆发送许可？此设置会影响所有适用项目。\n' +
        (targets.join('\n') || '取消全部模型许可'))) return '尚未保存'
    patch.provider_revision_ids = ids
  }
  if (Object.keys(patch).length === 1) return '设置未变更'
  await m.configure(patch, signal)
  await loadSettings()
  await loadScope()
  await recentJobs()
  return '已保存许可'
})
async function loadScopes() {
  const [projects, agents] = await Promise.all([
    data(client.api.GET('/api/v1/projects',{params:{query:{status:'active'}}, signal})), m.agents(signal)
  ])
  options('project', projects.items, '全局（无项目）', p=>p.title)
  options('agent', agents.items, '本人（无 Agent）')
}
// A newly created project or identity also switches the active scope.
async function changeScope() {
  $('add').reset()
  $('filter').reset()
  $('question').value = ''
  // Keep "off" and "selected" restrictive. loadScope removes any old pins.
  if (!$('project').value) $('shared').checked = false
  if (shared()) $('agent').value = ''
  await loadScope()
}
for (const id of ['agent','project','shared']) on(id,'change',changeScope)
submit('newAgent', async () => {
  const item = await m.createAgent({name:$('agentName').value.trim(),role:'研究助手',template_key:'reader'}, signal)
  $('agent').add(new Option(item.name,item.id))
  $('agent').value = item.id
  $('newAgent').reset()
  await changeScope()
})
submit('newProject', async () => {
  const item = await data(client.api.POST('/api/v1/projects',{body:{title:$('projectName').value.trim(),visibility:'private'}, signal}))
  $('project').add(new Option(item.title,item.id))
  $('project').value = item.id
  $('newProject').reset()
  await changeScope()
})
function clearDetail() {
  shown = prior = null
  $('emptyDetail').hidden = false
  $('detail').hidden = true
  for (const id of ['facts','text','compare','source','versions']) $(id).replaceChildren()
  $('correction').value = ''
  document.querySelectorAll('.current').forEach(e=>e.classList.remove('current'))
}
function clearView() {
  clearTimeout(timer)
  rows = []
  clearDetail()
  for (const id of ['summary','list','answer']) $(id).replaceChildren()
  $('pages').hidden = true
}
async function loadScope() {
  clearView()
  const {project_id,agent_id} = scope()
  $('shared').disabled = !project_id
  $('agent').disabled = shared()
  $('newAgent').hidden = shared()
  $('editor').hidden = shared()
  $('askArea').hidden = !project_id
  $('listTitle').textContent = shared() ? '项目共享' : project_id
    ? (agent_id ? '项目内的助手' : '项目私有') : (agent_id ? '专属助手' : '我的全局条目')
  project = undefined
  if (project_id) {
    const [cap,docs] = await Promise.all([client.capabilities({projectId:project_id,signal}),
      data(client.api.GET('/api/v1/documents',{params:{query:{project_id}},signal}))])
    project = cap.project
    if (!project || project.id !== project_id) throw new Error()
    options('doc',docs.items.filter(i=>i.parse_status === 'ready'),'选择一份资料',i=>i.title)
    const chats = models.filter(p=>p.purpose === 'chat' && cap.account.providers.some(x=>
      x.id === p.id && x.revision_id === p.revision_id && x.execution === 'authorized'))
    options('model',chats,'选择有执行授权的模型',p=>p.model + ' · ' + p.base_url)
  }
  await list()
}
async function list(at = 0) {
  clearView()
  offset = at
  const params = query()
  const [page,total] = await Promise.all([m.search({...params,offset,limit:pageSize},signal),m.stats(params,signal)])
  rows = page.items
  $('summary').textContent = total.total + ' 条 · ' + total.pending + ' 待确认 · ' + total.uses + ' 次使用'
  if (!rows.length) $('list').append(text('p','此范围内暂无匹配内容'))
  for (const item of rows) {
    const row = text('div','','row')
    row.dataset.id = item.id
    if (valid(item)) {
      const pin = document.createElement('input')
      pin.type = 'checkbox'
      pin.dataset.pin = item.id
      pin.setAttribute('aria-label','指定此版本')
      row.append(pin)
    }
    const open = text('button',item.content)
    open.append(text('span',[labels[item.category],labels[item.policy],'v'+item.version,item.share?'已共享':null].filter(Boolean).join(' · '),'muted'))
    open.onclick = () => run(() => detail(item.id))
    row.append(open, text('span',age(item),'tag '+item.status))
    $('list').append(row)
  }
  $('pages').hidden = !offset && !page.has_more
  $('prev').disabled = !offset
  $('next').disabled = !page.has_more
  const expiry = rows.filter(i=>i.expires_at && !i.expired).map(i=>Date.parse(i.expires_at))
  if (expiry.length) timer = setTimeout(() => {
    clearView()
    void run(() => list(at))
  },Math.min(2147483647,Math.max(500,Math.min(...expiry)-Date.now()+150)))
}
submit('filter', () => list())
click('next', () => list(offset+pageSize))
click('prev', () => list(Math.max(0,offset-pageSize)))
submit('add',async () => {
  const i = await m.create({...scope(),content:$('content').value.trim(),category:$('category').value,
    policy:$('policy').value,slot:$('slot').value.trim()||undefined},signal)
  $('add').reset()
  $('filter').reset()
  await list()
  await detail(i.id)
  return '候选已保存，请核对'
})

async function detail(id) {
  clearDetail()
  const item = await m.get(id,signal)
  const own = item.scope !== 'shared'
  const previous = item.conflict ? await m.get(item.conflict.id,signal) : null
  const versions = own ? (await m.versions(id,undefined,signal)).items : []
  if (item.conflict?.version !== previous?.version || item.conflict?.id !== previous?.id ||
      item.project_id !== (scope().project_id ?? null) || item.agent_id !== (scope().agent_id ?? null) ||
      shared() === own) {
    await list()
    return '范围或版本已变化，请重选'
  }
  shown = item
  prior = previous
  document.querySelector('[data-id="' + id + '"]')?.classList.add('current')
  $('emptyDetail').hidden = true
  $('detail').hidden = false
  $('facts').textContent = [labels[item.origin],labels[item.category],age(item),labels[item.policy],'v'+item.version].join(' · ') +
    '\n槽位 ' + (item.slot ?? '未设') + ' · 到期 ' + (item.expires_at ? new Date(item.expires_at).toLocaleString():'未设') +
    '\n出现 ' + item.occurrences + ' 次 · 使用 ' + item.use_count + ' 次' + (item.indexed ? ' · 已索引' : '')
  $('text').textContent = item.content
  $('compare').hidden = !prior
  if (prior) $('compare').textContent = '确认后将取代旧条目 v' + prior.version + ' · ' + age(prior) + '\n' + prior.content
  $('source').textContent = JSON.stringify(item.source,null,2)
  $('versions').replaceChildren(...versions.map(v => text('p','v'+v.version+' · '+labels[v.status]+'\n'+v.content)))
  $('edit').hidden = $('history').hidden = !own
  const editable = own && !item.expired && item.status !== 'superseded'
  $('correction').disabled = $('saveEdit').disabled = !editable
  $('correction').value = editable ? item.content : ''
  $('confirm').hidden = !own || item.status !== 'pending' || item.expired
  $('confirm').textContent = prior ? '确认并替换' : '确认'
  $('reject').hidden = !own || item.status !== 'pending'
  $('share').hidden = !own || !project?.can_write || item.scope !== 'project' || item.origin !== 'manual' || !valid(item) || !!item.share
  $('withdraw').hidden = !own || !item.share
}
async function revised(item) {
  await list()
  if (item) await detail(item.id)
}
submit('edit', async () => {
  if ($('saveEdit').disabled) return '此版本已无法更正'
  await revised(await m.edit(shown.id,{expected_version:shown.version,content:$('correction').value.trim()},signal))
  return '已保存更正，请核对状态'
})
click('confirm', async () => {
  await revised(await m.confirm(shown,prior ?? undefined,signal))
  return '已确认'
})
click('reject', async () => {
  if (!confirm('拒绝后将清除此候选及其修订，确定继续？')) return '未拒绝'
  await m.reject(shown,signal)
  await revised()
  return '已拒绝候选'
})
click('forget', async () => {
  if (!confirm('遗忘会清除当前内容、历史版本和分享，确定继续？')) return '已取消遗忘'
  await m.forget(shown,signal)
  await revised()
  return '已遗忘'
})
click('share', async () => {
  if (!confirm('向当前项目成员共享此版本？成员可阅读，不许可向模型转发。')) return '未共享'
  await revised(await m.share(shown,[],signal))
  return '已共享给项目成员'
})
click('withdraw', async () => {
  await revised(await m.withdraw(shown,signal))
  return '已撤回共享'
})

function memoryMode() {
  const pins = selected()
  if ($('mode').value === 'selected') {
    if (!pins.length || pins.length > pageSize) return null
    return m.select(pins.map(idOf),scope().agent_id)
  }
  return $('mode').value === 'off' ? { mode:'off' } : {mode:'auto',agent_id:scope().agent_id}
}
click('recall',async () => {
  $('answer').replaceChildren()
  const option = memoryMode(), q = $('question').value.trim()
  if (!q) return '请输入问题'
  if (!option) return '请在本页勾选 1 至 8 条可用记忆'
  if (option.mode === 'off') return '临时提问不会召回记忆'
  const result = await m.recall({...scope(),q,items:option.items},signal)
  $('answer').append(text('p', '预览 · ' + result.mode + ' · ' + result.tokens + ' token'))
  for (const {item, reason, tokens} of result.items) {
    $('answer').append(text('p', item.content + '\n' + reason + ' · v' + item.version + ' · ' + tokens + ' token'))
  }
  return result.items.length ? '预览不计使用次数' : '未命中'
})
click('ask',async () => {
  $('answer').replaceChildren()
  const memory = memoryMode(), question = $('question').value.trim()
  const model = models.find(p=>p.id === $('model').value)
  if (!memory) return '请在本页勾选 1 至 8 条可用记忆'
  if (!question || !model || !$('doc').value) return '请填写问题、资料和模型'
  const projectId = scope().project_id
  const cap = await client.capabilities({projectId, signal})
  if (!cap.account.providers.some(p=>p.id === model.id && p.revision_id === model.revision_id && p.execution === 'authorized')) {
    return '执行授权或修订已变化，请刷新'
  }
  const turn = await client.project(projectId,signal).ask(question,{
    memory, provider_id:model.id,document_ids:[$('doc').value],retrieval_mode:'fulltext'
  })
  const receipt = await m.uses('conversation',turn.id,signal)
  const evidence = []
  for (const citation of turn.citations) {
    const {document_id:id,revision_id,source_block_id:block_id,quote} = citation
    const blocks = await data(client.api.GET('/api/v1/documents/{id}/blocks',{params:{path:{id},query:{revision_id,block_id}},signal}))
    const found = blocks.items.find(b=>b.id === block_id && b.revision_id === revision_id && b.document_id === id)
    const quoted = quote ?? citation.text
    const normalize = value => value.replace(/\s+/gu, ' ').trim()
    if (found && blocks.revision_id === revision_id && quoted &&
        protocol.matchesSavedCitation(protocol.citationLocator(citation), { ...found, ordinal:found.ordinal ?? 0,heading:found.heading ?? null }) &&
        normalize(found.text).includes(normalize(quoted))) evidence.push(text('p','原文 · ' + quoted,'muted'))
  }
  const lines = receipt.items.map(u=>text('p',labels[u.relation]+' · '+u.reason+' · v'+u.version+' · '+u.tokens+' token','muted'))
  $('answer').replaceChildren(text('p',turn.answer),...evidence,text('p','使用回执 · '+lines.length+' 项'),...lines)
  return '已核对 ' + evidence.length + ' / ' + turn.citations.length + ' 条引文'
})
for (const id of ['mode','doc','model','question','list']) $(id).addEventListener('input', () => $('answer').replaceChildren())

function showJob(j) {
  jobId = j?.id
  $('job').textContent = j ? j.kind + ' · ' + j.status + ' · 游标 ' + j.event_cursor +
    '\n已处理 ' + j.progress.processed + ' 项 · 已索引 ' + j.progress.indexed + ' 项' +
    (j.error_code ? '\n' + j.error_code : '') : '暂无任务'
  $('cancelJob').hidden = !['running','queued'].includes(j?.status)
}
async function recentJobs() {
  const first = (await m.jobs(signal)).items[0]
  if (first) observe(await m.job(first.id, signal))
  else showJob()
}
function observe(job) {
  watch?.abort()
  watch = new AbortController()
  const local = AbortSignal.any([watch.signal,signal])
  showJob(job)
  if ($('cancelJob').hidden) return
  void (async () => {
    for await (const row of m.jobEvents(job.id,{signal:local,cursor:job.event_cursor})) {
      if (local.aborted) return
      showJob(row)
      if ($('cancelJob').hidden) return
    }
    showJob(await m.job(job.id,local))
  })().catch(()=>{if (!local.aborted) notice('任务订阅中断，请查看进度',true)})
}
click('jobs',recentJobs)
click('organize',async () => {
  observe(await m.organize({signal,key:crypto.randomUUID()}))
  return '任务已提交'
})
click('cancelJob',async () => {
  const id = jobId
  await m.cancelJob(id,signal)
  observe(await m.job(id,signal))
  return '已重查任务状态'
})

void run(start)
