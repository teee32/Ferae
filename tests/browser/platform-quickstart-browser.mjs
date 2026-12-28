// Standalone browser consumer of Ferae HTTP, EventSource and the public SDK.
import { createFeraeClient } from '@ferae/client'

export async function firstRun({ project, documentId, csv }) {
  const base = '/projects/' + project + '/agent-groups'
  const origin = window.ferae.baseUrl
  const me = await fetch(origin + '/api/v1/auth/me', { cache: 'no-store', credentials: 'include', redirect: 'error' })
  const { csrf_token } = await me.json()
  if (!me.ok || !csrf_token) throw Error('请先登录到要使用的账号')
  async function call(path, body, key) {
    const response = await fetch(origin + '/api/v1' + path, {
      method: body ? 'POST' : 'GET', cache: 'no-store', credentials: 'include', redirect: 'error',
      headers: { 'x-csrf-token': csrf_token, ...(body && { 'Content-Type': 'application/json' }),
        ...(key && { 'Idempotency-Key': key }) },
      body: body && JSON.stringify(body)
    })
    const data = await response.json()
    if (!response.ok) throw Error(data.error.code + ' ' + data.error.message)
    return data
  }
  const tool = (key, name, goal, settings = {}) => ({
    key, kind: 'tool', tool: name, version: '1', environment: 'local', goal, ...settings
  })
  const requestKey = crypto.randomUUID()
  const spec = {
    goal: '核对样本、绘图并汇编研究记录',
    mode: 'graph', max_concurrency: 2,
    tasks: [
      tool('sources', 'library.search', '实验方法', { document_ids: [documentId] }),
      tool('statistics', 'csv.stats', '计算数据摘要', { input_version_ids: [csv] }),
      tool('figure', 'plot_csv', '绘制样本图', { input_version_ids: [csv], depends_on: ['statistics'] }),
      tool('report', 'research.report', '编写报告', {
        approval: true, depends_on: ['sources', 'statistics', 'figure'],
        share_from: ['sources', 'statistics', 'figure']
      }),
      { key: 'check', kind: 'summary', goal: '汇总报告', depends_on: ['report'], share_from: ['report'] }
    ]
  }
  const group = await call(base, spec, requestKey)
  const path = '/agent-groups/' + group.id
  const events = new EventSource(origin + '/api/v1' + path + '/events?cursor=' + group.event_cursor, { withCredentials: true })
  events.addEventListener('complete', () => events.close())
  events.addEventListener('error', () => events.close())
  const inspect = () => call(path)
  const act = (snapshot, action, options = {}) =>
    call(path + '/actions', { revision: snapshot.revision, action, ...options })

  const received = []
  events.addEventListener('agent', e => received.push(JSON.parse(e.data)))
  const closed = new Promise(resolve => {
    events.addEventListener('complete', e => resolve({ ...JSON.parse(e.data), received, state: events.readyState }))
    events.addEventListener('error', () => resolve({ status: 'error' }))
  })
  return {
    group, inspect, closed,
    replay: () => call(base, spec, requestKey),
    approve: async reviewed => await act(reviewed, 'approve', {task_key: 'report'}),
  }
}

export async function reading({ activeUserId, project_id, csv_version_id, requestKey }) {
  const lifetime = new AbortController()
  const client = createFeraeClient({ baseUrl: window.ferae.baseUrl, credentials: 'include', signal: lifetime.signal })
  const { user } = await client.auth.me()
  if (user?.id !== activeUserId) throw new Error('请核对当前账号')
  const { agents } = client.project(project_id)
  const { tools } = await agents.options()
  const plot = tools.find(t => t.tool === 'plot_csv' && t.environment === 'local' && !t.installation_id)
  if (!plot) throw new Error('此项目未提供绘图工具')
  const group = await agents.start({
    goal: '绘制实验数据',
    tasks: [{ key: 'plot', kind: 'tool', goal: '绘图', tool: plot.tool,
      version: plot.version, environment: plot.environment, input_version_ids: [csv_version_id] }],
  }, requestKey)
  const events = []
  for await (const event of agents.watch(group.id)) events.push(event)
  const result = await agents.show(group.id)
  return { result, agents, events, lifetime }
}

export async function marketplace(activeUserId) {
  const lifetime = new AbortController();
  const client = createFeraeClient({ baseUrl: window.ferae.baseUrl, credentials: 'include', signal: lifetime.signal });
  const { user } = await client.auth.me();
  if (user?.id !== activeUserId) throw new Error('请核对当前账号');
  const admin = client.pluginAdmin();
  const { items } = await admin.catalog({ q: 'brand', ecosystem: 'agent-skill' });
  // 保留实际展示给管理员的那一行，在用户明确选定后再调用。
  const selected = items.find(item => item.id === 'brand');
  if (selected) {
    const preview = await admin.preview(selected);
    const review = await admin.review(preview.id);
    return { selected, review, admin, lifetime };
  }
  return { selected, admin, lifetime };
}
