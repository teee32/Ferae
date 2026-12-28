import apiOrigin from './connection.js'
import { createFeraeClient, DomainError, WasmUnavailableError } from './browser.js'
import { mountReader } from './reader.js'
import { mountResearch } from './research.js'

const el = (id) => document.getElementById(id)
const write = (id, value = '') => {
  el(id).textContent = value
}
const show = (id, visible = true) => {
  el(id).hidden = !visible
}
const sessionChannel = new BroadcastChannel('observation-session')
const life = new AbortController()
const client = createFeraeClient({
  baseUrl: apiOrigin,
  credentials: 'include',
  signal: life.signal,
  onSessionExpired: () => leave(false),
})
const query = new URLSearchParams(location.search)
const uuid = () => crypto.randomUUID()
const id = (key) => (/^[a-f0-9-]{36}$/i.test(query.get(key)) ? query.get(key) : undefined)
const navigate = (params) => location.assign('/?' + new URLSearchParams(params))
const load = async (path, parameters = {}, method = 'GET', body, headers) => {
  const res = await client.api[method]('/api/v1' + path, { params: parameters, body, headers })
  return res.data
}
const get = (path, params, query) => load(path, { path: params, query })
const send = (method, path, params, body, headers, query) =>
  load(path, { path: params, query }, method, body, headers)
const sha = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex()
function ensure(condition, reason) {
  if (!condition) throw new Error('检查失败 ' + reason)
}
function save(bytes, filename) {
  const a = document.createElement('a')
  a.download = filename
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
const storagePrefix = 'ferae-acceptance/' + apiOrigin + '/'
function clearReadingSession() {
  for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith(storagePrefix)) sessionStorage.removeItem(key)
  }
}
function leave(announce) {
  document.body.replaceChildren()
  if (announce) sessionChannel.postMessage('changed')
  sessionChannel.close()
  life.abort()
  client.close()
  clearReadingSession()
  location.replace('/')
}
sessionChannel.onmessage = () => leave(false)
window.addEventListener('pagehide', () => {
  sessionChannel.close()
  life.abort()
  client.close()
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})
function fail(error) {
  if (life.signal.aborted || error?.name === 'AbortError') return
  if (error?.status === 401 || error?.code === 'SESSION_CHANGED') return leave(false)
  if (error instanceof WasmUnavailableError) {
    write('error', error.code + ' · ' + error.message)
    return
  }
  const text =
    error instanceof DomainError
      ? [error.status, error.code].join(' ')
      : error.message?.startsWith('检查失败 ')
        ? error.message
        : error.name
  write('error', text)
  if ([403, 404].includes(error?.status) || error?.code === 'access_changed') {
    // 立即清理该页关联的资料、订阅和编辑上下文。再次打开需重查权限。
    el('space')?.remove()
    el('project')?.remove()
    el('shelf')?.replaceChildren(
      Object.assign(document.createElement('a'), { href: '/', textContent: '权限变化，请重新打开可见列表' }),
    )
    clearReadingSession()
    life.abort()
    client.close()
    show('exit', false)
  }
}
function bind(button, action) {
  const node = typeof button === 'string' ? el(button) : button
  node.dataset.bound = 'true'
  node.onclick = async () => {
    node.disabled = true
    write('error')
    try {
      await action()
    } catch (e) {
      fail(e)
    } finally {
      node.disabled = false
    }
  }
}
function link(parent, text, action) {
  const button = document.createElement('button')
  button.textContent = text
  bind(button, action)
  el(parent).append(button)
  return button
}
function options(name, list) {
  el(name).replaceChildren(...list.map(([id, title]) => new Option(title, id)))
}
async function openProject(owner, account) {
  const projectId = id('p')
  const path = { id: projectId }
  const list = await get('/projects', {}, { status: 'active' })
  options(
    'projects',
    list.items.map((item) => [item.id, item.title]),
  )
  show('createPanel', account.can_create_project)
  show('invitePanel', account.can_manage_workspace)
  bind('open', () => {
    if (el('projects').value) navigate({ p: el('projects').value })
  })
  bind('refresh', () => location.reload())
  bind('create', async () => {
    const title = el('title').value.trim()
    ensure(title, '项目名不能为空')
    const project = await send('POST', '/projects', {}, { title, visibility: 'private' })
    navigate({ p: project.id })
  })
  bind('invite', async () => {
    const data = await send('POST', '/invitations', {}, { role: 'member', expires_in_days: 1 })
    el('invitation').value = data.token
    show('invitation')
    show('hideInvite')
  })
  bind('hideInvite', () => {
    el('invitation').value = ''
    show('invitation', false)
    show('hideInvite', false)
  })
  show('shelf')
  if (!projectId) return
  let project = await get('/projects/{id}', path)
  const scope = await client.capabilities({ projectId })
  ensure(scope.project?.can_write === project.can_write, '权限快照已变化，请刷新')
  el('projects').value = project.id
  function describe() {
    write('heading', project.title)
    write(
      'rights',
      project.id +
        ' · v' +
        project.version +
        ' · ' +
        project.visibility +
        ' · ' +
        (project.can_write ? '可编辑' : '只读'),
    )
  }
  describe()
  el('draft').value = project.title
  show('project')
  show('editPanel', project.can_write)
  show('sharing', project.can_write && project.can_manage)
  bind('rename', async () => {
    try {
      project = await send('PATCH', '/projects/{id}', path, {
        title: el('draft').value,
        version: project.version,
      })
      write('conflict')
      describe()
    } catch (e) {
      if (e.status !== 409) throw e
      project = await get('/projects/{id}', path)
      describe()
      write(
        'conflict',
        '409 ' + e.code + '，现有标题为「' + project.title + '」。草稿已保留，合并后可再提交。',
      )
    }
  })
  async function members() {
    const data = await get('/members')
    options(
      'member',
      data.items.filter((u) => u.active && u.id !== owner.id).map((u) => [u.id, u.name]),
    )
    await showRole()
  }
  async function showRole() {
    const data = await get('/projects/{id}/members', path)
    write('role', data.items.map((u) => u.name + ' · ' + u.role).join('、') || '无显式成员')
  }
  bind('listMembers', members)
  for (const role of ['editor', 'viewer'])
    bind(role, async () => {
      await send('POST', '/projects/{id}/members', path, { user_id: el('member').value, role })
      await showRole()
    })
  bind('remove', async () => {
    await send('DELETE', '/projects/{id}/members/{userId}', { ...path, userId: el('member').value })
    await showRole()
  })
  const prefix = storagePrefix + [owner.workspace_id, owner.id, project.id].join('/')
  function remember(key, value) {
    if (value !== undefined) sessionStorage.setItem(prefix + '/' + key, value)
    return sessionStorage.getItem(prefix + '/' + key)
  }
  const ctx = {
    client,
    signal: life.signal,
    project,
    account,
    bind,
    link,
    fail,
    el,
    show,
    write,
    navigate,
    route: id,
    uuid,
    ensure,
    get,
    send,
    sha,
    save,
    remember,
  }
  show('space')
  const source = await mountReader(ctx)
  await mountResearch(ctx, source)
}
async function connect() {
  const health = await fetch(apiOrigin + '/health', { credentials: 'omit', redirect: 'error' })
  ensure(health.ok && (await health.json()).status === 'ok', '服务不可用')
  const setup = await get('/system/status')
  const info = await client.capabilities()
  ensure(info.product === 'Ferae' && info.api_versions.includes('v1'), '需要 Ferae v1')
  write(
    'service',
    [
      info.product,
      info.version,
      'API ' + info.api_versions.join('/'),
      '契约 ' + info.contract_version,
      info.scope,
    ].join(' · '),
  )
  el('service').dataset.chunk = info.uploads.chunk_bytes
  const { user } = await client.auth.me()
  if (!user) {
    show('login')
    write('registration', setup.registration)
    const credentials = async (method) => {
      const login = el('enter'), register = el('register')
      login.disabled = register.disabled = true
      try {
        await method()
        leave(true)
      } finally {
        login.disabled = register.disabled = false
      }
    }
    bind('register', () =>
      credentials(() => {
        const field = setup.registration === 'bootstrap' ? 'bootstrap_token' : 'invitation_token'
        const token = el('token').value
        el('token').value = ''
        return client.auth.register({ name: el('name').value, [field]: token })
      }),
    )
    bind('enter', () => credentials(() => client.auth.login()))
    return
  }
  write('identity', user.name + ' · ' + user.role)
  el('identity').dataset.id = user.id
  bind('exit', async () => {
    try {
      await client.auth.logout()
    } finally {
      leave(true)
    }
  })
  show('exit')
  const authenticated = await client.capabilities()
  ensure(authenticated.account, '缺少账号能力')
  bind('spec', async () => {
    const spec = await (await client.request('/api/v1/openapi.json')).json()
    ensure(spec.info.version === info.contract_version && spec.paths['/api/v1/conversations/stream']?.post, '部署契约与声明不符')
    write('spec', 'OpenAPI ' + spec.info.version + ' 已核对')
  })
  await openProject(user, authenticated.account)
}
connect().catch(fail)
