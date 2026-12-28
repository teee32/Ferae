# 资料库、修订和上传队列

[接入指南](README.md) · 上一步 [项目与协作](projects.md) · 下一步 [阅读和编辑](reading.md)

本页从用户选择本机文件开始，直到服务端能按修订返回原文。登录后，工作区非 `viewer` 账号可上传。指定 `project_id` 时还要能写该项目。以下 HTTP 路径均相对于 `/api/v1`。TypeScript 片段可顺序放入同一模块，函数接收[已登录客户端](sdk.md)。不需要外部模型。Office 转换、LaTeX 编译和可选解析器另有运行条件。

## 认识三个进度

| 阶段 | 判断依据 | 前端要保留什么 |
| --- | --- | --- |
| 本地校验与网络传输 | 文件检查进度 `checkedBytes / byteSize`，服务端收到的进度 `receivedBytes / byteSize` | 当前标签页的 `File`、队列 `key`、服务端上传会话 `session.id`。选择新文件时清掉旧进度 |
| 保存原件 | 普通上传的 `201` 或分片会话 `status=completed` 且存在 `result` | `id` 是资料 ID，`revision_id` 是本次修订。记录 `job_id` 和 `parse_status`，可以先提供原件下载 |
| 解析和发布索引 | 解析 Job 状态以及资料详情中目标修订的 `parse_status`。`ready` 后读取原文块 | 按资料、修订保存 `job_id` 和字符串 `event_cursor`。旧任务完成时先核对页面当前修订 |

`GET /uploads/capabilities` 返回当前实例的字节、并发与过期限制。默认普通上传上限 `legacy_max_file_bytes` 为 256 MiB，分片上限 `max_file_bytes` 为 2 GiB，`chunk_bytes` 为 8 MiB，`max_parallel_chunks` 与 `max_active_uploads` 默认各为 2。按实际响应限制选择器和队列，单文件必须大于 0 字节。支持 PDF、EPUB、Markdown（`.md`、`.markdown`）、CSV、LaTeX（`.tex`、工程 `.zip`）及 Office（`.doc[x]`、`.xls[x]`、`.ppt[x]`、`.odt`、`.ods`、`.odp`）。服务会检查实际文件头。

## 1. 用小文件跑通保存与解析

获取 `project_id` 的方法见[创建项目](projects.md)。`POST /documents` 使用 `multipart/form-data`，`file` 为唯一文件字段。可同时传 `title`、`project_id` 和 JSON 字符串 `metadata`。让浏览器生成包含 boundary 的请求头，不要手动设置 `Content-Type`。此接口没有分片恢复或创建幂等键。用户点击一次后禁用重复提交，连接中断先按项目和标题检查资料库。

```ts
import type { FeraeClient, operations, UploadEntry } from '@ferae/client'

type Receipt = operations['post_documents']['responses'][201]['content']['application/json']

export async function uploadSmall(
  client: FeraeClient, project_id: string, file: File, signal?: AbortSignal,
) {
  const { data: limits } = await client.api.GET('/api/v1/uploads/capabilities', { signal })
  if (!limits || !file.size || file.size > limits.legacy_max_file_bytes) {
    throw new Error('请检查文件大小和上传限制，较大文件可用分片上传')
  }
  const form = new FormData()
  form.append('project_id', project_id)
  form.append('metadata', JSON.stringify({ tags: ['待复核'] }))
  form.append('file', file, file.name)
  const response = await client.request('/api/v1/documents', {
    method: 'POST', body: form, signal,
  })
  return await response.json() as Receipt
}

type Saved = { id: string, revision_id: string, job_id?: string | null }

export async function readRevision(client: FeraeClient, saved: Saved, signal?: AbortSignal) {
  const { data } = await client.api.GET('/api/v1/documents/{id}', {
    params: { path: { id: saved.id } }, signal,
  })
  const revision = data?.revisions.find(r => r.id === saved.revision_id)
  if (!data || !revision) throw new Error('原修订不可用，不能自动跳到其他版本')
  return { document: data, revision, current: revision.id === data.current_revision_id }
}

export async function waitForParse(client: FeraeClient, saved: Saved, signal?: AbortSignal) {
  const job = saved.job_id ? await client.waitForJob(saved.job_id, { signal }) : null
  const latest = await readRevision(client, saved, signal)
  return { ...latest, job, ready: latest.revision.parse_status === 'ready' }
}

export function sampleFile() {
  return new File(['# 观测记录\n\nOrion sample A contains 24 observations.\n'],
    'orion.md', { type: 'text/markdown' })
}
```

依次调用 `const saved = await uploadSmall(client, project.id, sampleFile())` 和 `await waitForParse(client, saved)`。保存成功通常返回 `201`、`parse_status: 'queued'` 和 `job_id`。即使返回 `201` 也可能看到 `parse_status: 'failed'` 及空任务 ID，这时原件已经保存。先检查 `revision.error` 与 `document.can_reparse`，避免重复上传。

- 进度面板可用 `for await (const job of client.jobEvents(saved.job_id, { signal }))` 消费快照，先判定 `job_id` 存在。显示 `status`、`progress`，保留最新 `event_cursor`。断线先 `GET /jobs/{id}`，再用 `{ cursor, signal }` 恢复。参见[事件与流](events-and-streaming.md)。
- `waitForJob` 在 `succeeded`、`failed`、`cancelled` 或 `waiting_authorization` 返回。后者需要处理授权并继续跟踪。中止等待只会停止前端观察。明确取消用 `client.cancelJob(job_id)`，等待最终快照。若用户已切换到别的修订，标记旧修订的处理结果，不覆盖当前页。
- 目标修订仍未就绪且没有活跃解析任务时，有 `can_reparse` 的用户可提交 `POST /jobs`，请求体为 `{ kind: 'parse', document_id: saved.id, revision_id: saved.revision_id }`，用回执里的 `id` 观察新作业。先确认服务支持所需处理方式，失败时保留原件和错误。全文索引就绪后，语义索引仍需[另行准备](search.md)。

## 2. 分片上传、暂停与跨刷新恢复

只要最终结果可用 `await client.upload(file, { project_id }, { signal })`。需要进度、暂停或恢复按钮时，使用同一客户端上的 `client.uploads`。若使用浏览器独立包，按 [SDK 的 CSP 配置](sdk.md#页面和-worker-的-csp) 同时部署 `hash-worker.js`。`hash-wasm` 需要页面和 Worker 响应各自的 `script-src 'self' 'wasm-unsafe-eval'`，页面还要允许 `worker-src 'self'`。`digestFile` 直接在调用处计算，`client.upload` 对小于 1 MiB 的文件或无 Worker 的环境使用此路径，其他情况在模块 Worker 中计算。若已经 GET 上传配置和会话列表，却没有 POST 新会话，检查 `WASM_UNAVAILABLE`、Worker 地址、响应类型和 CSP，不要反复新建上传。

```ts
export function watchUploads(client: FeraeClient, render: (rows: UploadEntry[]) => void) {
  const update = () => render(client.uploads.snapshot().entries)
  const unsubscribe = client.uploads.subscribe(update)
  update()
  return unsubscribe
}

export async function startTransfer(
  client: FeraeClient, project_id: string, file: File, signal?: AbortSignal,
) {
  await client.uploads.initialize()
  const state = client.uploads.snapshot()
  if (state.error) throw new Error(state.error)
  return client.uploads.start(file, { project_id }, signal)
}

export async function finishTransfer(client: FeraeClient, key: string, signal?: AbortSignal) {
  const saved = await client.uploads.waitForResult(key, signal)
  return { saved, result: await waitForParse(client, saved, signal) }
}

export async function resumeTransfer(
  client: FeraeClient, uploadId: string, original: File, signal?: AbortSignal,
) {
  await client.uploads.initialize(true)
  const state = client.uploads.snapshot()
  if (state.error) throw new Error(state.error)
  const entry = state.entries.find(row => row.session?.id === uploadId)
  if (!entry) throw new Error('请按上传会话 ID 核对完成记录或过期状态')
  if (entry.stage === 'needs_file' || entry.stage === 'paused') {
    await client.uploads.resume(entry.key, original)
  }
  return finishTransfer(client, entry.key, signal)
}
```

1. 组件挂载时调用 `watchUploads`，保留返回的退订函数。初始化期间展示 `loading`，失败显示 `snapshot().error`，空队列可以选择文件。`startTransfer` 返回本地 `key`，随后调用 `finishTransfer`。本地 `checking` 会读取原文件计算摘要，`uploading` 期间按服务端确认值刷新字节数。会话创建后记住 `entry.session.id`，按服务、账号隔离保存。SDK 不持久化文件内容。
2. `client.uploads.pause(key)` 适用于 `checking` 或 `uploading`。此时等待者会收到 `AbortError`。中止 `waitForResult` 也会尝试暂停。继续时调用 `await client.uploads.resume(key)`，再创建新的等待。若尚未创建服务端会话就刷新了页面，只能重新选择文件开始。
3. 页面刷新后先恢复登录、调用 `initialize()`，按 `session.id` 找回服务端会话。`needs_file` 时让用户重选原文件，再调用 `resumeTransfer`。使用新快照的 `key`。大小或摘要不符时要求重新选择，不能用同名文件强行覆盖。`assembling` 由服务端继续执行，无需重复发送分块。
4. 用户明确放弃时调用 `await client.uploads.cancel(key)`，确认 `cancelled` 后可 `dismiss(key)` 移除显示。若服务端已保存，重新读取结果。已保存资料需走资料管理。组件卸载调用退订函数，退出账户时让客户端清理队列。
5. 会话从活动列表消失时按 `GET /uploads/{id}` 核对，或用 `GET /uploads?include_completed=true` 找近期记录。`completed` 读取 `result` 再查解析。`expired` 或确认终止才新建会话。`expires_at` 是具体截止时间，默认 `expires_after_hours=24`，暂停不保证延长有效期。

### 原生 HTTP 客户端的等价顺序

```mermaid
sequenceDiagram
  actor U as 用户
  participant C as 浏览器
  participant S as 服务端
  U->>C: 选择原文件
  C->>S: GET /uploads/capabilities
  C->>C: 按 chunk_bytes 计算整文件及各块 SHA-256
  C->>S: POST /uploads
  S-->>C: 201 会话 id、total_chunks、received_chunks
  loop 未确认的分块，编号从 0 开始
    C->>S: PUT /uploads/{id}/chunks/{index}
    S-->>C: 200 received_bytes 和已收到的编号
  end
  C->>S: POST /uploads/{id}/complete
  S-->>C: 202 合并中，或 200 已完成
  C->>S: GET /uploads/{id}
  S-->>C: completed 和 result，或失败详情
  C->>S: 跟踪 result.job_id 并读取目标修订
```

创建会话传 `filename`、正整数 `byte_size`、整文件小写十六进制 `sha256` 和可选 `project_id`。同一创建请求重试时复用 `Idempotency-Key`。旧资料上传新修订传 `document_id`，不能同时指定 `project_id`。分片请求使用 `application/octet-stream` 的原始字节和 `X-Chunk-SHA256`，最后一块允许较短，不能额外压缩。断线后查询 `received_chunks`，按会话自己的 `chunk_bytes` 补齐缺块。只在 `status=uploading` 时写。放弃会话用 `DELETE /uploads/{id}`。

| 响应 | 客户端处理 |
| --- | --- |
| `413 FILE_TOO_LARGE`、`415 UNSUPPORTED_FORMAT` | 核对当前实例上限和实际格式。普通上传超限且仍在分片上限内时可改为分片 |
| `409 UPLOAD_INCOMPLETE`、`CHUNK_BUSY`、`CHUNK_LEASE_LOST` | 重读会话并补缺，避免多个窗口同时写同一个块 |
| `409 CHUNK_CONFLICT`、`422 CHUNK_HASH_MISMATCH` | 按原始字节重新计算，校验文件和分块边界，不覆盖已有不同内容 |
| `410 UPLOAD_EXPIRED`、`429 UPLOAD_LIMIT` 或 `UPLOAD_BUSY` | 过期后重新创建。限流时遵守 `Retry-After`，释放不用的会话，减少并发 |
| `507 UPLOAD_STORAGE_BUDGET`、`UPLOAD_STORAGE_FULL` | 暂停新上传，等临时空间释放或联系管理员，恢复前重查状态 |
| `status=failed` | 查看 `error.code`、`error.message`。合并可能因授权被撤销、`REVISION_CONFLICT` 或整体校验失败而终止。先刷新目标资料和权限 |

## 3. 多文件批次

一次选择 1–1000 个文件。批次清单保存在服务端，文件对象仍然只在浏览器内存。`start` 返回批次 ID 后即可切到后台进度页。以下函数分别绑定“开始导入”和“刷新”，刷新时不要再次调用 `start`。

```ts
export async function importFiles(client: FeraeClient, projectId: string, files: File[]) {
  await client.imports.initialize()
  const { error } = client.imports.snapshot()
  if (error) throw new Error(error)
  return client.imports.start(files, projectId)
}

export async function readBatch(client: FeraeClient, id: string) {
  await client.imports.refresh()
  const state = client.imports.snapshot()
  if (state.error) throw new Error(state.error)
  const batch = state.batches.find(row => row.id === id)
  if (!batch) throw new Error('请加载更早的批次或按批次 ID 查询')
  return {
    batch,
    saved: batch.items.filter(item => item.saved).length,
    ready: batch.items.filter(item => item.stage === 'ready').length,
  }
}
```

- `POST /import-batches` 需要 `Idempotency-Key`，请求含 `project_id` 和按原顺序排列的 `items: [{ filename, byte_size }]`。SDK 自动生成键，在同一次调用的网络重试中复用。`201` 返回 `id`、`total`、`items`。`ordinal` 从 0 开始，`item.id` 给后续操作使用。不要按文件名合并同名条目。
- 用 `client.imports.subscribe` 观察队列，另在任务变化或用户刷新时重新读取批次。`GET /import-batches` 和 `GET /import-batches/{id}` 支持 `offset`、`limit`。列表 `hasMore` 为真时可 `await client.imports.loadMore()`。单个条目保存后用 `document_id`、`revision_id`、`job_id` 继续。`saved` 表示已保存原件，`stage=ready` 表示索引可用。`batch.status` 只有 `active` 与 `cancelled`，不能等待名为 `completed` 的批次状态。
- 暂停、继续用 `client.imports.pause(id)`、`await client.imports.resume(id)`。刷新后逐个调用 `await client.imports.selectFile(id, item.id, file)` 重新关联未完成的文件。`stage=error` 先检查 `item.error`，可恢复时使用 `await client.imports.retry(id, item.id)`。原件已保存时优先恢复解析，记录新的 `job_id`。`unavailable` 时清除旧预览，不展示失效来源。
- `await client.imports.cancel(id)` 请求终止未完成上传和相关活跃作业，保留已保存资料。作业可能仍在结束中，重查后确认。已取消批次不能重试，必要时只为未保存项创建新批次。

## 4. 列表、更新与下载

`GET /documents?project_id=…&status=active&limit=20&offset=0` 返回 `items` 和 `total`。筛选有 `q`（标题）、`author`、`tag`、`year_from`、`year_to`、`format`、`status` 和 `include_archived`。默认每页 100，最大 200。切换条件时重置偏移并取消旧请求。列表按更新时间变化，写入后刷新首页并按 `id` 去重。`byte_size` 在资料和修订中是十进制字符串，在上传会话中是整数。

- `GET /documents/{id}` 的 `revisions` 给出每个修订的 `id`、`hash`、`filename`、`mime`、`parse_status` 等。`current_revision_id` 是当前选择，`version` 是资料记录的并发控制号。读取历史内容必须显式传该修订 ID。
- 资料所有者且非工作区只读用户可写。`PATCH /documents/{id}` 传 `version` 和要改的 `title`、`status`、`metadata`（`authors`、`year`、`tags`）。`409 VERSION_CONFLICT` 时重新获取详情并合并。`POST /documents/{id}/revisions` 用同格式的 multipart `file`，或 `await client.upload(file, { document_id: id })`。格式不同返回 `400 FORMAT_MISMATCH`。新修订不会把旧位置、摘录、引用迁移到新文本。
- 保存前再次核对 `current_revision_id`，传输期间的并发修订可能产生 `409 REVISION_CONFLICT`。用户编辑源码时可使用[带基准修订的保存接口](reading.md)。归档用 `status: 'archived'`，从项目移除用[解除关联](projects.md)。`DELETE /documents/{id}` 会删除资料和修订，先取得明确确认。
- `GET` 或 `HEAD /documents/{id}/file?revision_id=…` 返回原始文件信息。大文件先查 `ETag`、`Content-Length`、`Accept-Ranges`，按单段 `Range: bytes=0-65535` 请求。`206` 按 `Content-Range` 拼接，`If-Range` 未匹配而返回 `200` 时丢弃旧片段。无范围请求可用 `If-None-Match` 得到 `304`。`416` 重新核对长度。数据缓存必须按账号、资料和修订隔离。

**验收办法**　先用上面的 Markdown 验证 `ready` 和原文，再选一个略大于 `chunk_bytes` 的文件，在服务器收到首块后暂停、刷新并重选原件，确认只补发缺块。下载原件逐字节比较，核对同一目录下只有预期的资料。最后用两份小文件测试批次，确认两项各有自己的修订、解析状态和原文。

[接口目录](../api/operations.md) · [字段字典](../api/fields.md) · [请求示例](../api/requests.md) · [错误恢复](errors.md)
