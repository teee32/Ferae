# 从一条引用问答到持续研究会话

[前端指南](README.md) · [模型与授权](vault-and-credentials.md) · [原文回跳](search.md) · [事件说明](events-and-streaming.md)

使用[可选的长期记忆](memory.md)可为每次请求选择 Agent、指定版本或临时关闭。原有客户端继续省略 `memory`，使用本人已确认的设置。问答完成后用 `client.memory.uses('conversation', id)` 读取实际采用回执。

下文路径相对于主服务 `/api/v1`。先在项目中上传并解析一份资料，确认全文搜索可命中，再检查聊天模型的服务端执行授权。第一次接入可以使用[本地协议夹具](quick-start.md)。它能验证请求、进度和引用往返，无法评估真实模型的知识或推理质量。

| 用户想做什么 | 选择的入口 | 如何恢复 |
| --- | --- | --- |
| 围绕可见资料提一个问题 | `POST /conversations` 一次返回，或 `POST /conversations/stream` 返回 SSE | `GET /conversations?project_id=…`，读取个人最近记录 |
| 保存上下文、默认模型、输入草稿、压缩旧对话 | `POST /threads` 后 `POST /threads/{id}/messages` | 轮询 `GET /threads/{id}`，按 `sequence` 和 `request_key` 合并 |
| 对指定文档修订做摘要、翻译、查词或选区解释 | `POST /documents/{id}/analyze` | 根据 Job ID 读进度，按原修订读 `/documents/{id}/analyses` |
| 固定项目、资料修订、工具及预算并展示多步证据 | [研究作业和 Agent](agents.md) | 按 Job 或组 ID 恢复，另取工具步骤和产物 |

## 单次流式提问

从 `client.capabilities({projectId})` 中选择 `account.providers` 的 `purpose=chat` 项。向用户显示提供商、模型、会发送哪些资料以及授权范围。`execution=grant_required` 时先走[明确授权](vault-and-credentials.md)，拒绝就停下。严格模式仅允许设备端解密和直连，无法让服务端代为检索后调用模型。`endpoint_blocked` 要核查部署策略。

以下 TypeScript 可按顺序放进同一个 ES 模块。输入来自登录、项目选择、文档列表与模型选择。示例限定一份资料并明确使用全文检索，避免隐式要求向量服务。问题建议直接采用示例资料的 `What affects gas turbine efficiency?`。

```ts
import type { FeraeClient } from '@ferae/client'

type Selection = {
  projectId: string, documentId: string, providerId: string, providerRevision: string
}

async function questionBody(client: FeraeClient, pick: Selection, question: string, signal: AbortSignal) {
  const { projectId, providerId, providerRevision, documentId } = pick
  const { account } = await client.capabilities({ projectId, signal })
  const selected = account?.providers.find(p =>
    p.id === providerId && p.revision_id === providerRevision && p.purpose === 'chat')
  if (!selected || selected.execution !== 'authorized') {
    throw new Error('请重新核对模型版本、服务来源和执行许可')
  }
  const text = question.trim()
  if (!text || text.length > 1000) throw new Error('单次提问长度应为 1 到 1000')
  return {
    question: text, project_id: projectId, document_ids: [documentId],
    provider_id: providerId, retrieval_mode: 'fulltext' as const,
  }
}

export async function ask(
  client: FeraeClient, pick: Selection, question: string,
  onProgress: (stage: string) => void, signal: AbortSignal,
) {
  const body = await questionBody(client, pick, question, signal)
  for await (const frame of client.conversation(body, { signal })) {
    if (frame.type === 'progress') onProgress(frame.data.stage)
    if (frame.type === 'complete') return frame.data
  }
  throw new Error('没有收到最终回答，请先查历史')
}

export async function recent(client: FeraeClient, projectId: string, signal: AbortSignal) {
  const { data } = await client.api.GET('/api/v1/conversations', {
    params: { query: { project_id: projectId } }, signal, cache: 'no-store',
  })
  return data?.items ?? []
}
```

1. `questionBody` 在用户确认后复查模型修订。普通问答接收配置 ID 和文档 ID，服务器从目前可用的版本检索。它不接收任意旧 `revision_id`。若要服务端强制匹配指定资料和提供方修订，使用 `project.research` 的 `revision_id`、`expected_provider_revision_id`。
2. 接口默认 `retrieval_mode=hybrid`。指定混合检索时检查可用 embedding 提供方、授权及语义索引，并传 `embedding_provider_id`。[检索教程](search.md)解释检索范围和索引状态。不要把空文档集合当作“禁止检索”，要限制范围时明确传入非空的可见 ID。
3. `retrieving`、`generating`、`validating` 是阶段提示。只有 `complete` 才有回答，含 `id`、`answer`、`citations` 和可能的 `usage`。无流需求时用同一请求体执行 `client.api.POST('/api/v1/conversations', {body, signal})`。两者只选一种，流中断后先读历史，避免重复收费。
4. 将引用作为独立证据展示。`citation.id` 可能是回答中的序号，回跳要用 `document_id`、`revision_id`、`source_block_id`、`locator` 和 `quote`。[followEvidence](search.md#2-根据来源打开正确的对象)展示校验。模型生成的文本不能当作原文。
5. 返回 `409 insufficient_evidence` 先检查范围和原文。输入变化或失权时停止输出并重新选择。`GET /conversations` 返回仍可见的最近至多 50 个记录，按时间倒序。历史可能不带用量。资料取消共享、引用失效或权限变化时原回答可能不再可见。

## 多轮会话与独立草稿

```mermaid
sequenceDiagram
    participant C as 客户端
    participant F as Ferae
    participant M as 获准的模型
    C->>F: POST threads，指定项目
    F-->>C: 会话 id、version、draft_version
    C->>F: PUT draft，带 draft_version
    F-->>C: 新的 draft_version
    C->>F: POST messages，带 Idempotency-Key
    F-->>C: 202，助手消息 id 和 sequence
    F->>M: 检索、核对许可并发起请求
    C->>F: GET threads/{id}
    F-->>C: running
    M-->>F: 回答与引用
    F->>F: 验证引用、来源和当前访问
    C->>F: GET threads/{id}
    F-->>C: 消息终态、引用及上下文
```

第一次调用 `beginThread` 后立即保存返回的会话 ID。用户点击发送时生成一次 `crypto.randomUUID()` 作为键，在发请求前记录它与本轮输入的关系。继续会话无需重新创建。以下代码复用上面的选择，接收用户已确认的同一份输入。

```ts
export async function beginThread(client: FeraeClient, projectId: string, title: string) {
  return client.project(projectId).newThread(title)
}

export async function saveDraft(
  client: FeraeClient, thread: { id: string, draft_version: number },
  draft: string, signal: AbortSignal,
) {
  const { data } = await client.api.PUT('/api/v1/threads/{id}/draft', {
    params: { path: { id: thread.id } },
    body: { draft, draft_version: thread.draft_version }, signal,
  })
  if (!data) throw new Error('草稿没有写入回执')
  return data
}

export async function sendTurn(
  client: FeraeClient, pick: Selection, threadId: string,
  question: string, key: string, signal: AbortSignal,
) {
  const project = client.project(pick.projectId, signal)
  const { project_id, ...body } = await questionBody(client, pick, question, signal)
  const receipt = await project.sendMessage(threadId, { ...body, query_mode: 'question' }, key)
  return { projectId: project_id, threadId, messageId: receipt.id, key }
}

export async function refreshTurn(
  client: FeraeClient,
  turn: Awaited<ReturnType<typeof sendTurn>>,
  signal: AbortSignal,
) {
  const project = client.project(turn.projectId, signal)
  const page = await project.thread(turn.threadId)
  const message = page.messages.find(m => m.id === turn.messageId)
  return { page, message }
}
```

- `client.project(id).newThread(title)` 返回会话。用 `GET /threads?project_id=…` 找回已有列表。`PATCH /threads/{id}` 用 `version` 修改标题、默认模型、资料范围或压缩设置。`PUT /threads/{id}/draft` 用单独的 `draft_version`。成功后替换为返回值，`draft_conflict` 或 `version_conflict` 时保留本地输入并给出对照。
- 单次示例限制 1000，多轮接口本身允许去除首尾空白后 1–12000 个 UTF-16 代码单元，草稿最多 30000。相同请求键和内容重试返回原消息。换内容复用键会得到 `409 idempotency_conflict`。同一会话同时只运行一个请求，`thread_busy` 先查当前消息。本人同时运行数达到限制会返回 `429`。
- `refreshTurn` 每次只读一次。处于 `running` 时以约 1–3 秒间隔继续读，切到后台降频。较旧的消息可以用 `GET /threads/{id}?limit=100&before_sequence=…` 请求，传入已加载的最小序号，`limit` 范围 1–200，按 `has_more` 停止。未在首页看到消息不能推断已失败。
- `succeeded` 时检查引用。`failed` 看 `error_code`。用户要求取消时调用 `project.cancelMessage(threadId, messageId)`，再核对 `cancelled` 或实际结果。`interrupted` 表示服务中断，先读回记录，用户确认后用新键发起新一轮。`stale` 需要提示来源有变化，`unavailable` 时清空旧内容。
- `context.estimated_tokens` 是估计，不能计算实际账单。`context_window`、`max_output_tokens`、`percent` 或用量可能未知。手动压缩通过 `POST /threads/{id}/compact`，发送空对象和新幂等键。至少三轮完整问答，保留最近两轮与原消息。读取 `checkpoints`，摘要用于上下文且不代替来源。自动压缩的 `compact_threshold` 为 1–99 的百分比。

### 用 SDK 管理草稿、冲突和响应丢失

需要同时处理输入、轮询和账号切换时，可使用 `protocol.ThreadStore`。在登录成功、确认项目并取得会话编号后，为每条打开的会话创建独立实例。传入 `client.bindSession(signal)`，每个请求都会绑定到此刻的登录状态。先读取详情，核对项目和会话身份后才能写入。

```ts
import { protocol } from '@ferae/client'

export async function openThread(
  client: FeraeClient, projectId: string, threadId: string, signal: AbortSignal,
  render: (snapshot: protocol.ThreadSnapshot) => void,
) {
  const store = new protocol.ThreadStore(client.bindSession(signal), projectId, threadId)
  const unsubscribe = store.subscribe(() => render(store.snapshot()))
  if (!await store.load()) {
    const error = store.snapshot().error
    store.close()
    throw new Error(error ?? '会话已关闭')
  }
  return {
    snapshot: store.snapshot,
    edit: (draft: string) => store.editDraft(draft),
    refresh: () => store.load(),
    earlier: () => store.loadEarlier(),
    choose: (choice: 'local' | 'server') => store.resolveDraft(choice),
    send: (confirmed: protocol.MessageInput) => store.send(confirmed),
    replay: () => store.retryPending(),
    askAgain: (messageId: string) => store.retry(messageId),
    compact: () => store.compact(),
    cancel: (messageId: string) => store.cancel(messageId),
    close() { unsubscribe(); store.close() },
  }
}
```

- 输入时调用 `edit`。停止输入 650 毫秒后自动保存草稿，离开前可另行等待 `store.saveDraft()`。发现 `conflict` 时，同时显示 `draft` 和 `conflict.draft`。让用户选择 `local` 或 `server`。选择本地会用最新的草稿版本提交。修改标题、默认模型等设置时可调用 `store.settings({ title })`。
- 只有用户确认了问题、文档范围和模型后才调用 `send`。返回 `true` 表示已收到提交回执，生成结果仍须查询。调用方决定刷新频率。每次 `refresh` 只读取状态，按需重新核对已展开的历史。过期来源、访问受限的内容和已删除的记录应以新快照为准，禁止沿用界面里的旧正文。
- 收到不确定的网络结果时查看 `snapshot().pending`。先刷新并核对 `request_key`。若仍未查到且用户明确要求重试，才调用 `replay`，复用原始键和请求体。手动压缩同样适用。自动保存、轮询与重新连接都不会发起新的计费请求。收到 `thread_refresh_required` 时先刷新，避免重发上一个失败话轮。
- `askAgain` 用于最后一个已失败、已取消或已中断的普通话轮。它读取紧邻的可见问题，使用**当前**会话设置和新的请求键，可能再次计费。用户要沿用先前临时指定的模型或文档时，应先核对完整参数再用 `send`。手动重发不清空正在编辑的草稿。
- 关闭视图时先处理尚未保存的输入，再调用 `close`。终止信号、退出登录、登录身份变化、401、403、404 或项目与回执不匹配会关闭实例并清空其内存。应用也要清掉自己保存的快照，恢复权限后重新创建实例。关闭页面不会取消服务器已接收的请求。跨页面重载时需凭会话编号和已记录的请求键重新查回状态，SDK 不会持久保存问题、草稿或重试请求。

## 固定一版资料进行分析

```ts
export async function summarize(
  client: FeraeClient, pick: Selection, revisionId: string, key: string, signal: AbortSignal,
) {
  const path = { id: pick.documentId }
  const { data: submitted } = await client.api.POST('/api/v1/documents/{id}/analyze', {
    params: { path, header: { 'idempotency-key': key } },
    body: {
      kind: 'summary', scope: 'document', revision_id: revisionId,
      project_id: pick.projectId, provider_id: pick.providerId,
    }, signal,
  })
  if (!submitted) throw new Error('没有收到分析任务')
  const job = await client.waitForJob(submitted.id, { signal })
  if (job.status !== 'succeeded') return { job }
  const { data } = await client.api.GET('/api/v1/documents/{id}/analyses', {
    params: { path, query: { revision_id: revisionId } }, signal,
  })
  return { job, visibleAnalyses: data?.items ?? [] }
}
```

提交前确认目标修订来自用户选择，核对模型和可见范围。实际页面应收到 `submitted.id` 就保存，刷新时只恢复监控。用分析的 `job_id` 对应本次作业，`stale` 表示索引已变化，不能把旧结果归到最新修订。查词和选区分析要先[解析选区](reading.md)，不把任意剪贴板文本当作已验证原文。

**验收**　在本机做一次未经授权的提问、一次拒绝授权和一次明确临时授权后的成功请求。核对原文后撤权、刷新，确认历史仍可查；再撤销测试成员的来源权限，确认该成员不能继续读回。测试会话时增加两窗口草稿冲突、相同键重试与执行中取消。
