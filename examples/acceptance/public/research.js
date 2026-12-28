export async function mountResearch(ctx, source) {
  if (source) connectChat(ctx, source)
  ctx.show('automation', ctx.project.can_write)
  if (ctx.project.can_write) await connectAgents(ctx)
}

function connectChat(ctx, source) {
  const { client, project, el, write, show, ensure, link, bind, get, send } = ctx
  const { credentials } = client
  const projectId = project.id
  let vaultId, profile
  show('model')
  function take(name) {
    const input = el(name),
      value = input.value
    input.value = ''
    return value
  }
  bind('vault', async () => {
    const { vault, recovery } = await credentials.createVault({
      name: '观测簿',
      scope: 'personal',
      primary: { kind: 'password', password: take('password') },
    })
    vaultId = vault.id
    el('recovery').value = recovery
    show('backup')
  })
  bind('backedUp', () => {
    el('recovery').value = ''
    show('backup', false)
    el('provider').disabled = false
  })
  bind('provider', async () => {
    const base_url = el('endpoint').value
    const model = el('modelId').value
    const url = new URL(base_url)
    ensure(
      url.hostname === '127.0.0.1' && !url.username && !url.password && !url.search && !url.hash,
      '本示例只接受回环测试夹具地址',
    )
    const saved = await credentials.createProvider(
      {
        vault_id: vaultId,
        name: '观测簿 ' + model,
        scope: 'personal',
        base_url,
        model,
        protocol: 'openai',
        purpose: 'chat',
      },
      take('key'),
    )
    profile = {
      id: saved.id,
      revision_id: saved.revision_id,
      vault_id: saved.vault_id,
      model: saved.model,
      base_url: saved.base_url,
    }
    write('profile', [profile.model, profile.base_url, 'chat', profile.revision_id].join(' · '))
    el('check').disabled = false
    el('ask').disabled = !source.latest
  })
  function render(answer) {
    const result = document.createElement('p')
    result.textContent = answer.answer
    result.dataset.id = answer.id
    el('answers').append(result)
    for (const reference of answer.citations.filter((c) => c.document_id === source.id)) {
      const item = link('answers', reference.quote || reference.text || '原文证据', () =>
        source.follow(reference),
      )
      item.dataset.id = reference.source_block_id
    }
  }
  async function stream(selected, question) {
    const { account } = await client.capabilities({ projectId })
    const allowed = account?.providers.find(
      (p) =>
        p.id === selected.id &&
        p.revision_id === selected.revision_id &&
        p.purpose === 'chat' &&
        p.execution === 'authorized',
    )
    ensure(allowed, '聊天版本或执行权限已变化')
    const document = await get('/documents/{id}', { id: source.id })
    ensure(document.current_revision_id === source.revision_id, '资料修订已变化')
    const input = {
      project_id: projectId,
      document_ids: [source.id],
      provider_id: selected.id,
      question,
      retrieval_mode: 'fulltext',
    }
    write('stages')
    write('answers')
    for await (const event of client.conversation(input, { signal: AbortSignal.timeout(60000) })) {
      if (event.type === 'progress') el('stages').append(event.data.stage + ' → ')
      if (event.type === 'complete') {
        el('stages').append('complete')
        render(event.data)
        return
      }
    }
    ensure(false, '流已中断，请先查看历史')
  }
  bind('check', async () => {
    await send('POST', '/providers/{id}/test', { id: profile.id }, {})
    write('consent', '现有模型连接测试完成')
  })
  bind('ask', async () => {
    const selected = profile
    const question = el('question').value.trim()
    ensure(question && question.length <= 1000, '请输入问题')
    const { signal } = client.bindSession()
    const expires_at = new Date(Date.now() + 180000).toISOString()
    const description = [
      '将测试密钥交给 Ferae 临时执行，许可适用于此个人配置的其他请求。三分钟内有效，问答后撤销。',
      selected.base_url,
      selected.model + ' · chat · ' + selected.revision_id,
      source.title + ' · ' + source.revision_id,
      '本次仅检索此资料。',
      question,
      expires_at,
    ].join('\n')
    if (!confirm(description)) return write('consent', '已拒绝，未提交授权')
    write('consent', '已同意临时授权 · ' + expires_at)
    const grant = await credentials.grant(selected, { mode: 'temporary', expires_at }, signal)
    try {
      await stream(selected, question)
    } finally {
      write('revoke', '正在撤销')
      await credentials.revoke(grant.id, signal)
      const grants = await get('/grants')
      ensure(!grants.items.some((g) => g.id === grant.id && g.active), '请核查授权状态')
      write('revoke', '已撤销，列表中无此有效许可')
    }
  })
  bind('history', async () => {
    const data = await get('/conversations', {}, { project_id: projectId })
    write('answers')
    for (const answer of data.items.filter((a) => a.citations.some((c) => c.document_id === source.id)))
      render(answer)
  })
}

async function connectAgents(ctx) {
  const { client, project, bind, write, show, el, ensure, uuid, remember, fail, save, sha } = ctx
  const workspace = client.project(project.id)
  const { agents, workflows } = workspace
  let subscription, submission, group, flowWatch
  const terminal = ['succeeded', 'partial', 'cancelled', 'failed']
  const report = (g) => g.tasks.find((t) => t.key === 'report')
  const stats = (g) => g.tasks.find((t) => t.key === 'summary')
  async function material(versionId, label, expected) {
    const version = await workspace.version(versionId)
    ensure(version.sealed_at && version.id === versionId && version.project_id === project.id, '版本未封存')
    if (expected) ensure(version.input_version_ids.includes(expected), '缺少直接来源')
    const bytes = await workspace.download(version.id)
    const digest = await sha(bytes)
    ensure(bytes.byteLength === version.byte_size && version.sha256 === digest, '产物摘要不一致')
    write(
      'proof',
      '已封存 · ' + version.id + ' · 输入 ' + version.input_version_ids.join('、') + ' · SHA-256 ' + digest,
    )
    write('report', new TextDecoder().decode(bytes))
    save(bytes, label + '.md')
  }
  function draw(snapshot) {
    if (group?.id === snapshot.id && group.revision > snapshot.revision) return
    group = snapshot
    write('group', group.id + ' · ' + group.status + ' · 修订 ' + group.revision)
    el('group').dataset.id = group.id
    const payload = group.tasks.map((task) => ({
      key: task.key,
      status: task.status,
      goal: task.goal,
      tool: task.tool,
      environment: task.environment,
      share_from: task.share_from,
      input: task.input_version_ids,
      version: task.result?.version_id,
      statistics: task.key === 'summary' && task.result?.text ? JSON.parse(task.result.text) : undefined,
    }))
    write('tasks', JSON.stringify(payload, null, 2))
    const node = report(snapshot)
    const approved = node?.status === 'succeeded' && !!node.result?.version_id
    show('status')
    show('approve', node?.status === 'waiting_approval')
    show('artifact', approved)
    show('publish', approved)
    bind('approve', async () => {
      if (!confirm('允许报告工具读取显示的统计数据并生成报告？')) return
      try {
        await agents.act(snapshot.id, { action: 'approve', task_key: node.key, revision: snapshot.revision })
      } finally {
        await refresh(snapshot.id)
      }
    })
    bind('artifact', async () => {
      const version = stats(snapshot).result.version_id
      const original = stats(snapshot).input_version_ids[0]
      ensure((await workspace.version(version)).input_version_ids.includes(original), '统计来源不一致')
      await material(node.result.version_id, 'observation', version)
    })
    bind('publish', () => launch(node.result.version_id))
  }
  async function refresh(id) {
    const snapshot = await agents.show(id)
    if (remember('group') === id) draw(snapshot)
    return snapshot
  }
  async function watch(id) {
    subscription?.abort()
    const controller = (subscription = new AbortController())
    const signal = controller.signal
    const channel = 'cursor/' + id
    let cursor = remember(channel) || '0'
    write('events', '订阅自 ' + cursor)
    show('watch', false)
    show('stop')
    try {
      let latest
      for await (const event of agents.watch(id, cursor, signal)) {
        if (signal.aborted || id !== remember('group')) return
        if (BigInt(event.cursor) <= BigInt(cursor)) continue
        // A single fresh snapshot can already include many replayed events.
        if (!latest || BigInt(latest.event_cursor) < BigInt(event.cursor)) latest = await refresh(id)
        if (signal.aborted || id !== remember('group')) return
        el('events').append(' · ' + event.cursor + ' ' + event.kind)
        remember(channel, event.cursor)
        cursor = event.cursor
        if (terminal.includes(latest.status) && cursor === latest.event_cursor) break
      }
      if (!signal.aborted) await refresh(id)
    } catch (e) {
      if (!signal.aborted) fail(e)
    } finally {
      if (subscription === controller) {
        show('stop', false)
        show('watch')
        el('events')?.append(signal.aborted ? ' · 已断开' : ' · 已结束')
      }
    }
  }
  bind('stop', () => subscription?.abort())
  bind('watch', async () => {
    const id = remember('group')
    await refresh(id)
    void watch(id)
  })
  bind('status', async () => {
    const latest = await refresh(group.id)
    const task = stats(latest)
    if (task?.status === 'succeeded') {
      const history = await agents.steps(latest.id, task.run_id)
      el('tasks').dataset.steps = String(history.items.length)
    }
  })
  bind('start', async () => {
    const { tools } = await agents.options()
    for (const tool of ['csv.stats', 'research.report']) {
      ensure(
        tools.some((t) => t.tool === tool && !t.installation_id),
        '此项目未启用报告工具',
      )
    }
    const csv = await workspace.save({ kind: 'csv' }, el('csv').value + '\n', uuid())
    ensure(csv.sealed_at, '输入未封存')
    const input = {
      goal: '生成观测报告',
      tasks: [
        { key: 'summary', kind: 'tool', goal: '按列汇总', tool: 'csv.stats', input_version_ids: [csv.id] },
        {
          key: 'report',
          kind: 'tool',
          goal: '用统计结果撰写观测报告',
          tool: 'research.report',
          depends_on: ['summary'],
          share_from: ['summary'],
          approval: true,
        },
      ],
    }
    submission = { input, key: uuid() }
    const opened = await agents.start(submission.input, submission.key)
    remember('group', opened.id)
    remember('workflow', '')
    show('replay')
    write('proof')
    write('report')
    write('workflow')
    draw(opened)
    void watch(opened.id)
  })
  bind('replay', async () => {
    const replayed = await agents.start(submission.input, submission.key)
    ensure(replayed.id === group.id, '相同提交返回了其他任务')
    const all = await agents.list()
    el('replay').dataset.count = String(all.items.length)
    write('replay', '同一任务已确认')
  })
  async function launch(version_id) {
    const nodes = [
      { id: 'n1', x: 0, y: 0, op: { kind: 'handoff', source: 'group' } },
      { id: 'n2', x: 250, y: 0, op: { kind: 'report' } },
      { id: 'n3', x: 500, y: 0, op: { kind: 'publish' } },
    ]
    const template = await workflows.create({
      name: '发布观测报告',
      visual: {
        nodes,
        concurrency: 1,
        edges: [
          { source: 'n1', target: 'n2' },
          { source: 'n2', target: 'n3' },
        ],
      },
    })
    const job = await workflows.start(
      {
        template_id: template.id,
        version: template.version,
        bindings: [{ node: 'n1', kind: 'handoff', version_id }],
      },
      uuid(),
    )
    remember('workflow', job.id)
    await follow(job.id)
  }
  async function follow(id) {
    flowWatch?.abort()
    const controller = (flowWatch = new AbortController())
    const { signal } = controller
    function inspect(job) {
      if (signal.aborted || job.id !== remember('workflow')) return true
      const review = job.status === 'queued' && job.progress?.stage === 'waiting_approval' ? workflows.pendingApproval(job) : undefined
      const active = ['queued', 'running'].includes(job.status)
      write(
        'workflow',
        job.id +
          ' · ' +
          job.status +
          ' · ' +
          (active ? job.progress?.stage || '' : '') +
          ' · ' +
          job.event_cursor,
      )
      el('workflow').dataset.id = job.id
      el('workflow').dataset.stage = job.progress?.stage || ''
      show('accept', !!review && review.preview.op.kind === 'publish')
      show('cancel', active)
      show('published', job.status === 'succeeded' && !!job.result?.published?.version_id)
      write('preview', review ? JSON.stringify(review.preview, null, 2) : '')
      bind('cancel', async () => {
        if (!confirm('取消这次发布工作流？')) return
        await workflows.cancel(job.id)
        await follow(job.id)
      })
      if (review)
        bind('accept', async () => {
          if (!confirm('发布以上报告到项目，让项目成员读到此版本？')) return
          try {
            await workflows.approve(review)
          } finally {
            await follow(job.id)
          }
        })
      if (job.result?.published)
        bind('published', () => material(job.result.published.version_id, 'published'))
      return !!review || !active
    }
    const { job } = await workflows.status(id)
    if (inspect(job)) return
    let cursor = job.event_cursor
    for await (const update of workflows.subscribe(id, cursor, signal)) {
      if (signal.aborted) return
      if (BigInt(update.event_cursor) <= BigInt(cursor)) continue
      cursor = update.event_cursor
      if (inspect(update)) break
    }
    if (!signal.aborted) inspect((await workflows.status(id)).job)
  }
  const prior = remember('group')
  if (prior) {
    const latest = await refresh(prior)
    if (!terminal.includes(latest.status)) void watch(prior)
    if (remember('workflow')) await follow(remember('workflow'))
  }
}
