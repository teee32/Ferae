# 阅读器、原文定位、个人标注和源码编辑

[接入指南](README.md) · 上一步 [资料与修订](uploads.md) · 下一步 [检索、证据回跳与阅读路径](search.md)

本页用一份已经解析的 Markdown 走通“打开、记录进度、标注、编辑、再打开”的全过程，再把定位规则用于 PDF、EPUB、LaTeX 和 Office。在同一个 TypeScript 模块里按顺序放入以下片段，传入[已登录客户端](sdk.md)与上传回执的 `id`、`revision_id`。HTTP 路径相对于 `/api/v1`。阅读和个人记录只需目前仍可访问资料，修改原件、编辑规则和编译需要资料写权限。

## 1. 固定本次阅读的修订

```mermaid
flowchart LR
  D[资料 id] -->|current_revision_id| R[当前修订]
  D --> H[历史修订]
  R --> I[索引 fingerprint]
  I --> B[原文块 id 和 locator]
  R -->|转换或编译| P[派生 PDF 修订]
  B --> C[命中或引用]
  C -->|来源 revision_id| R
  C -->|显示 locator.revision_id| P
  U[当前读者] --> A[标注和书签]
  A -->|修订和定位| R
  U --> M[每份资料一个当前位置]
  M -->|可能仍在旧版| H
```

从资料库进入时，先 `GET /documents/{id}`，以 `current_revision_id` 打开。用户选择历史修订、继续上次阅读或点击引用时，明确使用相应的修订。原文 `SourceBlock` 保留上下文，`Locator` 说明阅读器如何展示这个位置，`Citation` 还保存来源 ID 和引句。不要用页码、标题、相邻序号或屏幕像素代替原文块 ID。

```ts
import { protocol } from '@ferae/client'
import type { FeraeClient, components, operations } from '@ferae/client'

type Source = { id: string, revision_id: string }
type Block = components['schemas']['SourceBlock']
type Locator = components['schemas']['SourceLocator']
type Position = NonNullable<
  operations['get_documents__id_position']['responses'][200]['content']['application/json']
>

export async function openReading(
  client: FeraeClient, source: Source, offset = 0, signal?: AbortSignal,
) {
  const path = { id: source.id }
  const query = { revision_id: source.revision_id }
  const [blocks, position, notes] = await Promise.all([
    client.api.GET('/api/v1/documents/{id}/blocks', {
      params: { path, query: { ...query, offset, limit: 30 } }, signal,
    }),
    client.api.GET('/api/v1/documents/{id}/position', { params: { path }, signal }),
    client.api.GET('/api/v1/documents/{id}/annotations', {
      params: { path, query: { ...query, include_deleted: true } }, signal,
    }),
  ])
  signal?.throwIfAborted()
  if (blocks.data?.revision_id !== source.revision_id || !notes.data) {
    throw new Error('请重新核对资料修订')
  }
  return { blocks: blocks.data, position: position.data ?? null, annotations: notes.data.items }
}

export function blockLocation(source: Source, block: Block): Locator {
  if (block.document_id !== source.id || block.revision_id !== source.revision_id) {
    throw new Error('此原文块不属于当前修订')
  }
  return { ...block.locator, source_block_id: block.id }
}
```

- 首屏取 `const view = await openReading(client, saved)`。`view.blocks.items` 按 `ordinal` 排列，先检查列表非空，再用 `blockLocation(saved, view.blocks.items[0])` 定位首条。`GET /documents/{id}/blocks` 默认每页 1000，最多 2000。`has_more` 为真时按 `offset + items.length` 读下一页，末页恰好满页时还可能收到一个空页。列表翻页只需再取 blocks。
- `index` 可含 `block_count`、`warnings`、`parser_version`、`fingerprint`。无块时核对修订的解析状态和警告，保留原文件入口。解析未完成、没有可提取文字、页偏移越界和请求失败需要分开展示。索引指纹改变时重新获取原文块，旧引句仍需核验。
- `position` 初次可以为 `null`。它属于读者与资料，所有修订共享一个位置版本。与当前修订不同时，提供“打开上次修订”和“留在此版”选项。`annotations` 则是所选修订下本人的记录。初始渲染时过滤 `deleted_at`，同时保留删除版本用于合并。
- 切换资料、修订或账号时中止旧请求，释放图片和文件对象 URL，撤销监听。晚到的响应按账号、资料、修订和当前请求序号核对。失权后立即清除页面上的原文和私人记录。

### 目录和选区如何对应原文

Markdown 和 EPUB 可额外取 `GET /documents/{id}/structure?revision_id=…&view=outline&offset=0&limit=100`。`view=full` 包含更细的结构，默认每页 200，上限 500。`status=ready` 后按 `items[].parent_id`、`depth`、`title` 构建目录，保留 `locator` 和 `block_spans`，翻页使用 `has_more`。检查 `revision_id` 和 `source_fingerprint` 与本页原文索引一致。`pending` 时检查返回的 `job` 并重查结构。`unsupported` 或 `disabled` 使用阅读引擎原生目录。`missing`、`stale`、`failed` 时仍可阅读原文，只有格式支持且 `can_build` 为真才提供重建。

由用户确认后，`POST /jobs` 传 `{ kind: 'index_enrichment', document_id: saved.id, revision_id: saved.revision_id, payload: { target: 'structure' } }`。用任务 `id` 跟踪，成功后重读目录。`target: 'lexical'` 用于补齐[问题检索](search.md)的索引。增强索引独立于原文，只有服务端确认的同一原文指纹可发布。目录节点 ID 不能替换原文块 ID。

选区需要作为证据或发给分析任务时，先让服务器从原文定位选区。以下调用不使用模型。`locator` 来自阅读引擎或上文的 `blockLocation`，请保留页码、CFI、路径、范围、显示修订及来源修订。`quote` 为实际选中文字，1–12000 字符，前后邻文各可提供最多 200 字符。

```ts
export async function resolveText(
  client: FeraeClient, source: Source, locator: Locator, quote: string,
  context: { prefix?: string, suffix?: string } = {}, signal?: AbortSignal,
) {
  const { data } = await client.api.POST('/api/v1/documents/{id}/selections/resolve', {
    params: { path: { id: source.id } },
    body: { revision_id: source.revision_id, selection: { quote, locator, ...context } }, signal,
  })
  if (!data?.spans.length) throw new Error('未能定位选区，请重新选择原文')
  return data
}
```

在包含 `Orion` 的原文块上执行 `await resolveText(client, saved, blockLocation(saved, block), 'Orion')`。`200` 返回校准后的 `quote`、`locator`、原文 `revision_id`、`source_fingerprint`、`spans` 和 `context`。每段 `spans[]` 以 `source_block_id` 和 `start`、`end` 指向块内文字。`400 invalid_selection` 重新选择，`409 ambiguous_selection` 结合邻文或扩大选区后重试。`409 index_not_ready` 时可先创建个人笔记，`409 source_index_changed` 时重新打开原修订并核对索引。

需要查词、分析句子或解释段落时，在[取得模型授权](vault-and-credentials.md)后向 `POST /documents/{id}/analyze` 提交 `scope: 'selection'`、`kind`、`provider_id`、上一步返回的原文 `revision_id` 和 `selection: { quote, locator }`。`dictionary`、`sentence_analysis`、`passage_explanation` 的选区上限分别为 300、2000、8000 字符。使用 `Idempotency-Key`，观察 `202` 返回的任务。任务成功后从 `GET /documents/{id}/analyses?revision_id=…` 核对原始分析、来源和过期标记，不能将生成解释混入原文。用户需要保存到本人标注时，将对应的 `items[].id` 作为 `analysis_id`。

## 2. 用户实际阅读后再记入历史

正文、页面或章节已成功显示且页面在前台时，调用 `POST /documents/{id}/reading-activity`。这次访问产生 `last_read_at`，不会改写进度。预加载、缩略图和失败的渲染都不计入。以下控制器按一次阅读页生命周期创建，切换资料时调用 `dispose()`。同一修订重复触发或网络重试可复用原操作 ID。

```ts
export function activityFor(client: FeraeClient, id: string) {
  return new protocol.ReadingActivitySession(async (revision_id, operation_id, signal) => {
    return client.api.POST('/api/v1/documents/{id}/reading-activity', {
      params: { path: { id } }, body: { revision_id, operation_id }, signal,
    })
  })
}
```

执行 `const activity = activityFor(client, saved.id)`，在渲染回调中执行 `await activity.record(saved.revision_id, document.visibilityState === 'visible')`。切回前台时再次尝试。`GET /reading/recent?limit=6` 返回个人最近阅读的 `items`，`limit` 为 1–20，默认 6。待处理位置冲突会使 `progress` 为 `null`。归档资料或仅处于归档项目树内的资料可能不在列表。

### 当前进度和两个窗口同时保存

进度 `progress` 是 0 到 1 的有限数。用户从 67% 回读到 24%，下次应该恢复到 24%。恢复、页面重排和缩放不产生主动阅读动作。阅读器可采用 [SDK 位置控制器](sdk.md)进行串行防抖。以下是直接使用公开接口的写入和冲突解决操作。

```ts
type Place = { revision_id: string, locator: Locator, progress: number }

export async function savePosition(
  client: FeraeClient, id: string, place: Place, observed: Position | null,
  operation_id: string, confirmedConflictIds?: string[],
) {
  if (!Number.isFinite(place.progress) || place.progress < 0 || place.progress > 1) {
    throw new Error('进度必须在 0 和 1 之间')
  }
  if (observed?.conflicts.length && !confirmedConflictIds) {
    throw new Error('请先比较并选择要保留的位置')
  }
  const { data } = await client.api.PUT('/api/v1/documents/{id}/position', {
    params: { path: { id } },
    body: {
      revision_id: place.revision_id, locator: place.locator, progress: place.progress,
      version: observed?.version ?? 0, operation_id, resolve_conflicts: confirmedConflictIds,
    },
  })
  if (!data) throw new Error('请重新读取进度')
  return data
}
```

1. 对普通 Markdown 文档，先从 `view.blocks.items` 取已显示的 `block`，组装 `{ revision_id: saved.revision_id, locator: blockLocation(saved, block), progress: 0.67 }`。用 `view.position` 作为 `observed`。首次 `version=0`。每个新手势生成一个 `crypto.randomUUID()` 作为 `operation_id`，保存整份待发请求到确认完成。`200` 返回最新版本及 `conflicts`，下一次写以前一次确认结果为基准。
2. 响应丢失才以相同操作 ID 和原内容重发。复用 ID 改位置、版本或冲突选择会得到 `409 IDEMPOTENCY_CONFLICT`。收到 `409 VERSION_CONFLICT` 时停止自动写入，保留本地最新手势并重新 `GET /documents/{id}/position`。旧版本候选可能已存入 `conflicts`，也可能只需刷新当前版本。
3. 向用户展示当前定位与每个候选的 `revision_id`、`locator`、`progress`、`base_version`、`created_at`。用户选定后，把**刚才展示给用户的快照**传为 `observed`，将选定位置传为 `place`，新建操作 ID，并传 `observed.conflicts.map(c => c.id)`。全部已展示的冲突都应确认，不能在提交前静默合并新到的 ID。
4. `409 READING_CONFLICTS_CHANGED` 表示待确认集合已变，重新展示。`409 READING_CONFLICT_LIMIT` 表示已有过多候选，先解决现有冲突，最多 32 条。`400 REVISION_MISMATCH` 需核对 `locator.revision_id` 与写入的显示修订。确认 `200`、版本已更新且 `conflicts` 为空，再恢复自动保存。切换页面前尽量完成当前请求，刷新后仍以 GET 恢复。

## 3. 新建标注、修改和删除墓碑

`highlight`、`bookmark`、`note` 共用一个资源。以下示例为普通原文块加一条笔记。实际划线保留用户选中的精确文本和格式原生选区，不能把整块定位误画成精确字符范围。

```ts
export async function annotateBlock(
  client: FeraeClient, source: Source, block: Block, note: string, key: string,
) {
  const locator = blockLocation(source, block)
  const { data } = await client.api.POST('/api/v1/documents/{id}/annotations', {
    params: { path: { id: source.id } }, headers: { 'Idempotency-Key': key },
    body: {
      revision_id: locator.revision_id ?? source.revision_id,
      locator, kind: 'note', quote: block.text.slice(0, 300), note,
    },
  })
  if (!data) throw new Error('请重新读取个人标注')
  return data
}

type Recorded = { id: string, version: number }

export async function editAnnotation(client: FeraeClient, prior: Recorded, note: string) {
  const { data } = await client.api.PATCH('/api/v1/annotations/{id}', {
    params: { path: { id: prior.id } }, body: { version: prior.version, note },
  })
  if (!data) throw new Error('请核对标注更新结果')
  return data
}

export async function removeAnnotation(client: FeraeClient, prior: Recorded) {
  const { data } = await client.api.DELETE('/api/v1/annotations/{id}', {
    params: { path: { id: prior.id }, query: { version: prior.version } },
  })
  return data
}
```

`POST` 成功为 `201`，保存 `id` 和 `version`。同一点击使用一个 `Idempotency-Key`。超时以相同内容和原键重试。`409 idempotency_conflict` 表示请求已改变。若已有本人选区分析，可传 `analysis_id` 关联对应修订，服务端保留原始分析快照。修改该类标注的 `quote` 或 `locator` 会得到 `400 immutable_source`，仍可改个人笔记。

`PATCH` 使用开始编辑时的版本。删除前确认，`DELETE` 传最新已知版本并返回 `200 { deleted: true, version }`。刷新用 `include_deleted=true` 同步 `deleted_at` 非空的墓碑。按标注 ID 只应用较新版本，墓碑优先于迟到的旧回复。`409 VERSION_CONFLICT` 或 `404 ANNOTATION_NOT_FOUND` 时重查含墓碑列表，保留未提交草稿。原条目已删除时不要自动恢复，重放旧创建请求会得到 `409 annotation_deleted`。用户明确选择另存后才使用新键创建。

默认按 `revision_id` 看当前版，去掉该筛选可看本人所有版本。`stale` 提示当前修订或分析所依据的索引已变。保留旧修订和引用，允许核对后另建。个人记录不会自动成为团队内容。分享时先核对资料范围，再通过[协作笔记](projects.md)发布快照。

## 4. 按格式还原阅读位置

| 格式 | 载入与定位 | 写入边界 |
| --- | --- | --- |
| PDF | `page` 从 1 开始，`rects` 每项为页面内归一化的 `[左, 上, 宽, 高]`，缩放后重新投影。可用 `protocol.pdfGeometry.pageFromLocator`、`pdfProgress` 和 `protocol.validPdfRect` | 个人标注另存，原文件变化需上传同格式新修订 |
| EPUB | 取指定修订原件，交给受隔离的 EPUB 阅读引擎。优先保留该书的 `cfi` 及书内 `href`，从阅读引擎获取章节内位置和整书比例。重排、换字体后等引擎定位完成 | 新版 EPUB 的 CFI 可能失效。保留原书修订，只在同一修订内结合章节和引句核对，不执行书中脚本 |
| Markdown | 显示原始源文件或安全渲染结果，保留 `path`、`start`、`end`、行号等已有字段。`start` 含起点、`end` 不含终点。用源码建立位置映射 | 渲染后的 DOM 文字不能直接充当源码偏移。编辑保存生成新修订 |
| LaTeX | 源文件按 `type=tex`、`path`、`start_line`、`end_line` 定位。编译后另有 PDF 修订 | 源码、编译 PDF 各自有修订。回跳需同时核对 PDF 的来源 |
| Office | `GET /documents/{id}/derived?revision_id=…` 返回 `pdf_source_revision_id`、`pdf_revision_id`、`pdf_byte_size`、`status`、`error`。确认来源一致后按 PDF 读取派生文件 | 原件仍由原始修订下载。无转换结果时显示原因并提供原件。外部编辑后上传同格式新修订 |

普通文件用 `protocol.fileUrl(id, revision_id)` 生成 API 路径，经 `client.request` 读取。PDF 阅读引擎若自行发出 Range 请求，可用 `new URL(path, client.baseUrl)` 和 `client.fileHeaders(path)` 配置受信 API 地址与请求头，跨源时还需允许发送凭据。限定原服务和路径，禁止把认证头带到外部地址或日志。文件分段读取见[下载](uploads.md)。

### 大 PDF 分页

先请求 `GET /documents/{id}/pdf?revision_id=…`。`mode=native` 可由客户端读取原件，即使服务器未启用分页服务也仍有原件入口。`mode=paged` 时按需获取可视区域附近的页，避免一次读入整本。

1. 元数据为 `unprepared` 且 `available` 时，`POST /documents/{id}/pdf/prepare?revision_id=…` 返回 `202`。`preparing` 时退避重查 GET，`ready` 后取 `page_count`。`unavailable` 或 `failed` 时显示 `error`，允许下载。
2. 选中合法页码后，`GET /documents/{id}/pdf/pages/{page}?revision_id=…`。未准备时 `POST` 同一路径加 `/prepare`，仍携带修订，`202` 后查询该页状态。不要把全书就绪当作每页都已渲染。
3. 页状态为 `ready` 后用 `client.request` 取返回的 `image_url` 和 `text_url`，分别为 JPEG 与包含 `width`、`height`、`words`、`text` 的对象。`protocol.checkedPageText(value, revisionId, page)` 校验响应并拒绝错误修订、页号或矩形。`404 pdf_page_not_ready` 时回到页状态。切页取消已离开可视范围的请求。

对于派生 PDF，显示页的位置使用 `revision_id = pdf_revision_id`，`locator.revision_id` 与其一致，并保留 `locator.source_revision_id = pdf_source_revision_id`。恢复时先确认它与原件的关系。检索命中的 `revision_id` 仍可能是原文修订。分别保存这两个值，不能把 PDF 页码应用到新编译件。

### 报告引用回跳

导出的研究报告将原文链接指向已配置的客户端首页，例如 `https://read.example.org/#view=reader&id=<document_id>&locator=<编码后的 JSON>`。浏览器示例演示 API 调用，完整阅读器应自行接收这个路由。

1. 用 `new URLSearchParams(location.hash.slice(1))` 解析片段，确认 `view` 为 `reader`。校验 `id`，对 `locator` 的解析结果只做一次 `JSON.parse`，限制大小并检查字段类型。不要从链接取服务地址或直接执行跳转。
2. 用当前账号重新查询该文档及修订的权限。保留 `source_revision_id`、`source_block_id` 与页面或行号等位置。派生 PDF 的显示修订 `revision_id` 可以与来源修订不同。
3. 取得指定修订和原文块后再定位。尚未登录时完成认证后重试。原文已撤权、失效或找不到时提示无法打开，不要降级到最新版或从缓存展示旧正文。不要将片段内容发到诊断日志。

## 5. Markdown 与 LaTeX 编辑

`GET /documents/{id}/sources?revision_id=…` 列出 `items` 和可选 `main_file`，只向编辑器开放 `text=true` 的路径。读取旧版可以用于对比，提交需基于当前修订。下面默认用主文件或首个文本文件，工程编辑器可显式传用户选择的 `path`。

```ts
export async function loadText(client: FeraeClient, source: Source, selected?: string) {
  const path = { id: source.id }
  const query = { revision_id: source.revision_id }
  const { data: files } = await client.api.GET('/api/v1/documents/{id}/sources', {
    params: { path, query },
  })
  const name = selected ?? files?.main_file ?? files?.items.find(f => f.text)?.path
  if (!name || !files?.items.some(f => f.path === name && f.text)) {
    throw new Error('请选择可编辑的文本文件')
  }
  const { data } = await client.api.GET('/api/v1/documents/{id}/source', {
    params: { path, query: { ...query, path: name } },
  })
  if (!data || data.revision_id !== source.revision_id) throw new Error('请核对源码修订')
  return { ...data, id: source.id, main: files.main_file }
}

export async function saveText(
  client: FeraeClient, base: Awaited<ReturnType<typeof loadText>>, content: string,
) {
  const { data } = await client.api.PUT('/api/v1/documents/{id}/source', {
    params: { path: { id: base.id } },
    body: { path: base.path, revision_id: base.revision_id, content },
  })
  if (!data) throw new Error('请重读资料和源码确认保存结果')
  return { id: base.id, revision_id: data.revision_id, job_id: data.job_id }
}
```

先 `const original = await loadText(client, saved)`，编辑器以 `original.content` 初始化。点保存后调用 `const next = await saveText(client, original, editedText)`。`200` 返回新修订和解析任务 ID。以 `next` 重新读取源码与[解析进度](uploads.md)。编辑单份 `.tex` 后，新的 LaTeX 修订可能以工程 `.zip` 保存，应再次获取源文件列表并按工程内的 `path` 选择文件。保存全文有 2,000,000 字符及单文件编码大小 2 MiB 等限制，还需符合实例请求体限制。二进制文件不可按源码保存。

- 保存期间保持原稿、本地改动与基准修订。`409 revision_conflict` 时重读当前修订相同路径，显示三方差异并让用户确认合并。`404 source_not_found` 表示路径已不存在，`400 binary_source` 表示不可作为文本读取。响应丢失时先核对当前内容和修订，不自动覆盖后来写入的内容。
- LaTeX 取新修订的 `main_file` 或用户选定的 `.tex` 主文件，用 `POST /documents/{id}/compile` 传 `{ revision_id, main_file }` 和单次请求的 `Idempotency-Key`。`202` 返回 Job，用 `client.waitForJob(job.id)` 等待。`GET /documents/{id}/compiled?revision_id=…` 取 `status`、`log` 和 `pdf_revision_id`。只有确认 `pdf_source_revision_id` 与目标一致才展示为当前版。`fallback=true` 可能返回较早的可用编译件，注明旧版，不把旧结果当成本次编译成功。未配置隔离编译环境时保留源码阅读与编辑。
- 需要审核自动修改时，先 `GET /documents/{id}/edit-context?path=…` 获取当前 `revision_id`、`objects` 和 `boundaries`。从对象取 `kind`、`object_id`，配合源 `path` 组成 `target`。`POST /documents/{id}/edit-boundaries` 传 `{ revision_id, target }` 保护对象。遇到 `needs_confirmation` 让用户复核位置后再 `PUT /documents/{id}/edit-boundaries/{boundaryId}` 更新。仅在明确解除时 `DELETE` 该规则。
- `POST /documents/{id}/edit-proposals` 传 `{ revision_id, groups: [{ id: 'g1', changes: [{ ...target, replacement }] }] }`。用返回的 `id` 再 `GET /documents/{id}/edit-proposals/{proposalId}`，展示每组差异和 `conflicts`。只对仍为 `pending`、用户已选且 `selectable` 的组，`POST` 到详情路径加 `/accept`，传 `{ groups: ['g1'] }`。`200` 给出 `revision_id` 和 `job_id`。`409 edit_blocked` 或 `stale` 时复核最新修订与保护范围。断线后重查提案，`applied` 时以 `applied_revision_id` 确认结果。

**验收办法**　用两个窗口读取同一位置版本，分别提交不同进度，核对冲突和显式选择。创建标注、更新后用旧版本删除，应被拒绝。用新版本删除，刷新后检查墓碑。再编辑 Markdown，确认新修订可读，旧修订仍能打开，旧位置不会自动迁移。最后让另一名项目读者核对原件可读、个人记录互不可见。

[接口目录](../api/operations.md) · [字段字典](../api/fields.md) · [请求示例](../api/requests.md) · [错误恢复](errors.md)
