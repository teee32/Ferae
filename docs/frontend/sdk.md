# 用 TypeScript 接入 Ferae

[可选的个人记忆模块](memory.md)使用 `client.memory`，已有的项目工作流记忆继续通过 `client.project(id).memory` 管理。

需要一个可访问的 Ferae 服务、已允许的前端 origin、正常账号或一次性注册凭据，以及 `ferae-client-1.0.1.tgz`。SDK 适用于现代浏览器，支持无框架应用。发行物与独立构建步骤见 [SDK 说明](../sdk/README.md)，HTTP 字段与所有操作见 [OpenAPI](../openapi.json)。

在自己的应用安装 `npm install ./ferae-client-1.0.1.tgz`。首次接入可先阅读[浏览器认证和会话](authentication.md)与[保险箱和模型授权](vault-and-credentials.md)。如需托管插件界面，另见[可选插件前端宿主](extension-host.md)。下列 TypeScript 片段可顺序放在同一 ES 模块中。按钮、表单和工程状态由应用提供，示例将写操作封装为函数，供用户主动触发。

## 页面和 Worker 的 CSP

`hash-wasm` 随静态包提供。文件的分块与整件 SHA-256 校验、密码解锁使用的 Argon2id 都需要 WebAssembly。无打包器时从 `dist` 同时部署 `browser.js`、`hash-worker.js` 和 `THIRD_PARTY_NOTICES.txt`，Worker 由模块相对地址加载。用打包器时也要确认产出的模块 Worker 从页面同源地址以 JavaScript MIME 类型返回。

下面是带独立 API 的本地开发页响应头，按实际 API origin 调整。将相应指令合入站点既有策略，脚本使用本地外部模块。

```http
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' http://localhost:4333
```

`hash-worker.js` 有独立的响应策略。其响应头也要允许编译 Wasm，仅页面放行无法改变 Worker 策略。Worker 只执行本地校验，示例如下。

```http
Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'
```

同源部署可在页面仅用 `connect-src 'self'`。Strict 直连时按用户选择单独评估并允许特定提供方。不要开放通配符、`unsafe-eval` 或关闭 CSP。多条策略会同时生效，检查代理和应用两处。`WasmUnavailableError`（`code = 'WASM_UNAVAILABLE'`）表示本地编译失败。检查浏览器支持、控制台 CSP 报告和两份响应头，修复后重新加载应用。若部署方禁止 Wasm，可实现[公开上传协议](uploads.md)，仍需按规定分块并核对所有摘要。不能降级密码派生或把密码交给服务器处理。

## 1. 连接、确认能力和恢复会话

```ts
import { ApiError, DomainError, createFeraeClient, protocol } from '@ferae/client'
import type { components, Job, ProviderRevision } from '@ferae/client'

const lifetime = new AbortController()
const client = createFeraeClient({ signal: lifetime.signal })

async function connect() {
  const info = await client.capabilities()
  if (info.product !== 'Ferae' || !info.api_versions?.includes('v1')) {
    throw new Error('需要 Ferae API v1')
  }
  const { user } = await client.auth.me()
  return { version: info.version, capabilities: info, user }
}
```

同源服务默认使用页面 origin。分开部署时使用 `createFeraeClient({ baseUrl: 'https://api.example.org', credentials: 'include' })`。`baseUrl` 只接受协议、主机和可选端口。默认模式会拒绝跨源请求。客户端不能自行绕过浏览器 CORS、SameSite 或 WebAuthn 限制。

- 推荐让同一站点反向代理 `/api/v1`。跨源时后端要在 `FERAE_CLIENT_ORIGINS` 中明确允许应用的完整 origin。客户端与服务端使用同一协议，应用主机须满足服务端 Passkey RP ID 限制。仅在 localhost 开发或受信任 HTTPS 环境中调用 WebAuthn。浏览器会自动发送 Origin、处理 Cookie 和必要的预检。
- 匿名可读服务能力。登录后可用 `client.capabilities({ projectId })`，或在能力路径加 `?project_id=<项目 UUID>`，按项目权限显示操作。服务支持某功能不代表用户获准操作。不要把未知能力、空字段或 403 作为默认开启的依据。
- 每次刷新先运行 `connect()`。`user === null` 时显示注册或登录按钮。不要保存完整身份响应、Cookie、CSRF 值或任何密钥。请将 UI 缓存按服务、用户、工作区与项目隔离，切换身份时清除旧视图和订阅。

## 2. Passkey 和用户点击

```ts
function initializeOwner(name: string, bootstrap_token: string) {
  return client.auth.register({ name, bootstrap_token })
}

function join(name: string, invitation_token: string) {
  return client.auth.register({ name, invitation_token })
}

function signIn(signal?: AbortSignal) {
  return client.auth.login(signal)
}

async function createProject(title: string) {
  const { data } = await client.api.POST('/api/v1/projects', { body: { title } })
  if (!data) throw new Error('未收到项目')
  return data
}
```

初始化只使用一次 `bootstrap_token`，后续注册使用邀请。将认证函数绑定到用户动作，避免并发唤起多个系统认证弹窗。`auth.addPasskey(name)` 绑定额外通行密钥，`auth.recover(recoveryToken)` 使用账号恢复令牌创建新凭证。账号恢复不会打开旧保险箱。`auth.logout()` 退出当前服务器会话，`auth.logout({ all: true })` 请求退出全部会话。请求失败时本地仍会清理，服务器退出结果需重新确认。

HTTP 的 `client.api.GET/POST/PUT/...` 接收 OpenAPI 模板路径、`params`、`body` 和 `signal`，成功读取 `data`。需要原始 Response、二进制、流、304 或自定义请求头时使用 `client.request`。SDK 根据 HttpOnly Cookie 建立会话，用内存中的 CSRF 值绑定后续请求，包括文件读取。自定义 `fetch` 的签名为 `(request: Request) => Promise<Response>`，应保留请求的目标、凭据和中止信号。Node 客户端需要自行维护正式认证流程对应的 Cookie 容器。

## 3. 分片上传、查询任务和下载原文

```ts
async function importDocument(project_id: string, file: File, signal: AbortSignal) {
  const saved = await client.upload(file, { project_id }, { signal })
  const job = saved.job_id ? await client.waitForJob(saved.job_id, { signal }) : null
  return { saved, job }
}

async function blocks(id: string, revision_id: string, offset = 0) {
  const { data } = await client.api.GET('/api/v1/documents/{id}/blocks', {
    params: { path: { id }, query: { revision_id, offset, limit: 50 } }
  })
  if (!data || data.revision_id !== revision_id) throw new Error('原文修订不匹配')
  return data
}

async function downloadDocument(id: string, revision_id: string, signal: AbortSignal) {
  const path = '/api/v1/documents/' + encodeURIComponent(id) +
    '/file?' + new URLSearchParams({ revision_id })
  const response = await client.request(path, { signal })
  return response.blob()
}
```

上传结果的 `id` 是文档 ID，`revision_id` 是本次修订。入库、解析和检索就绪是不同状态。`waitForJob` 返回 `succeeded`、`failed`、`cancelled` 或 `waiting_authorization`，调用者必须检查。等待授权时先向用户展示请求，授权后重新订阅。上传中断后按现有会话恢复，避免另建同一文件的上传。

| 场景 | 操作 |
| --- | --- |
| 需要进度与暂停 | 先 `client.uploads.subscribe(listener)`，在回调读取 `client.uploads.snapshot().entries`。`await client.uploads.start(file, { project_id })` 返回队列 key。`checkedBytes` 表示散列进度，`receivedBytes` 表示服务器已接收 |
| 继续或删除 | `pause(key)`、`await resume(key, file)`、`await waitForResult(key, signal)` 作用于 `client.uploads`。`cancel(key)` 请求放弃服务器上传，`dismiss(key)` 只移除已结束的记录。结束观察时调用订阅返回的清理函数 |
| 浏览器刷新 | 先 `auth.me()` 再 `uploads.initialize()`。根据最新快照显示 `needs_file` 项，用户重新选择源文件后用快照中的 key 恢复。SDK 校验文件散列，不持久保存文件内容 |
| 批量导入 | `await client.imports.start(files, projectId)` 创建清单。通过 `initialize()`、`refresh()`、`snapshot()` 和 `selectFile(batchId, itemId, file)` 恢复批次。逐项检查文档解析状态 |
| 文件范围读取 | `client.request(path, { headers: { Range: 'bytes=0-4095' } })`，检查 206、Content-Range 和 ETag。处理大文件时直接消费 `response.body`。需要自行分段的 PDF 阅读器可使用 `client.fileHeaders(path)`，严格限定同一受信服务和固定修订 URL，并阻止重定向 |

首次读取文件列表可用 `client.api.GET('/api/v1/documents')`。读取块时根据 `has_more` 继续分页，始终使用同一个修订。只有找到支持内容的原文块时才展示为证据。

## 4. 标注、检索和阅读位置

```ts
async function note(block: components['schemas']['SourceBlock'], note: string) {
  return client.api.POST('/api/v1/documents/{id}/annotations', {
    params: { path: { id: block.document_id } },
    body: {
      revision_id: block.revision_id, kind: 'note', note,
      locator: { ...block.locator, source_block_id: block.id }
    }
  })
}

// 阅读协议工具使用相对于 /api/v1 的路径。
const json = async (path: string, init?: RequestInit) =>
  (await client.request('/api/v1' + path, init)).json()

async function find(id: string, query: string, signal: AbortSignal) {
  const hits = await protocol.searchDocument(id, {
    query, searchMode: 'fulltext', queryMode: 'keywords'
  }, signal, json)
  return hits.items.map(hit => ({ hit, locator: protocol.hitLocator(hit) }))
}

async function openPosition(id: string) {
  const path = '/documents/' + encodeURIComponent(id) + '/position'
  const position = new protocol.PositionController({
    preview: false, history: true,
    request: init => json(path, init),
    schedule(run, delay) {
      const timer = setTimeout(run, delay)
      return () => clearTimeout(timer)
    }
  })
  const current = await json(path)
  position.restore(current)
  return { current, position }
}
```

阅读定位使用原生 locator。PDF 页与矩形、EPUB CFI、文本范围、源文件路径均应原样保留。先检查命中或引用的文档、源修订和块，再应用 `protocol.citationLocator` 或 `protocol.hitLocator`。编译产物修订可能与索引修订不同。不能将旧证据自动移动到新版同名文档。

位置控制器按文档创建。在 `position.connect(onState, onError)` 中显示冲突，读取初始 `current` 后恢复到上次位置。用户移动才调用 `position.enqueue({ revision_id, locator, progress })`，进度取 0 至 1，允许回读。切换文档前 `await position.flush()` 并检查布尔结果。并发冲突时让用户选择 `position.resolve('remote', null)` 或 `position.resolve('local', localPosition)`。返回 `'changed'` 时再次核对。卸载时调用 `connect` 返回的清理函数。只读预览使用 `preview: true`。

标注编辑、删除和其他版本化操作需提交读取时的版本。遇到 409 时重新读取，保留用户草稿并展示双方内容。不要套用最新版本自动覆盖。删除墓碑用于避免已删除记录复现。

## 5. 保险箱和模型权限

```ts
async function newVault(name: string, password: string) {
  return client.credentials.createVault({
    name, scope: 'personal', primary: { kind: 'password', password }
  })
}

async function saveChatProvider(vault_id: string, base_url: string, model: string, key: string) {
  return client.credentials.createProvider({
    vault_id, name: model, scope: 'personal', protocol: 'openai',
    base_url, model, purpose: 'chat'
  }, key)
}

function allowOneJobAfterConfirmation(profile: ProviderRevision, job_id: string) {
  return client.credentials.grant(profile, { mode: 'temporary', job_id })
}
```

- 创建保险箱后仅向所有者一次性展示返回的 `recovery`，要求离线妥善保管。密码至少 12 个字符。也可在支持 PRF 的设备使用 `primary: { kind: 'passkey', credential_id }`。从 `client.api.GET('/api/v1/auth/passkeys')` 读取已绑定的 `credential_id`，管理路径使用 `id`，当前两字段值相同，均按原始字符串保留。
- 登录后另行调用 `client.credentials.unlock(vaultId, method)`。`method` 可以是 `{ kind: 'password', password }`、`{ kind: 'passkey', credential_id }`、`{ kind: 'recovery', recovery }`，或成员解密身份。存在多个匹配信封时指定 `envelope_id`。PRF 解锁要求用户验证，PRF 结果保持在客户端。`credentials.lock()` 清理内存解锁状态。
- 保存提供方只提交密文。Strict 模式下 `client.credentials.directChat(profile, question)` 从浏览器直连指定模型服务，不携带应用 Cookie。模型服务拒绝 CORS 时给出失败提示，不能自动改成服务端授权。
- 账号恢复后先用独立备用方式解锁，再用 `credentials.addUnlockMethod` 绑定新凭证。成员首次发布加密身份用 `createIdentity`，管理者核验指纹后用 `shareVault`，成员用 `unlockShared`。更新模型调用 `updateProvider` 并提供新输入的密钥。详见[完整授予、撤销和共享流程](vault-and-credentials.md)。
- 后端任务需要明确的服务端执行许可。先显示服务地址、模型、用途、提供方修订、作用域和期限。仅在用户主动确认后调用 `grant`，此时会经 HTTPS 将可用凭据交给 Ferae。Temporary 仅在服务内存保留，可限定过期时间或任务。`{ mode: 'full' }` 会在服务端加密保存可用副本，直至撤销，不能当成默认选项。`await client.credentials.revoke(grantId)` 撤销执行许可，锁定本地保险箱不会撤销服务器授权。
- 不把任何真实凭据放入 Vite 环境变量、URL、日志、应用缓存、任务体或自定义错误。`profile` 需携带给用户查看且经确认的 `id`、`revision_id` 和 `vault_id`，版本变化时应重新核对。

## 6. 流式对话、长任务和取消

```ts
async function ask(project_id: string, provider_id: string, question: string, signal: AbortSignal) {
  for await (const event of client.conversation({ project_id, provider_id, question }, { signal })) {
    if (event.type === 'complete') return event.data
    // event.data.stage 可用于更新进度
  }
  throw new Error('对话中断')
}

async function watchJob(id: string, apply: (job: Job) => Promise<void>,
                        saveCursor: (cursor: string) => void, signal: AbortSignal, cursor?: string) {
  for await (const job of client.jobEvents(id, { cursor, signal })) {
    await apply(job)
    if (job.event_cursor) saveCursor(job.event_cursor)
    if (job.status === 'waiting_authorization') return
  }
}
```

对话的 `progress` 表示处理阶段，`complete` 才包含答案与引用。没有逐 token 输出保证。流式错误或断线不自动重发 POST。执行读取订阅时区分 `jobEvents(jobId)` 和 `runEvents(runId)`，只在成功应用事件后保存其字符串游标。游标可能超过 JavaScript 安全整数范围。重连时将它原样传给 `cursor`，SDK 设置 Last-Event-ID。快照流可能省略中间状态，需要完整记录时使用历史接口。

`AbortController.abort()` 只停止本地订阅或请求。服务器任务使用 `await client.cancelJob(id)` 请求取消，再用 `waitForJob` 或 GET 读取实际结果，取消回执可能仍为 `running`。需要暂停上传或删除上传时使用第 3 节的对应操作。

## 7. 项目、Agent、Workflow 和产物

```ts
async function requestStatistics(projectId: string, versionId: string) {
  const project = client.project(projectId)
  const { tools } = await project.agents.options()
  const tool = tools.find(t => t.tool === 'csv.stats' && !t.installation_id)
  if (!tool) throw new Error('该项目没有可用的内置统计工具')
  return project.approvals.request({
    agent: { kind: 'builtin' }, tool: tool.tool, version: tool.version,
    environment: tool.environment, kind: tool.output_kind, input_version_ids: [versionId]
  })
}

async function startApprovedStatistics(projectId: string, versionId: string,
                                       approvalId: string, idempotencyKey: string) {
  const project = client.project(projectId)
  const { items } = await project.approvals.list({ id: approvalId })
  if (items.find(r => r.id === approvalId)?.status !== 'approved') {
    throw new Error('需要有效的执行审批')
  }
  return project.agents.start({
    goal: '统计数据',
    tasks: [{
      key: 'stats', kind: 'tool', goal: '统计数据', tool: 'csv.stats',
      input_version_ids: [versionId], approval_id: approvalId
    }]
  }, idempotencyKey)
}

async function inspectWorkflow(projectId: string, jobId: string) {
  const { workflows } = client.project(projectId)
  const { job } = await workflows.status(jobId)
  return { job, review: workflows.pendingApproval(job) }
}

async function latestArtifact(projectId: string, artifactId: string) {
  const project = client.project(projectId)
  const version = await project.head(artifactId)
  return { version, bytes: await project.download(version.id) }
}
```

- `versionId` 是项目中已封存的产物版本，例如 CSV。工具输入不能使用文档 ID 或上传会话 ID 代替。先使用 `project.agents.options()` 确认当前工具、环境和输出类型。插件工具的授权需从同一选项取出 `installation_id`、`package_id`、`grant_revision`，组成 `agent: { kind: 'plugin', installation_id, package_id, grant_revision }`。身份或版本变化需要重新核对。
- 审批与实际启动分开。获授权的审核者检查精确操作、输入版本、环境、调用次数和截止时间后，使用 `project.approvals.review(id, { action: 'approve', reason, expires_at, max_runs: 1 })`，也可选择拒绝或撤销。启动时 `approval_id` 绑定该许可，节点的 `approval: true` 仍要求独立人工确认。服务器会再次检查当前权限和预算。`agent_runs` 仅按访问规则显示对应运行。
- 一次用户操作生成一次 `crypto.randomUUID()` 作为幂等键。只有重试同一份请求才可复用。`project.agents.show(id)` 查询状态，`project.agents.watch(id, cursor, signal)` 订阅，`project.agents.history(id, cursor)` 恢复历史，`project.agents.act(id, action)` 提交用户确认的动作。使用显示给用户的原始修订，409 时重新读取。
- 工作流通过 `project.workflows.create({ name, visual })` 创建版本，通过 `start({ template_id, version, bindings }, key)` 启动。`pendingApproval(job)` 返回待核对节点的操作与输入快照。涉及执行许可时先用 `requestExecution(review)` 申请，审批后重新获取并展示最新快照。用户确认后才调用 `approve(review)`。SDK 会校验项目、任务、节点、事件游标和操作摘要。冲突后再次询问用户。取消使用 `workflows.cancel(jobId)`。
- 原始产物 ID 与不可变产物版本 ID 有不同含义。展示历史结果时直接 `project.version(versionId)` 和 `project.download(versionId)`，不能自动替换为最新版本。可选科研编辑器使用 `protocol.executionEditor(projectId, environmentId, sessionId, filename, client.request)`，这里直接传入原始请求函数。

## 8. 报错、切换身份和清理

```ts
function failure(error: unknown) {
  if (error instanceof DOMException && error.name === 'AbortError') return { cancelled: true }
  if (error instanceof ApiError) {
    return { code: error.code, status: error.status, delay: error.retryAfterMs }
  }
  if (error instanceof DomainError) return { code: error.code, status: error.status }
  return { code: 'connection_or_local_operation_failed' }
}

function unmount() {
  lifetime.abort()
  client.close()
}
```

- SDK 对 HTTP 错误抛出 `ApiError`。状态 401 检查身份，403 停止相应能力，404 可能代表无权看到资源，409 重新核对版本，429 尊重 `retryAfterMs`。网络中断、用户取消、平台认证和本地加密错误应单独呈现。不要向用户或日志暴露完整请求头及响应正文。
- `SESSION_CHANGED` 表示原会话已失效。此时先清除应用内旧状态，再显式调用 `auth.me()` 绑定新身份，并重建 `project`、`pluginAdmin` 和阅读控制器。可在构造时传入 `onSessionExpired` 完成 UI 清理。`client.close()` 中止操作并清除本地会话、保险箱及文件队列，之后需要新建客户端。
- 文件上传仅对设计为幂等的步骤自动进行有限重试。审批、提问、授权、模型执行和普通业务写入失败后，先核对当前状态与幂等语义。不要在不确定的情况下重复提交。
