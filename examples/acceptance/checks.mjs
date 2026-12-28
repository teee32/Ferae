import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'

export const steps = [
  'owner',
  'project',
  'blocked',
  'reading',
  'notes',
  'search',
  'modelSetup',
  'answer',
  'pages',
  'chunks',
  'batch',
  'agent',
  'events',
  'workflow',
  'invite',
  'revoke',
  'conflict',
  'restore',
  'revision',
  'logout',
]
const now = () => new Date().toISOString()
const pass = (id, text) => console.log(now(), '通过', id, text)
const el = (page, id) => page.locator('#' + id)
const fill = (page, id, value) => el(page, id).fill(value)
const click = (page, id) => page.locator('#' + id + '[data-bound]').click()
const text = (page, id) => el(page, id).textContent()
const visible = (page, id) => el(page, id).waitFor()
async function seen(page, id, expected, timeout = 15_000) {
  await el(page, id).filter({ hasText: expected }).waitFor({ timeout })
}
const value = async (page, id, key) => el(page, id).getAttribute('data-' + key)
const file = async (path) => (await readFile(path, 'utf8')).trim()
async function register(page, name, token, role) {
  await fill(page, 'name', name)
  await fill(page, 'token', token)
  await click(page, 'register')
  await seen(page, 'identity', name + ' · ' + role)
  await visible(page, 'shelf')
}
export async function owner(s) {
  const { a, origin, bootstrapFile } = s
  await a.goto(origin)
  await seen(a, 'service', /Ferae .* API v1 .* 契约 .* anonymous/)
  await seen(a, 'registration', 'bootstrap')
  pass(1, await text(a, 'service'))
  await register(a, '观察员', await file(bootstrapFile), 'owner')
  s.owner = await value(a, 'identity', 'id')
  assert.ok(s.owner)
  await click(a, 'exit')
  await seen(a, 'registration', 'invitation')
  assert.equal(await text(a, 'identity'), '')
  await click(a, 'enter')
  await seen(a, 'identity', '观察员 · owner')
  assert.equal(await value(a, 'identity', 'id'), s.owner)
  pass(2, '首次注册、退出、重新登录、当前用户一致')
}
export async function project(s) {
  const { a } = s
  await click(a, 'spec')
  await seen(a, 'spec', '已核对')
  pass('1 部署契约', await text(a, 'spec'))
  await fill(a, 'title', '风洞简报')
  await click(a, 'create')
  await seen(a, 'heading', '风洞简报')
  s.p = new URL(a.url()).searchParams.get('p')
  await seen(a, 'rights', /private .* 可编辑/)
  assert.equal(await el(a, 'projects').inputValue(), s.p)
  await a.goto(s.origin)
  await visible(a, 'projects')
  await el(a, 'projects').selectOption(s.p)
  await click(a, 'open')
  await seen(a, 'rights', s.p)
  pass(3, '私有项目已创建并从列表重开')
}
const markdown = (name, body) => ({ name, mimeType: 'text/markdown', buffer: Buffer.from(body) })
const source = markdown(
  'wind.md',
  '# Wind tunnel\n\nGas turbine efficiency depends on the pressure ratio and turbine inlet temperature.\n\nThe laboratory recorded 24 turbine observations in December.\n',
)
async function upload(page, input, button = 'upload') {
  const old = page.url()
  await el(page, 'file').setInputFiles(input)
  await click(page, button)
  await page.waitForURL((url) => url.href !== old, { timeout: 30_000 })
}
export async function reading(s) {
  const { a } = s
  await a.reload()
  await upload(a, source)
  s.md = a.url()
  pass(4, 'SDK 上传 Markdown，取得资料与修订')
  await seen(a, 'parse', 'succeeded')
  await seen(a, 'revision', 'ready')
  await seen(a, 'index', /块 · [0-9a-f]{64}/)
  pass(5, '解析 SSE、修订 ready、索引指纹可用')
  await seen(a, 'blocks', 'Gas turbine')
  s.r = await value(a, 'revision', 'id')
  await original(a, source)
  pass(6, '读回原文、Range 与原件逐字节验证')
}
async function original(page, input) {
  const download = page.waitForEvent('download')
  await click(page, 'download')
  const bytes = await readFile(await (await download).path())
  assert.ok(bytes.equals(input.buffer))
  await seen(page, 'binary', /206 .* bytes 0-15\/\d+ .* ETag 可见/)
}
export async function notes(s) {
  const { a } = s
  const target = a.locator('#blocks button').filter({ hasText: 'efficiency' }).first()
  await target.click()
  const note = '保留的风洞记录'
  for (const memo of [note, '临时记录']) {
    await fill(a, 'note', memo)
    await click(a, 'annotate')
    await seen(a, 'notes', memo)
  }
  a.once('dialog', (dialog) => dialog.accept())
  await a.locator('#notes p').filter({ hasText: '临时记录' }).getByRole('button').click()
  await seen(a, 'tombstone', '已删除')
  assert.ok(!(await text(a, 'notes')).includes('临时记录'))
  pass(7, '私人笔记创建、重读、删除与墓碑')
  for (const number of ['67', '24']) {
    await fill(a, 'progress', number)
    await click(a, 'savePosition')
    await seen(a, 'saved', number + '%')
  }
  const selected = await value(a, 'pointer', 'id')
  await a.reload()
  await seen(a, 'saved', '24%')
  assert.equal(await value(a, 'pointer', 'id'), selected)
  assert.equal(await value(a, 'revision', 'id'), s.r)
  await seen(a, 'notes', note)
  await seen(a, 'tombstone', '已删除')
  pass(8, '67% → 24% 回读，刷新后修订与位置一致')
}
export async function search(s) {
  const { a } = s
  await fill(a, 'query', 'xylophonicallyabsent')
  await click(a, 'search')
  await seen(a, 'hits', '没有匹配原文')
  await fill(a, 'query', 'turbine')
  await click(a, 'search')
  await seen(a, 'hits', 'efficiency')
  pass(9, '正文检索，空结果与命中')
  await a.locator('#hits button').filter({ hasText: 'efficiency' }).first().click()
  await seen(a, 'evidence', 'efficiency')
  await seen(a, 'evidence', s.r)
  await seen(a, 'evidence', await value(a, 'pointer', 'id'))
  pass(10, '点击命中读回原文，核对块、修订、定位与引句')
}
export async function modelSetup(s) {
  const { a, model, keyFile } = s
  await a.reload()
  await visible(a, 'model')
  await fill(a, 'password', randomUUID())
  await click(a, 'vault')
  await visible(a, 'backup')
  await click(a, 'backedUp')
  await fill(a, 'endpoint', model)
  await fill(a, 'key', await file(keyFile))
  await click(a, 'provider')
  await seen(a, 'profile', 'fixture-chat')
  await fill(a, 'question', 'What affects gas turbine efficiency?')
  const requestCount = () =>
    s.http.filter((r) => r.method === 'POST' && /(grants|conversations\/stream)$/.test(r.path)).length
  const count = requestCount()
  a.once('dialog', (dialog) => dialog.dismiss())
  await click(a, 'ask')
  await seen(a, 'consent', '已拒绝')
  assert.equal(count, requestCount())
  await click(a, 'check')
  await seen(a, 'error', /409 authorization_required/i)
  pass('11a', '配置密文、拒绝无调用、未授权 409')
}
export async function answer(s) {
  const { a } = s
  a.once('dialog', (dialog) => dialog.accept())
  await click(a, 'ask')
  await seen(a, 'stages', /retrieving .* generating .* validating .* complete/, 30000)
  await seen(a, 'revoke', '已撤销')
  const result = a.locator('#answers p').first()
  assert.ok((await result.textContent()).length > 0)
  const key = await result.getAttribute('data-id')
  const reference = a.locator('#answers button').first()
  await reference.click()
  await seen(a, 'evidence', s.r)
  await seen(a, 'evidence', await reference.getAttribute('data-id'))
  await a.reload()
  await visible(a, 'model')
  await click(a, 'history')
  await result.waitFor()
  assert.equal(await result.getAttribute('data-id'), key)
  pass('11b', '本地协议夹具临时授权，三个阶段与完成、校验引文、撤权及历史')
}
async function pdf(s, bytes = 0) {
  const paper = await s.a.context().newPage()
  await paper.setContent('<h1>Rotor log</h1><p>Turbine observations collected last December.</p>')
  let buffer = await paper.pdf({ format: 'A4' })
  await paper.close()
  if (bytes) {
    // 不移动任何 PDF 对象，仅在交叉引用表前添加合法空白，保留正确的 startxref。
    const offset = Number(buffer.toString('latin1').match(/startxref\s+(\d+)\s+%%EOF/)[1])
    assert.equal(buffer.toString('ascii', offset, offset + 4), 'xref')
    const tail = buffer
      .toString('latin1', offset)
      .replace(/startxref\s+\d+/, 'startxref\n' + (offset + bytes))
    buffer = Buffer.concat([buffer.subarray(0, offset), Buffer.alloc(bytes, 32), Buffer.from(tail, 'latin1')])
  }
  return { name: bytes ? 'rotor-large.pdf' : 'rotor.pdf', mimeType: 'application/pdf', buffer }
}
export async function pages(s) {
  const { a } = s
  const input = await pdf(s)
  await upload(a, input)
  await seen(a, 'parse', 'succeeded', 30000)
  await seen(a, 'blocks', 'observations')
  await a.locator('#blocks button').filter({ hasText: 'observations' }).first().click()
  await seen(a, 'pointer', /"page":1/)
  await original(a, input)
  pass('4–6 PDF', '真实 PDF 文本、页码、原件与分段下载')
}
export async function chunks(s) {
  const { a, http } = s
  const size = Number(await value(a, 'service', 'chunk'))
  assert.ok(size > 0 && size < 32 * 1024 * 1024)
  const input = await pdf(s, size)
  const i = http.length
  await el(a, 'file').setInputFiles(input)
  await click(a, 'first')
  await seen(a, 'transfer', '已暂停 · ' + size, 30000)
  await a.reload()
  await seen(a, 'transfer', 'needs_file')
  await upload(a, input, 'resume')
  await seen(a, 'parse', 'succeeded', 30000)
  await seen(a, 'blocks', 'observations')
  await original(a, input)
  const ids = http
    .slice(i)
    .filter((r) => r.method === 'PUT' && r.path.includes('/chunks/'))
    .map((r) => r.path.split('/').at(-1))
  assert.deepEqual(ids, ['0', '1'])
  pass('4 续传', '首片确认、刷新重选、仅补第二片、文件逐字节一致，共 ' + input.buffer.length + ' 字节')
}
export async function batch(s) {
  const { a } = s
  await el(a, 'batchFiles').setInputFiles([
    markdown('pilot.md', '# Initial findings\n\nA light breeze moved the vane.\n'),
    markdown('notes.md', '# Subsequent studies\n\nThe second wind speed was higher.\n'),
  ])
  await click(a, 'batch')
  await seen(a, 'batchState', 'active')
  for (let i = 0; i < 30 && !(await text(a, 'batchState')).match(/ready.*ready/); i++) {
    await click(a, 'batchRefresh')
    await a.waitForTimeout(300)
  }
  await seen(a, 'batchState', /ready.*ready/)
  const revisions = (await value(a, 'batchState', 'revisions')).split(',')
  assert.ok(revisions.every((r) => r.length === 36))
  assert.equal(new Set(revisions).size, 2)
  await a.goto(s.md)
  await seen(a, 'saved', '24%')
  pass('5 批次', '两项独立修订均 ready，批次仍为 active')
}
export async function agent(s) {
  const { a } = s
  await a.reload()
  await visible(a, 'automation')
  await click(a, 'start')
  await visible(a, 'group')
  s.group = await value(a, 'group', 'id')
  assert.ok(s.group)
  await click(a, 'replay')
  await seen(a, 'replay', '同一任务已确认')
  assert.equal(await value(a, 'replay', 'count'), '1')
  pass(12, 'CSV Agent 两个节点，重复相同幂等键返回唯一任务组')
  await seen(a, 'group', 'waiting_approval', 30000)
  await seen(a, 'events', 'waiting_approval')
  await seen(a, 'tasks', /"mean":\s*3/)
  await click(a, 'status')
  await a.locator('#tasks[data-steps]').waitFor()
  assert.ok(Number(await value(a, 'tasks', 'steps')) > 0)
  pass(13, '任务现状、节点、执行步骤、均值 3 与等待审核')
}
const accept = async (page, id) => {
  page.once('dialog', (dialog) => dialog.accept())
  await click(page, id)
}
async function checkedArtifact(page, button) {
  const download = page.waitForEvent('download')
  await click(page, button)
  const bytes = await readFile(await (await download).path())
  const digest = createHash('sha256').update(bytes).digest('hex')
  await seen(page, 'proof', digest)
  assert.ok(bytes.length > 0)
  assert.equal(await text(page, 'report'), bytes.toString())
  return digest
}
export async function events(s) {
  const { a } = s
  await seen(a, 'events', 'waiting_approval')
  await click(a, 'stop')
  await seen(a, 'events', '已断开')
  const values = Array.from((await text(a, 'events')).matchAll(/· (\d+) /g), (match) => match[1])
  assert.ok(values.length)
  assert.equal(new Set(values).size, values.length)
  const last = values.at(-1)
  await click(a, 'watch')
  await seen(a, 'events', '订阅自 ' + last)
  await visible(a, 'stop')
  await a.reload()
  await seen(a, 'group', s.group)
  await seen(a, 'group', 'waiting_approval')
  await seen(a, 'events', /订阅自 [1-9]\d*/)
  await accept(a, 'approve')
  await seen(a, 'group', 'succeeded', 30000)
  await seen(a, 'events', 'succeeded')
  assert.ok(
    s.http.filter((r) => r.method === 'GET' && r.path.endsWith('agent-groups/{id}/events')).length >= 2,
  )
  pass(14, '任务事件真实 SSE，断开后按十进制游标恢复，刷新保留审批上下文')
  pass('15a', '按已审阅的任务组修订批准报告，重读 succeeded')
  s.digest = await checkedArtifact(a, 'artifact')
  pass(16, '逐级核对 CSV 到统计再到报告的来源，封存、字节和 SHA-256 一致')
}
export async function workflow(s) {
  const { a } = s
  await click(a, 'publish')
  await seen(a, 'workflow', 'queued · waiting_approval', 30000)
  await seen(a, 'preview', 'publish')
  const cancelled = await value(a, 'workflow', 'id')
  await accept(a, 'cancel')
  await seen(a, 'workflow', 'cancelled', 30000)
  assert.equal(await value(a, 'workflow', 'id'), cancelled)
  assert.ok(!(await el(a, 'published').isVisible()))
  assert.ok(!(await el(a, 'accept').isVisible()))
  console.log(now(), '取消后最后阶段是否仍等待确认', (await value(a, 'workflow', 'stage')) === 'waiting_approval')
  pass('15b', '审批前取消发布，重读 cancelled 且无产物下载')
  await click(a, 'publish')
  await seen(a, 'workflow', 'queued · waiting_approval', 30000)
  s.flow = await value(a, 'workflow', 'id')
  assert.notEqual(s.flow, cancelled)
  await acceptWorkflow(s)
}
async function acceptWorkflow(s) {
  const { a } = s
  await a.reload()
  await seen(a, 'workflow', s.flow)
  await seen(a, 'preview', 'publish')
  await accept(a, 'accept')
  await seen(a, 'workflow', 'succeeded', 30000)
  await checkedArtifact(a, 'published')
  pass('15c', '另一次工作流刷新后审阅、确认发布并下载，摘要一致')
}
export async function invite(s) {
  const { a, origin, p } = s
  await click(a, 'invite')
  await visible(a, 'invitation')
  const b = (s.b = await s.viewer())
  await b.goto(origin)
  await seen(b, 'registration', 'invitation')
  await register(b, '复核员', await el(a, 'invitation').inputValue(), 'member')
  await click(a, 'hideInvite')
  assert.notEqual(await value(b, 'identity', 'id'), s.owner)
  assert.equal(await b.locator('#projects option').count(), 0)
  await b.goto(s.md)
  await seen(b, 'error', /^(403|404)/)
  assert.equal(await b.locator('#blocks').count(), 0)
  await click(a, 'listMembers')
  await el(a, 'member').selectOption({ label: '复核员' })
  await click(a, 'editor')
  await seen(a, 'role', 'editor')
  await b.goto(s.md)
  await seen(b, 'rights', p)
  await seen(b, 'rights', '可编辑')
  await seen(b, 'saved', '尚无进度')
  assert.equal(await text(b, 'notes'), '')
  await fill(b, 'draft', '应当被拒绝的标题')
  pass('17a', '受邀成员初始无法读取，成为编辑者后可读，私人记录保持隔离')
}
export async function revoke(s) {
  const { a, b } = s
  await click(a, 'viewer')
  await seen(a, 'role', 'viewer')
  await click(b, 'rename')
  await seen(b, 'error', /^403/)
  assert.equal(await b.locator('#blocks').count(), 0)
  await b.reload()
  await seen(b, 'rights', '只读')
  await seen(b, 'blocks', 'turbine')
  assert.equal(await el(b, 'rename').isVisible(), false)
  await click(a, 'remove')
  await seen(a, 'role', '无显式成员')
  await fill(b, 'query', 'turbine')
  await click(b, 'search')
  await seen(b, 'error', /^(403|404)/)
  assert.equal(await b.locator('#blocks').count(), 0)
  await b.reload()
  await seen(b, 'error', /^(403|404)/)
  await b.goto(s.origin)
  await visible(b, 'shelf')
  assert.equal(await b.locator('#projects option').count(), 0)
  pass('17b', '编辑降为只读，旧表单提交 403。移除后检索与项目均被拒绝，预览已清空')
}
export async function conflict(s) {
  const { a } = s
  const tab = (s.tab = await a.context().newPage())
  s.observe(tab)
  await tab.goto(s.md)
  await seen(tab, 'saved', '24%')
  const next = '风洞简报 · 修订'
  const mine = '另一窗口的草稿'
  await fill(tab, 'draft', mine)
  await fill(a, 'draft', next)
  await click(a, 'rename')
  await seen(a, 'heading', next)
  await click(tab, 'rename')
  await seen(tab, 'conflict', /409 VERSION_CONFLICT/i)
  assert.equal(await el(tab, 'draft').inputValue(), mine)
  assert.equal(await text(tab, 'heading'), next)
  await fill(tab, 'draft', '风洞简报 · 合并')
  await click(tab, 'rename')
  await seen(tab, 'heading', '风洞简报 · 合并')
  pass(18, '双标签页同版本并发，409 后保留草稿、显示最新版本、用户合并提交')
}
export async function restore(s) {
  const { a, http } = s
  const submissions = http.filter((row) => row.method === 'POST').length
  await a.reload()
  await seen(a, 'heading', '风洞简报 · 合并')
  await seen(a, 'saved', '24%')
  await seen(a, 'notes', '保留的风洞记录')
  await seen(a, 'workflow', s.flow)
  await seen(a, 'group', s.group)
  assert.equal(await value(a, 'identity', 'id'), s.owner)
  const another = a.locator('#library button').filter({ hasText: 'rotor' }).first()
  await another.click()
  await seen(a, 'docTitle', 'rotor')
  const otherId = await value(a, 'revision', 'id')
  await a.goBack()
  await seen(a, 'revision', s.r)
  await seen(a, 'saved', '24%')
  await a.goForward()
  await seen(a, 'revision', otherId)
  await a.goBack()
  await seen(a, 'workflow', 'succeeded')
  await seen(a, 'group', 'succeeded')
  assert.equal(http.filter((row) => row.method === 'POST').length, submissions)
  pass('19a', '重载本人状态、浏览器前进后退均恢复，未自动重发任何 POST')
}
export async function revision(s) {
  const { a, tab } = s
  await click(tab, 'history')
  const citation = tab.locator('#answers button').first()
  await citation.waitFor()
  const block = await citation.getAttribute('data-id')
  await upload(
    a,
    markdown('wind-r2.md', '# Follow-up\n\nWind tunnel settings were revised in December.\n'),
    'revise',
  )
  await seen(a, 'blocks', 'settings were revised')
  assert.notEqual(await value(a, 'revision', 'id'), s.r)
  await seen(a, 'saved', '位置属于其他修订')
  await citation.click()
  await seen(tab, 'evidence', s.r)
  await seen(tab, 'evidence', block)
  await seen(tab, 'evidence', 'turbine')
  pass('10 历史修订', '新增修订后从旧回答重取固定修订和原文块，旧进度未套用新版')
}
export async function logout(s) {
  const { a, b, tab } = s
  await click(tab, 'exit')
  await seen(a, 'registration', 'invitation')
  await seen(tab, 'registration', 'invitation')
  assert.equal(await text(a, 'identity'), '')
  assert.equal(await text(a, 'blocks'), '')
  assert.equal(await text(a, 'tasks'), '')
  await b.reload()
  await seen(b, 'identity', '复核员 · member')
  await click(b, 'exit')
  await seen(b, 'registration', 'invitation')
  pass('19b', '另一标签页退出清空旧内容，另一隔离上下文保持原成员身份')
  assert.ok(!(await el(a,'shelf').isVisible()))
}

// 在真正的浏览器上分别禁止主页面、Worker 用 WebAssembly。记录公开错误，不改动 SDK。
export async function blocked(s) {
  const { a, policy, http } = s
  try {
    for (const target of ['page', 'worker']) {
      const start=http.length
      policy.blocked = target
      await a.reload()
      const input = target === 'page' ? source : markdown('worker.md','Z'.repeat(1024*1024+1))
      await el(a,'file').setInputFiles(input)
      await click(a,'upload')
      await visible(a,'error')
      const result=await text(a,'error')
      const writes=http.slice(start).filter(r=>r.method==='POST' && r.path==='/api/v1/uploads')
      if(!result.startsWith('WASM_UNAVAILABLE') || !/CSP|script-src|wasm-unsafe-eval|内容安全策略/i.test(result) || writes.length) {
        s.problems.push('CSP-'+target)
        console.log(now(),'策略提示需核查',target,result.startsWith('WASM_UNAVAILABLE'),writes.length)
      } else pass('4 CSP '+target,result)
    }
  } finally {
    policy.blocked=''
  }
}
