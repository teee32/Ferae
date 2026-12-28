# 全文、语义和混合检索，证据回跳与阅读路径

[接入指南](README.md) · [原文和标注](reading.md) · [模型授权](vault-and-credentials.md) · [研究对话](conversations.md)

目标是先在一份已解析的资料中找到原文，再从检索结果、研究回答或阅读路径返回**当时引用的修订和原文块**。全文检索不需要模型。语义、混合检索需要可用的嵌入模型和向量索引。自动生成阅读路径还需要聊天模型。下列 TypeScript 片段可按顺序放入同一模块，输入[已恢复会话的客户端](sdk.md)及[上传示例](uploads.md)的回执。HTTP 路径相对于 `/api/v1`。

## 1. 接入搜索框

`GET /search` 的必填参数 `q` 为 1–1000 字符，去除首尾空白后不能为空。`limit` 默认为 30，范围 1–100。接口返回相关性排序的有限结果，没有下一页游标。结果过多时让用户增加条件。按[资料库](uploads.md)的 `q` 搜标题和按本页接口查正文是两个入口。

| 参数 | 作用 |
| --- | --- |
| `mode` | `fulltext` 为默认全文，`semantic` 用向量，`hybrid` 融合全文与向量排名 |
| `query_mode` | `keywords` 为默认关键词，`question` 让全文部分使用自然语言问题检索。纯语义查询没有全文部分 |
| `document_id`、`project_id` | 可限定单份资料或项目，也可同时传入。项目范围受可见子项目和权限约束。单份资料必须符合其余过滤条件。均省略时按当前账号可见范围搜索 |
| `author`、`tag`、`year_from`、`year_to`、`format`、`status` | 按资料属性筛选。`include_archived=true` 显式纳入归档范围 |
| `provider_id` | 语义和混合检索所选的 **embedding** 配置 ID。使用项目级授权时保留匹配的 `project_id` |

```ts
import { protocol } from '@ferae/client'
import type { FeraeClient, components, operations } from '@ferae/client'

type Query = operations['get_search']['parameters']['query']
type Source = { id: string, revision_id: string }
type Block = components['schemas']['SourceBlock']
type Citation = components['schemas']['Citation']

export async function search(client: FeraeClient, input: Query, signal?: AbortSignal) {
  const q = input.q.trim()
  if (!q || q.length > 1000) throw new Error('请输入 1–1000 字符的查询')
  const { data } = await client.api.GET('/api/v1/search', {
    params: { query: { ...input, q } }, signal,
  })
  signal?.throwIfAborted()
  if (!data) throw new Error('未收到检索结果')
  return data
}

export async function findInDocument(
  client: FeraeClient, source: Source, q: string, signal?: AbortSignal,
) {
  const result = await search(client, {
    q, document_id: source.id, mode: 'fulltext', query_mode: 'keywords', limit: 20,
  }, signal)
  const blocks: Block[] = []
  for (const hit of result.items) {
    if (hit.source !== 'project_note' && hit.source !== 'annotation'
      && hit.document_id === source.id && hit.revision_id === source.revision_id) {
      blocks.push(hit)
    }
  }
  return { result, blocks }
}
```

例如 `const found = await findInDocument(client, saved, 'Orion')`。取 `found.result.items` 展示所有来源，`found.blocks` 只保留与正在阅读的修订匹配的原文。**`GET /search` 不接受 `revision_id`**，资料全文按当前修订查。如果用户正在读旧版，明确提示查询范围。要在旧版查找可逐页读取指定修订的 `/blocks` 在客户端查找，避免把当前版的命中画在旧版上。

- 输入时先防抖，取消上一请求。组件状态包括查询词、筛选、模式、绑定项目、请求序号和当前结果。只接收当前序号对应的返回。清空输入或切换用户后清空旧结果。重新取得权限前不要显示缓存的原文、题名或笔记。查询词会进入 URL，不在其中放凭据，访问日志需妥善处理敏感查询。
- `200` 返回 `{ items, mode, retrieval }`，空数组表示本次条件下没有可展示结果。先确认修订解析就绪，再缩短关键词、调整范围。`400 invalid_query` 检查输入。`403 search_scope` 检查单份资料与项目、筛选及归档条件是否匹配。资料或项目不可见时也可能收到 `404`。
- `retrieval.query_mode` 表示实际查询方式。`degraded=true` 配合 `reason=disabled` 表示问题检索未启用，`index_pending` 表示有修订尚未补齐增强索引。显示 `missing_revisions`，已有结果仍可逐条查看。`index_version` 用于识别检索索引版本。不要从这些字段推断语义索引覆盖率。`score` 只用于本次排序，不能当作概率或跨模式统一阈值。

## 2. 根据来源打开正确的对象

| `source` | 命中内容与动作 |
| --- | --- |
| `document` | 原文，取 `document_id`、`revision_id`、`source_block_id`、`locator` 和 `text` 核对来源。`protocol.hitLocator(hit)` 可生成阅读器定位 |
| `annotation` | 仅在全文模式返回本人的未删除标注，可能属于旧修订。此处 `id` 代表标注，即使含 `source_block_id` 也不能当作原文块。按资料、修订重读本人标注并匹配 `id`，再打开 `protocol.hitLocator(hit)` |
| `project_note` | 项目协作笔记，`id` 是笔记 ID。用 `project_id` 调用 `GET /projects/{id}/notes` 查详情。仅提供笔记文本预览，附件不进入匹配。纯语义、单资料或指定资料属性筛选时不返回项目笔记 |

将搜索命中渲染为纯文本，避免执行原文中的 HTML。个人标注、项目笔记、模型推荐理由与生成摘要应单独标明来源。原文回跳以服务返回的原文块为依据。点击研究回答中的 `Citation` 时，`id` 可能只是答案内的展示编号，必须使用 `source_block_id`。以下校验用于带原文块的引用。

```ts
export async function followEvidence(
  client: FeraeClient, citation: Citation, signal?: AbortSignal,
) {
  const { document_id: id, revision_id, source_block_id: block_id } = citation
  const { data } = await client.api.GET('/api/v1/documents/{id}/blocks', {
    params: { path: { id }, query: { revision_id, block_id, limit: 1, offset: 0 } }, signal,
  })
  const block = data?.items[0]
  if (!block || data?.revision_id !== revision_id || block.id !== block_id ||
      block.revision_id !== revision_id || block.document_id !== id) {
    throw new Error('原文块已不可用，请保留原始引用并提示重新核对')
  }
  const locator = protocol.citationLocator(citation)
  const original = { ...block, ordinal: block.ordinal ?? 0, heading: block.heading ?? null }
  const normalize = (value: string) => value.replace(/\s+/gu, ' ').trim()
  const quoted = citation.quote ?? citation.text
  if (!protocol.matchesSavedCitation(locator, original) ||
      (quoted && !normalize(block.text).includes(normalize(quoted)))) {
    throw new Error('引句或定位已变化，请手动核对旧修订')
  }
  return { block, locator, fingerprint: data?.index?.fingerprint }
}

export async function firstMatch(client: FeraeClient, source: Source, q: string) {
  const { blocks } = await findInDocument(client, source, q)
  const hit = blocks.find(b => b.source === 'document' && b.source_block_id)
  if (!hit?.source_block_id) return null
  return followEvidence(client, {
    document_id: hit.document_id, revision_id: hit.revision_id,
    source_block_id: hit.source_block_id, locator: hit.locator, text: hit.text,
  })
}
```

用 `await firstMatch(client, saved, 'Orion')` 验证。命中后先检查 `block.text`，再按[阅读器格式](reading.md)解释 `locator`。`locator.source_revision_id` 指向原文索引修订，`locator.revision_id` 可能是实际展示的 PDF 修订。若两者不同，再通过 `/derived` 或 `/compiled` 核对 PDF 与原件关系。只有页码、没有原文块的视觉引用走该页的 PDF 定位，不能伪造块 ID。

引用即使仍然指向同一资料，也可能因重解析改变原文。若有原始 `source_fingerprint` 或 `content_hash`，同时与新获取的索引指纹或块摘要比较。来源变化、被删除或无权访问时保留失效提示，隐藏失权内容，不用新修订、同名文档、同页第一段或相近搜索结果替换。跨多块证据逐块核对。

## 3. 为当前修订建立语义索引

先由用户在[保险箱和模型授权](vault-and-credentials.md)中选定 `purpose=embedding` 的配置，取得其 `id`。告知用户建索引会向模型服务发送资料文本，语义和混合查询还会发送查询文本，可能产生费用。每次建立索引均由用户明确触发。仅为某个 Job 授予的临时许可不能用来执行后续的普通 `GET /search`。不要把模型密钥、保险箱口令或执行授权内容放进查询参数。

```ts
export async function startEmbedding(
  client: FeraeClient, source: Source, embeddingId: string, key: string, project_id?: string,
) {
  const { data } = await client.api.POST('/api/v1/documents/{id}/analyze', {
    params: { path: { id: source.id } }, headers: { 'Idempotency-Key': key },
    body: {
      kind: 'embed', revision_id: source.revision_id,
      embedding_provider_id: embeddingId, project_id,
    },
  })
  if (!data) throw new Error('请在任务列表核对嵌入任务')
  return data
}

export function vectorSearch(
  client: FeraeClient, source: Source, provider_id: string, q: string,
  mode: 'semantic' | 'hybrid', project_id?: string, signal?: AbortSignal,
) {
  return search(client, { q, mode, document_id: source.id, provider_id, project_id,
    query_mode: mode === 'hybrid' ? 'question' : 'keywords' }, signal)
}
```

1. 从资料详情取当前修订，先完成解析。调用 `startEmbedding(client, saved, embeddingId, crypto.randomUUID(), project.id)`，先在本地保存这个键。`202` 返回的是任务，保留 `id`、`revision_id` 和 `embedding_revision_id`。创建回执丢失时只对同一次请求复用键和原参数。
2. `const final = await client.waitForJob(job.id)`。`waiting_authorization` 时检查指定模型修订的授权。用授权完成后的任务状态决定是否需要 `POST /jobs/{id}/retry`。`failed` 或 `cancelled` 时显示真实状态和错误。断线后按 Job ID 重读，不自动重建索引。
3. 仅在 `succeeded` 且资料仍指向目标修订时，执行 `vectorSearch(client, saved, embeddingId, 'Orion', 'hybrid', project.id)`。纯向量查询将 `mode` 改为 `semantic`。搜索结果仍走上面的来源分类与回跳。混合检索融合多组排名，并不保证每份资料都有向量。
4. `409 embedding_index_missing` 表示对应模型空间或当前范围的有效索引缺失。即使返回此错误，服务可能已向模型请求查询向量。确认模型、向量维度、目标修订和索引是否仍匹配。`502 embedding_shape` 检查模型向量输出。若用户愿意，可另发 `mode=fulltext`，明确显示变更后的模式。

## 4. 从问题生成可跟踪的个人阅读路径

读取路径前需要当前用户能读范围内资料，至少一个修订已建立原文索引。选择聊天配置 `provider_id` 并取得执行授权。单资料路径通过 `document_id` 和 `revision_id` 固定来源，项目路径只给 `project_id`。项目范围太大时缩小到至多 1000 份资料。即使选择 `retrieval_mode=fulltext`，推荐理由仍会调用聊天模型。选择 `hybrid` 时还需嵌入配置与索引。阅读路径只从检索出的原文取证。

```ts
type ReadingPath = operations['get_reading_paths__id']['responses'][200]['content']['application/json']

export async function startPath(
  client: FeraeClient, source: Source, question: string, chatId: string,
  key: string, embeddingId?: string,
) {
  const { data } = await client.api.POST('/api/v1/reading-paths', {
    headers: { 'Idempotency-Key': key },
    body: {
      document_id: source.id, revision_id: source.revision_id, question,
      provider_id: chatId, retrieval_mode: embeddingId ? 'hybrid' : 'fulltext',
      embedding_provider_id: embeddingId,
    },
  })
  if (!data) throw new Error('请核对阅读路径任务')
  return data
}

export async function readPath(client: FeraeClient, id: string, signal?: AbortSignal) {
  const { data } = await client.api.GET('/api/v1/reading-paths/{id}', {
    params: { path: { id } }, signal,
  })
  if (!data) throw new Error('请重新加载阅读路径')
  return data
}

export async function finishPath(client: FeraeClient, jobId: string, signal?: AbortSignal) {
  const job = await client.waitForJob(jobId, { signal })
  if (job.status !== 'succeeded') return { job, path: null }
  const id = job.result?.reading_path_id
  if (typeof id !== 'string') throw new Error('请在本人阅读路径列表按 job_id 核对')
  return { job, path: await readPath(client, id, signal) }
}

export async function markStep(
  client: FeraeClient, path: ReadingPath, stepId: string, status: 'unread' | 'read' | 'skipped',
) {
  const { data } = await client.api.PATCH('/api/v1/reading-paths/{id}/steps/{stepId}', {
    params: { path: { id: path.id, stepId } }, body: { version: path.version, status },
  })
  if (!data) throw new Error('请重新核对步骤状态')
  return data
}
```

```mermaid
sequenceDiagram
  participant C as 客户端
  participant S as Ferae
  participant M as 已授权模型
  C->>S: POST /reading-paths，问题与范围
  S-->>C: 202 Job
  S->>S: 按固定修订检索和核对访问权限
  S->>M: 问题与候选原文
  M-->>S: 推荐理由及证据块 ID
  S->>S: 核对原文、连续性、权限和索引指纹
  C->>S: 读取 Job 最终状态
  S-->>C: 成功时返回 result.reading_path_id
  C->>S: GET /reading-paths/{id}
  S-->>C: sources、steps、version、stale
  C->>S: 逐条读取 evidence 指向的原文
  C->>S: PATCH 步骤，携带当前路径版本
  S-->>C: 更新后的整条路径
```

- 首先调用 `startPath(client, saved, 'Orion', chatId, key)`。`key` 来自本次点击前生成的 UUID。保存 Job ID 后执行 `finishPath(client, job.id)`。`202` 只表示任务已受理，`path === null` 时检查 `job.status`、`error_code`、`error`。常见问题是 `index_not_ready`、`insufficient_evidence`、`source_index_changed` 或模型输出无法核验。来源不足时调整问题或范围，不生成替代步骤。
- 成功后以 `path.steps` 的实际顺序显示 `title`、`reason`、`status` 与 `evidence`。`job.result.unindexed_count` 提示范围内未纳入的资料数。使用 `followEvidence(client, step.evidence[0])` 打开第一条证据，其余同样逐条核验。用户读完后才执行 `markStep(client, path, step.id, 'read')`，保存返回的整条路径。步骤可切换为 `unread` 或 `skipped`，不改写资料的个人阅读进度。
- `version` 属于整条路径。并行修改不同步骤也会发生 `409 VERSION_CONFLICT`。重读 `readPath`，保留用户尚未确认的选择，核对后按新版本提交。若断线前变更已生效，无需重复写。
- 刷新后 `GET /reading-paths?document_id=…` 或 `?project_id=…` 恢复本人最近路径，最多 50 条。按 `job_id` 找到路径再取详情。`stale=true` 表示部分来源修订或索引已改变。历史路径仍按固定证据核对。被移出项目或失权的路径可能从列表消失，详情可返回 `404`。此时清除预览。
- 将结果展示为项目图谱时，可 `GET /projects/{id}/graph` 取 `nodes` 和 `edges`。按节点 `type` 区分项目、资料、概念和笔记。只有带有效 `evidence` 的边才提供原文入口。`GET /projects/{id}/suggestions` 获取已有建议，用户明确要求生成时再 `POST` 同路径并跟踪 Job。已读步骤、模型建议和原文证据应分别保存。

**验收办法**　先用独立账户上传含 `Orion` 的 Markdown，确认全文可命中原文并按块 ID 回跳。再保存带该词的个人标注和项目笔记，分别比较本人、协作者和无权用户看到的结果。用隔离模型建立嵌入后测试两种向量模式与路径生成。两个窗口读同一条路径，先后用相同版本标记不同状态，确认旧写入得到冲突。上传新修订后检查旧路径提示和原文回跳。

[接口目录](../api/operations.md) · [字段字典](../api/fields.md) · [请求示例](../api/requests.md) · [任务与事件](events-and-streaming.md)
