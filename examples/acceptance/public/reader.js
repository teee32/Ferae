import { protocol, digestFile } from './browser.js'

export async function mountReader(ctx) {
  const {
    client,
    signal,
    project,
    account,
    el,
    show,
    write,
    bind,
    link,
    route,
    navigate,
    ensure,
    uuid,
    get,
    send,
    save,
    sha,
    remember,
  } = ctx
  const project_id = project.id
  const id = route('d')
  const list = await get('/documents', {}, { project_id, limit: 200 })
  for (const doc of list.items) {
    const open = link('library', doc.title + ' · ' + doc.parse_status, () =>
      navigate({ p: project_id, d: doc.id }),
    )
    open.dataset.id = doc.id
  }
  if (!list.items.length) write('library', '还没有资料')
  const enabled = project.can_write && account.can_upload
  show('uploader', enabled)
  if (enabled) {
    const transfers = client.uploads
    const file = () => {
      const value = el('file').files[0]
      ensure(value, '先选择资料')
      return value
    }
    const complete = (saved) => {
      if (saved.job_id) remember('job/' + saved.revision_id, saved.job_id)
      remember('upload', '')
      navigate({ p: project_id, d: saved.id, r: saved.revision_id })
    }
    bind('upload', async () => complete(await client.upload(file(), { project_id }, { signal })))
    bind('revise', async () => {
      const current = await get('/documents/{id}', { id })
      ensure(current.current_revision_id === route('r') || !route('r'), '资料已有更新')
      complete(await client.upload(file(), { document_id: id }, { signal }))
    })
    // 仅先发一片以便验证重选文件后的跨刷新续传。余下工作交给 SDK 队列。
    bind('first', async () => {
      const original = file()
      const limits = await get('/uploads/capabilities')
      ensure(original.size > limits.chunk_bytes, '请选择大于一片的文件')
      const digest = await digestFile(
        original,
        limits.chunk_bytes,
        (n) => write('transfer', '校验 ' + n),
        signal,
      )
      const upload = await send(
        'POST',
        '/uploads',
        {},
        {
          project_id,
          filename: original.name,
          byte_size: original.size,
          sha256: digest.sha256,
        },
        { 'Idempotency-Key': uuid() },
      )
      remember('upload', upload.id)
      const response = await client.request('/api/v1/uploads/' + upload.id + '/chunks/0', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-SHA256': digest.chunks[0] },
        body: original.slice(0, upload.chunk_bytes),
      })
      const received = await response.json()
      ensure(received.received_chunks.includes(0), '未收到首片确认')
      write('transfer', '已暂停 · ' + received.received_bytes + ' 字节')
      show('resume')
    })
    let pending
    async function restore() {
      await transfers.initialize(true)
      pending = transfers.snapshot().entries.find((row) => row.session?.id === remember('upload'))
      if (pending) {
        show('resume')
        write('transfer', pending.filename + ' · ' + pending.stage + ' · ' + pending.receivedBytes + ' 字节')
      }
    }
    if (remember('upload')) await restore()
    bind('resume', async () => {
      await restore()
      ensure(pending?.session?.project_id === project_id, '等待中的文件不属于此项目')
      const { key } = pending
      await transfers.resume(key, file())
      complete(await transfers.waitForResult(key, signal))
    })
    const batches = client.imports
    async function batchStatus() {
      const id = remember('batch')
      if (!id) return
      await batches.refresh()
      const match = batches.snapshot().batches.find((item) => item.id === id)
      ensure(match, '未找到批次')
      write(
        'batchState',
        match.status + ' · ' + match.items.map((row) => row.filename + ' ' + row.stage).join(' · '),
      )
      el('batchState').dataset.revisions = match.items.map((item) => item.revision_id).join(',')
    }
    bind('batch', async () => {
      await batches.initialize()
      const files = Array.from(el('batchFiles').files)
      remember('batch', await batches.start(files, project_id))
      await batchStatus()
    })
    bind('batchRefresh', batchStatus)
    if (remember('batch')) {
      await batches.initialize()
      await batchStatus()
    }
  }
  if (!id) return
  ensure(
    list.items.some((doc) => doc.id === id),
    '资料当前不在该项目内',
  )
  const path = { id }
  const job = remember('job/' + route('r'))
  if (job) {
    for await (const event of client.jobEvents(job, { signal })) {
      ensure(event.revision_id === route('r'), '解析修订不一致')
      write('parse', '解析任务 ' + event.status + ' · 游标 ' + event.event_cursor)
      if (!['queued', 'running'].includes(event.status)) break
    }
  }
  const info = await get('/documents/{id}', path)
  const revision_id = route('r') || info.current_revision_id
  const revision = info.revisions.find((v) => v.id === revision_id)
  ensure(revision, '找不到指定修订')
  show('revise', enabled && info.can_write && revision_id === info.current_revision_id)
  show('reading')
  write('docTitle', info.title)
  write('revision', revision.filename + ' · ' + revision_id + ' · ' + revision.parse_status)
  el('revision').dataset.id = revision_id
  bind('reloadDocument', () => location.reload())
  bind('download', async () => {
    const url = '/api/v1/documents/' + id + '/file?revision_id=' + revision_id
    const partial = await client.request(url, { headers: { Range: 'bytes=0-15' } })
    const head = new Uint8Array(await partial.arrayBuffer())
    const bytes = new Uint8Array(await (await client.request(url)).arrayBuffer())
    ensure(partial.status === 206 && head.every((n, i) => n === bytes[i]), '分段读取校验失败')
    const range = partial.headers.get('Content-Range')
    const etag = partial.headers.get('ETag')
    const digest = await sha(bytes)
    ensure(digest === revision.hash, '资料摘要不一致')
    write('binary', '206 · ' + range + ' · ETag ' + (etag ? '可见' : '不可见') + ' · SHA-256 ' + digest)
    save(bytes, revision.filename)
  })
  if (revision.parse_status !== 'ready') return
  const getBlocks = (query) => get('/documents/{id}/blocks', path, { revision_id, ...query })
  const revisionQuery = { revision_id, include_deleted: true }
  const [blocks, observed, annotations] = await Promise.all([
    getBlocks({ limit: 40 }),
    get('/documents/{id}/position', path),
    get('/documents/{id}/annotations', path, revisionQuery),
  ])
  ensure(blocks.revision_id === revision_id, '原文与修订不一致')
  write('index', '全文索引 · ' + blocks.index?.block_count + ' 块 · ' + blocks.index?.fingerprint)
  let position = observed
  let selected
  function select(block, button) {
    ensure(block.document_id === id && block.revision_id === revision_id, '选择了其他修订')
    selected = block
    for (const node of el('blocks').children) node.setAttribute('aria-pressed', String(node === button))
    write('pointer', '定位 ' + block.id + ' · ' + JSON.stringify(block.locator))
    el('pointer').dataset.id = block.id
  }
  for (const block of blocks.items) {
    const button = link('blocks', block.text.slice(0, 4000), () => select(block, button))
    button.dataset.id = block.id
    if (block.id === position?.locator?.source_block_id) select(block, button)
  }
  if (blocks.has_more) el('blocks').append('已加载头 40 块，可通过搜索核对其余内容。')
  function displayPosition() {
    if (!position) return write('saved', '尚无进度')
    if (position.revision_id !== revision_id) return write('saved', '位置属于其他修订')
    el('progress').value = String(Math.round(100 * position.progress))
    write('saved', el('progress').value + '% · v' + position.version)
  }
  displayPosition()
  function locationOfSelection() {
    ensure(selected, '请先选一段原文')
    return { ...selected.locator, source_block_id: selected.id }
  }
  bind('savePosition', async () => {
    ensure(!position?.conflicts.length, '有待处理的位置冲突')
    ensure(el('progress').value !== '' && el('progress').checkValidity(), '进度需要在零到一百之间')
    position = await send('PUT', '/documents/{id}/position', path, {
      progress: Number(el('progress').value) / 100,
      version: position?.version ?? 0,
      operation_id: uuid(),
      revision_id,
      locator: locationOfSelection(),
    })
    displayPosition()
  })
  const records = new Map()
  function renderNotes(rows) {
    for (const row of rows) {
      const old = records.get(row.id)
      if (!old || old.version < row.version) records.set(row.id, row)
    }
    write('notes')
    for (const row of records.values()) {
      if (row.deleted_at) {
        write('tombstone', '已删除 · v' + row.version)
        continue
      }
      const item = document.createElement('p')
      item.textContent = row.note + ' · ' + row.quote
      const remove = document.createElement('button')
      remove.textContent = '删除'
      bind(remove, async () => {
        if (!confirm('确认删除所选笔记？')) return
        const removed = await send('DELETE', '/annotations/{id}', { id: row.id }, undefined, undefined, {
          version: row.version,
        })
        ensure(removed.deleted, '删除未确认')
        await refreshNotes()
      })
      item.append(remove)
      el('notes').append(item)
    }
  }
  async function refreshNotes() {
    renderNotes((await get('/documents/{id}/annotations', path, revisionQuery)).items)
  }
  renderNotes(annotations.items)
  bind('annotate', async () => {
    const locator = locationOfSelection()
    await send(
      'POST',
      '/documents/{id}/annotations',
      path,
      {
        revision_id,
        locator,
        kind: 'note',
        note: el('note').value,
        quote: selected.text.slice(0, 300),
      },
      { 'Idempotency-Key': uuid() },
    )
    el('note').value = ''
    await refreshNotes()
  })
  async function follow(ref) {
    const { document_id, source_block_id, revision_id: rev } = ref
    ensure(source_block_id && document_id === id, '引用不在当前资料')
    const evidence = await getBlocks({ revision_id: rev, block_id: source_block_id, limit: 1, offset: 0 })
    const source = evidence.items[0]
    ensure(
      source?.document_id === document_id &&
        source.id === source_block_id &&
        source.revision_id === rev &&
        evidence.revision_id === rev,
      '证据标识不一致',
    )
    const normalize = (t) => t.replace(/\s+/gu, ' ').trim()
    const quote = ref.quote || ref.text
    const locator = protocol.citationLocator(ref)
    ensure(
      quote &&
        normalize(source.text).includes(normalize(quote)) &&
        protocol.matchesSavedCitation(locator, {
          ...source,
          ordinal: source.ordinal ?? 0,
          heading: source.heading ?? null,
        }),
      '引句或定位不一致',
    )
    if (ref.source_fingerprint) ensure(ref.source_fingerprint === evidence.index?.fingerprint, '来源指纹变化')
    write(
      'evidence',
      (rev === revision_id ? '本版' : '历史修订') +
        ' · ' +
        rev +
        ' · ' +
        source_block_id +
        ' · ' +
        source.text,
    )
    const button = Array.from(el('blocks').children).find((item) => item.dataset.id === source_block_id)
    if (rev === revision_id && button) select(source, button)
    el('evidence').scrollIntoView({ block: 'nearest' })
  }
  bind('search', async () => {
    write('evidence')
    const result = await get(
      '/search',
      {},
      { project_id, document_id: id, mode: 'fulltext', q: el('query').value.trim() },
    )
    const hits = result.items.filter((item) => item.source === 'document')
    write('hits', hits.length ? '' : '没有匹配原文')
    for (const hit of hits) {
      link('hits', hit.text, () => follow({ ...hit, id: undefined }))
    }
  })
  return { id, revision_id, title: info.title, latest: revision_id === info.current_revision_id, follow }
}
