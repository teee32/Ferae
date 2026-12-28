# 保险箱、模型配置和执行授权

先完成[正式登录](authentication.md)，再创建或解锁保险箱。**登录、解密和允许后端调用模型是三次独立决定。** 本文代码使用 `@ferae/client` 1.0.0，路径均相对 `/api/v1`。SDK 安装和发行见[接入说明](../sdk/README.md)。准确请求与响应见 [OpenAPI](../openapi.json)。

## 页面要区分的对象

| 对象 | 谁控制它 | 页面如何引用和刷新 |
| --- | --- | --- |
| Vault 保险箱 | 个人所有者，或明确获准的工作区成员。工作区管理员身份本身无法解密个人保险箱 | `GET /vaults` 列出本人可访问的保险箱，`GET /vaults/{id}` 读取详情和本人的加密信封。保留 `id` 与最新整数 `version` |
| Envelope 解锁信封 | 由客户端为同一保险箱密钥生成。每个信封绑定具体用户和解锁方式 | 保存其 `id`、`kind` 和所需元数据。`GET /vaults/{id}/envelopes` 只读本人的信封。不能凭信封判断已解锁 |
| Credential 模型凭据 | 密钥最初由用户输入，客户端加密为 `secret`，密文绑定协议、地址、模型与用途 | 业务页面不保存原始 API Key。调用前按精确提供方修订读取有权访问的密文 |
| Provider 模型配置 | 绑定一个保险箱和作用域。具有保险箱管理权限的人可创建及修改 | `GET /providers` 读元数据，`GET /providers/{id}?revision_id=...` 读取指定修订。`id` 代表配置，`revision_id` 代表本次确认的不可变修订，`vault_id` 标识所需保险箱 |
| ExecutionGrant 执行授权 | 管理者就指定修订显式授权。允许执行与能够读取保险箱密文是两种能力 | `GET /grants` 查看 `id`、`mode`、`revision_id`、`active`、`job_id`、`expires_at`、`can_revoke` 等。`DELETE /grants/{id}` 撤销 |
| Provider default 默认模型 | 用户或有相应权限的项目、工作区管理者选择 | `GET /provider-defaults` 和 `PUT /provider-defaults`。按 `purpose`、`scope`、适用的 `project_id` 选择配置；设置默认值不授予执行权 |

```mermaid
flowchart LR
  User[当前用户] -->|登录| Session[会话]
  User -->|密码、恢复密钥、PRF 或成员身份| Envelope[本人的信封]
  Envelope -->|仅客户端解锁| Vault[保险箱密钥]
  Vault -->|加解密| Cipher[提供方凭据密文]
  Provider[模型配置 ID] --> Revision[不可变模型修订]
  Revision --> Cipher
  Session -->|检查管理权限| Permit[用户显式确认]
  Permit --> Grant[执行授权]
  Grant -->|固定修订| Revision
  Grant -->|可选的任务范围| Job[后台任务]
  Revision -->|选择模型| Thread[持久对话]
```

关闭页面、账号切换或 `client.credentials.lock()` 会清除当前 SDK 的解锁状态。服务端持久保存的是配置、信封、密文和授权记录，以及 Full 模式明确授权保存的加密执行副本。页面刷新后重新登录或恢复会话、读取元数据并另行解锁。已在服务器执行的授权不会因浏览器刷新、关闭或单纯退出登录自动撤销。

## 1. 创建和解锁保险箱

```ts
import type { FeraeClient, components } from '@ferae/client'

type Profile = Pick<components['schemas']['Provider'],
  'id' | 'revision_id' | 'vault_id' | 'scope' | 'protocol' | 'base_url' | 'model' | 'purpose' | 'name'>

export async function createPersonalVault(
  client: FeraeClient,
  password: string,
  showRecoveryOnce: (recovery: string) => Promise<void>
) {
  const { vault, recovery } = await client.credentials.createVault({
    name: '个人模型', scope: 'personal', primary: { kind: 'password', password }
  })
  await showRecoveryOnce(recovery)
  return vault.id
}
```

密码至少 12 个字符。应用须在可信界面让所有者一次性抄录恢复密钥并确认保管，再允许添加凭据。不要将其放入日志、远程剪贴板、浏览器持久存储、URL、分析服务或普通业务请求中。创建请求只包含 `name`、`scope` 和加密信封。用户尚未确认保存时保留当前本地提示，避免重复创建另一保险箱。丢失全部解锁材料后，账号恢复也无法自动取回旧内容。

支持 PRF 的 Passkey 可作为主解锁方式。先用 `GET /auth/passkeys` 让本人选择 `credential_id`，传入 `primary: { kind: 'passkey', credential_id }`。设备弹出用户验证时要说明用途。浏览器求得的 PRF 输出仅在本地参与解密。服务端只验证签名断言和用户验证结果。若设备没有 PRF、用户取消或凭证已替换，保留锁定并允许使用独立备用方式。

```ts
export async function unlockWithPasskey(client: FeraeClient, vaultId: string, credential_id: string) {
  if (!client.credentials.isUnlocked(vaultId)) {
    await client.credentials.unlock(vaultId, { kind: 'passkey', credential_id })
  }
  return client.credentials.isUnlocked(vaultId)
}
```

`isUnlocked(id)` 是当前页面是否持有已解锁密钥的判断依据。服务返回的 `can_decrypt` 只代表有权读取相应密文。密码解锁使用 `{ kind: 'password', password }`，恢复使用 `{ kind: 'recovery', recovery }`。多信封匹配同一方式时显式传入 `envelope_id`。解锁完成后 SDK 会再次核对权限和版本。若失去访问权，停止有关操作并锁定该保险箱。

## 2. 配置模型和选择授权模式

```ts
export async function saveProvider(
  client: FeraeClient, vault_id: string, base_url: string, model: string, apiKey: string
): Promise<Profile> {
  const profile = await client.credentials.createProvider({
    name: '研究对话', scope: 'personal', vault_id,
    protocol: 'openai', base_url, model, purpose: 'chat'
  }, apiKey)
  const { id, revision_id, name, scope, protocol, purpose } = profile
  return { id, revision_id, name, scope, protocol, purpose, vault_id,
    base_url: profile.base_url, model: profile.model }
}
```

`scope` 必须与保险箱一致。`purpose` 为 `chat` 或 `embedding`。`protocol` 可选 `openai`、`openai-responses`、`anthropic` 或 `ollama`。聊天、向量和工具调用能力分别验证，不要根据模型名或协议猜测可用性。完整地址应为 HTTP(S) 基础 URL，不能包含凭据、查询或片段。OpenAI 兼容服务通常使用以 `/v1` 结尾的基础 URL，不能把 `/chat/completions` 填作基础 URL。生产优先 HTTPS。

后端能否访问该服务取决于运维方设置的 `MODEL_ALLOWED_ORIGINS`，其中只填精确 origin，无路径。服务器访问的 localhost 指向服务所在网络环境，浏览器访问的 localhost 指向读者设备。二者与允许访问 Ferae 的 `FERAE_CLIENT_ORIGINS` 无关。

| 模式 | 凭据流向和可用范围 | 用户界面 |
| --- | --- | --- |
| Strict 私密直连 | 服务端只存配置和客户端密文。`client.credentials.directChat(profile, question)` 在本地解密，再向用户确认的模型服务直接请求，不带 Ferae Cookie | 无服务器执行许可，不能直接用于后台任务。直连受浏览器 CORS 和混合内容限制，失败时不得改走后端 |
| Temporary 临时 | 明确授权后，`POST /providers/{id}/grants` 接收可用密钥并仅在执行服务进程内存保留。默认一小时，可指定未来的 `expires_at`，可按本人任务 `job_id` 限定 | 显示修订、作用域、到期时间和可选任务。重启后失效，多进程部署不能假定密钥跨进程可见 |
| Full 持续 | 明确授权后，服务端持久保存可用凭据的加密副本。无强制期限或调用次数限制，可持续到撤销 | 必须单独明确确认。使用 `{ mode: 'full' }`，不能传 `job_id` 或 `expires_at`。关闭页面或锁定保险箱不会撤销它 |

Strict 是客户端选择的调用路径，没有名为 `strict` 的服务器 grant。切回直连时先检查是否仍存在有效服务器许可，按用户决定撤销。指定任务已经有 `job.id` 和匹配模型修订时，一次任务可授予 `{ mode: 'temporary', job_id: job.id }`。该许可不适用于模型发现、通用测试或另一任务。Thread 消息 ID、对话 ID 和 Job ID 不可混用。

**仅在执行授权这一步提交可用模型密钥给 Ferae。** 通过 HTTPS 发送，不能写入 Vite 变量、localStorage、IndexedDB、请求日志、错误详情、文档、对话、工具参数或任务负载。输入控件在使用后清空。即使密钥只在内存中短暂存在，也不能送给埋点工具。拒绝授权时返回设置页，保留密文和取消结果，不发起模型调用。

```mermaid
stateDiagram-v2
  [*] --> Ciphertext
  state "仅保存凭据密文" as Ciphertext
  state "临时执行许可" as Temporary
  state "持续执行许可" as Full
  state "本许可不可执行" as Inactive
  Ciphertext --> Temporary: 明确同意修订、期限及可选任务
  Ciphertext --> Full: 明确同意持久使用
  Temporary --> Inactive: 到期、重启、撤销或失去权限
  Full --> Inactive: 撤销或失去权限
  Inactive --> [*]
```

图中跟踪单份授权。锁定浏览器保险箱不会改变服务器授权状态。同一模型修订可以有多份授权。`GET /grants` 按创建时间和 ID 倒序返回，`limit` 为 1–500，默认 500。可选 `provider_id` 过滤配置的所有修订，`revision_id` 仅看指定修订。沿用同样筛选条件，把 `next_cursor` 原样作为下一页的 `cursor`，直至返回 `null`。不要根据时间戳自行计算游标。分页期间新增的授权要从第一页刷新。旧服务若没有 `next_cursor`，客户端不能声称已检查全部许可。

`job_scoped` 表示仅适用于指定任务。`job_id` 只对授权人本人可见。`active` 还会考虑授权人的账号状态、撤销、到期和进程内的临时密钥。这个字段不代表其他用户可以执行私人任务。核对撤权时也要检查历史修订。以下方法只读元数据，不解锁保险箱，不自动撤销。

```ts
export async function reviewGrants(client: FeraeClient, provider_id: string, signal: AbortSignal) {
  const rows = []
  for await (const grant of client.credentials.grants({ provider_id, limit: 100 }, signal)) {
    if (grant.active && grant.can_revoke) rows.push(grant)
  }
  return rows
}
```

逐条展示模式、修订、授权人和任务限制，经用户明确确认后用 `client.credentials.revoke(grant.id)` 撤销目标，再重新读取。迭代返回 `grant_pagination_unavailable` 表示旧主机不能确认已读完整列表。`grant_filter_mismatch`、`grant_cursor_invalid` 表示响应无法安全用于本轮核对，保留未完成提示并重新确认服务版本。

## 3. 可运行的隔离模型验收

此例会新建一个测试项目、一份 Markdown、一条持久 Thread 消息和一次独立 SSE 提问。**两次提问是两次模型调用，连接测试也会调用服务。** 该函数仅应用于隔离测试服务。使用的是个人配置上的 3 分钟临时许可，适用于这个修订可发起的其他获准请求。它没有绑定单个项目、文档或提问次数。文档列表只限制本次检索范围。真实产品按用户所选场景调用相应入口，不能为了显示进度把同一问题同时发给两个接口。

前置条件为已登录账号，可创建项目，后端已启用任务处理并且可访问独立的 OpenAI 兼容测试模型。使用[快速上手](quick-start.md)的 `npm run sandbox -- --fixture` 时，按终端 `Protocol fixture only` 一行填写基础 URL（默认 `http://127.0.0.1:4335/v1`，用 `--model-port` 调整）和模型 ID `fixture-chat`。测试密钥由本次实例的 `Local fixture key file` 提供。沙箱会自动将模型的 Origin（默认 `http://127.0.0.1:4335`，不带 `/v1`）加入执行服务的测试允许列表。地址只在测试模型与后端共用网络回环接口时适用。该协议夹具不代表真实模型质量或外网提供方已验收。

```ts
export async function prepareSample(client: FeraeClient) {
  const { signal } = client.bindSession()
  const { data } = await client.api.POST('/api/v1/projects', {
    body: { title: 'SDK 模型测试' }, signal
  })
  if (!data) throw new Error('未创建测试项目')
  const source = new File([
    '# Gas turbine\n\nGas turbine efficiency depends on the pressure ratio and turbine inlet temperature.'
  ], 'gas-turbine.md', { type: 'text/markdown' })
  const saved = await client.upload(source, { project_id: data.id }, { signal })
  if (saved.job_id) {
    const job = await client.waitForJob(saved.job_id, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    })
    if (job.status !== 'succeeded') throw new Error('请先处理解析任务状态 ' + job.status)
  }
  const { data: blocks } = await client.api.GET('/api/v1/documents/{id}/blocks', {
    params: { path: { id: saved.id }, query: { revision_id: saved.revision_id, limit: 1 } }, signal
  })
  if (!blocks?.items.length) throw new Error('还没有可引用的原文')
  return { projectId: data.id, documentId: saved.id }
}

type Source = Awaited<ReturnType<typeof prepareSample>>
type Review = { profile: Profile, source: Source, expires_at: string }
type Consent = (review: Review) => Promise<boolean>

export async function exerciseModel(
  client: FeraeClient, profile: Profile, source: Source, confirm: Consent,
  onStage: (value: string) => void
) {
  const binding = client.bindSession()
  const expires_at = new Date(Date.now() + 3 * 60_000).toISOString()
  profile = { ...profile }
  source = { ...source }
  const approved = await confirm({ profile: { ...profile }, source: { ...source }, expires_at })
  if (!approved) return { state: 'declined' as const }
  binding.signal.throwIfAborted()
  const grant = await client.credentials.grant(profile, {
    mode: 'temporary', expires_at
  }, binding.signal)
  try {
    const signal = AbortSignal.any([binding.signal, AbortSignal.timeout(60_000)])
    const params = { path: { id: profile.id } }
    const { data: test } = await client.api.POST('/api/v1/providers/{id}/test', {
      params, body: {}, signal
    })
    if (!test?.reachable || !test.authenticated || !test.capability) {
      throw new Error('模型能力未确认')
    }
    const project = client.project(source.projectId, signal)
    const thread = await project.newThread('Turbine evidence')
    const input = {
      question: 'What affects gas turbine efficiency?',
      provider_id: profile.id, document_ids: [source.documentId],
      retrieval_mode: 'fulltext' as const
    }
    const requestKey = crypto.randomUUID()
    const accepted = await project.sendMessage(thread.id, input, requestKey)
    let answer = accepted
    while (answer.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 500))
      signal.throwIfAborted()
      const detail = await project.thread(thread.id)
      const current = detail.messages.find(message => message.id === accepted.id)
      if (!current) throw new Error('消息不可见，请重新检查权限和历史分页')
      answer = current
    }
    if (answer.status !== 'succeeded' || answer.provider_revision_id !== profile.revision_id) {
      throw new Error(answer.error_code ?? '请核对消息状态和模型修订')
    }
    for await (const event of client.conversation({
      ...input, project_id: source.projectId
    }, { signal })) {
      if (event.type === 'progress') onStage(event.data.stage)
      else return { state: 'completed' as const, threadId: thread.id, answer, streamed: event.data }
    }
    throw new Error('未收到最终回答')
  } finally {
    // 超时也要撤销。不能用已过期的操作信号，或拿另一个账号的会话继续执行。
    await client.credentials.revoke(grant.id, binding.signal)
  }
}
```

在同一个模块中放入以上 TypeScript 代码。调用顺序如下。

1. 由用户输入保险箱密码并调用 `const vaultId = await createPersonalVault(client, password, showRecoveryOnce)`。`showRecoveryOnce` 在本人确认已离线保存后才返回。既有保险箱可直接使用已解锁的 ID。
2. `const profile = await saveProvider(client, vaultId, baseUrl, modelId, key)`。保存后 `GET /providers` 只有配置元数据，不包含可用密钥。若没有其他有效许可，直接 POST 测试会得到 409 `authorization_required`。
3. `const source = await prepareSample(client)`。保留返回的项目与文档 ID，重试时不要重新创建。第一次读取块有延迟时，先检查已有修订和任务，避免重复上传。
4. `await exerciseModel(client, profile, source, confirm, onStage)`。`confirm` 应展示地址、用途、模型、修订、文档范围、3 分钟期限以及会触发的调用，等待明确授权后才返回 true。`onStage` 只展示进度。完成后核对两次回答的非空内容、引用中的文档和具体修订，并在 `GET /grants` 验证本次许可已不活跃。
5. 网络错误或页面关闭时，授权操作可能已经在服务器完成。重新登录同一账号并检查当前授权列表，必要时显式撤销。不能假定 `finally` 在浏览器进程终止后仍会运行。即使撤销失败，本例的短期授权也会到期。

```mermaid
sequenceDiagram
  participant U as 用户
  participant A as 可信前端
  participant F as Ferae
  participant M as 用户选定的模型服务
  A->>F: 提交 Provider 元数据和客户端密文
  F-->>A: provider_id 和 revision_id
  A->>U: 显示修订、服务地址、用途及期限
  alt 用户拒绝
    U-->>A: 停止，保留密文
  else 用户授权
    U-->>A: 允许短时执行
    A->>F: 创建受限授权
    F-->>A: grant_id
    A->>F: 向 Thread 提交幂等消息
    F-->>A: 202 与消息 ID
    F->>M: 按权限筛选的上下文
    A->>F: 查询该 Thread 的消息状态
    F-->>A: 最终消息、修订及引用
    A->>F: 独立 SSE 对话请求
    F->>M: 按权限筛选的上下文
    F-->>A: progress 和 complete 或 error
    A->>F: 撤销本次授权
  end
```

**两条对话路径各有自己的完成条件。** `POST /threads/{id}/messages` 返回 202 时通常仍为 `running`。记录 `thread_id`、消息 `id` 和本次 `Idempotency-Key`。同一请求重试沿用同一键和完全相同的正文；同键变更正文会得到 409 `idempotency_conflict`。查询 `GET /threads/{id}` 直至 `succeeded`、`failed`、`cancelled` 或 `interrupted`。主动取消使用 `project.cancelMessage(threadId, messageId)`。应用重新加载时直接查询原 Thread，不能另发同一消息。

`POST /conversations/stream` 是独立请求。处理 `progress`、`complete`、`error`。本例观察到 `retrieving`、`generating` 和 `validating` 三个阶段；不要写死顺序或数量。只在收到有效 `complete` 后展示最终答案和引用。该 POST 不支持从 Thread 或 Job 游标恢复；断线后先核对结果。检索不到依据时给出真实状态，不得编造答案或来源。

## 4. 模型设置、更新、撤销和删除

- 选择模型时先区分 `chat` 和 `embedding`。显式传入 `provider_id` 的选择优先。自动选择依次检查 `personal_project`、`personal`、`project`、`workspace`。项目相关设置需 `project_id`，共享默认设置只能使用工作区配置。`GET /providers/{id}/models` 和 `POST /providers/{id}/test` 都需要匹配的服务器授权。连接测试会实际向模型发送请求，可能产生费用。
- 按配置的 `id` 获取当前详情。如要核对旧任务，附 `revision_id` 查询旧修订。只有 `can_manage` 允许时才展示配置编辑、重新授权入口。重新输入模型密钥、重新加密，并提交用户刚才看到的修订。变更地址前必须让用户检查新目标，不能静默复用旧凭据。
- `client.credentials.updateProvider(current, input, newKey)` 的 `input` 包含 `name`、`protocol`、`base_url`、`model`、`purpose`。服务端会生成新的 `revision_id`，原授权不自动转移。改变保险箱或作用域要新建配置。收到 409 `version_conflict` 时重新读取并让用户核对，不能把旧草稿直接覆盖到新修订。
- `await client.credentials.revoke(grantId)` 后重新读取 `GET /grants`。同一修订可以有其他有效授权。若用户要完全停止服务器使用，应检查全部相关许可及仍在执行的任务。撤销不会撤回上游已经收到的内容。必要时还要在模型服务端轮换原始凭据。
- 删除配置使用 `DELETE /providers/{id}`，移除当前默认引用并撤销相关授权。历史任务仍可能引用旧 ID 和修订。界面保留可见历史，不得擅自改绑其他配置。当前没有通用的保险箱删除接口，不能伪造“已删除”的本地状态。
- `GET /usage` 查询可见模型调用记录。历史中的 token 信息可能为空。不要据此猜测零消耗，更不能记录密钥、输入原文或供应商原始错误。

## 5. 工作区共享和迁移

个人保险箱默认仅本人解密。创建 `workspace` 范围需要工作区管理权限，之后仍以保险箱自己的 `can_manage`、`can_decrypt` 判定。工作区 Provider 的未限定任务授权可供有权使用该配置的成员调用。创建前应向授权人说明共享影响。只有 `job_id` 受限的授权还会绑定该任务的所有者。

1. 共享接收方先建立独立的客户端加密身份。低层工具位于 `@ferae/client/vault`，包括 `createEncryptionIdentity`、`openEncryptionIdentity`、`publicKeyFingerprint`、`createMemberEnvelope` 和 `unlockWithMember`。通过 `PUT /encryption-identity` 上传公钥与由个人保险箱保护的私钥密文。`GET /encryption-identity` 只读本人的身份，`GET /members/{id}/encryption-identity` 返回目标成员的公开信息。
2. 在可信界面核对目标成员、公钥指纹和权限，使用目标成员的当前公钥生成专属 `member` 信封。`POST /vaults/{id}/members` 提交 `user_id`、`role` 与 `envelope`，角色为 `decrypt` 或 `manager`。每个信封绑定接收方指纹和发送者。身份变化时刷新并重新封装，不得沿用旧指纹。
3. `GET /vaults/{id}/members` 检查共享状态。`DELETE /vaults/{id}/members/{userId}` 取消后续访问并撤销该成员相关执行授权。它不能消除成员此前已经看到的内容，按 `rotation_recommended` 处理密钥轮换。不得移除所有者。
4. 更新自己的解锁方式前读取 `GET /vaults/{id}`，用 `PUT /vaults/{id}/envelopes` 提交本人完整 `envelopes` 和读取到的 `version`。该操作会替换本人集合；先验证备用方式再删除旧方式。并发冲突时重新合并。加密身份轮换也要核对当前版本、显式确认并更新共享信封。

### 账号恢复后添加新的解锁方式

先用仍然掌握的密码或离线恢复密钥解锁原保险箱。通过 `GET /auth/passkeys` 选择已注册的新凭证，在用户点击“添加到本保险箱”后执行下例。保留原有信封并重新读取本人信封列表。再次锁定前确认有可用的备用方式，随后由本人另行点击解锁，调用本页的 `unlockWithPasskey` 验证新凭证。

```ts
export async function attachReplacementKey(
  client: FeraeClient, vaultId: string, credential_id: string
) {
  const { signal } = client.bindSession()
  const added = await client.credentials.addUnlockMethod(
    vaultId, { kind: 'passkey', credential_id }, signal
  )
  const { data } = await client.api.GET('/api/v1/vaults/{id}/envelopes', {
    params: { path: { id: vaultId } }, signal
  })
  return data?.items.some(e => e.id === added.envelope_id && e.credential_id === credential_id)
}
```

密码可传 `{ kind: 'password', password }`。它只会新增信封，不会使原密码失效。每人最多提交 30 个信封。多个密码需选择对应 `envelope_id`。同一 Passkey 已登记时 SDK 返回 `unlock_method_exists`。管理员重新共享时也会推进版本。409 `version_conflict` 后刷新并让本人核对，不得直接重发旧集合。丢失全部备用方式时，恢复账号无法执行此步骤。

### 在两个账号间共享工作区保险箱

以下两个操作分别由成员和管理者在自己的会话执行。个人保险箱本身不能分享。选择 `decrypt` 仍会允许接收者解密该工作区保险箱里的机密，必须由有权授予此权限的管理者确认。只需使用已授权工作区模型的普通成员无需获得该权限。

```ts
import { vault } from '@ferae/client'
import type { VaultShare } from '@ferae/client'

export async function publishFirstIdentity(client: FeraeClient, personalVaultId: string) {
  return client.credentials.createIdentity(personalVaultId)
}

export async function shareForDecryption(
  client: FeraeClient, workspaceVaultId: string, memberId: string,
  confirm: (target: VaultShare & { vault_id: string }) => Promise<boolean>
) {
  const { signal } = client.bindSession()
  const { data: target } = await client.api.GET('/api/v1/members/{id}/encryption-identity', {
    params: { path: { id: memberId } }, signal, cache: 'no-store'
  })
  if (!target || target.user_id !== memberId ||
      await vault.publicKeyFingerprint(target.public_jwk) !== target.fingerprint) {
    throw new Error('请重新核对成员和公钥指纹')
  }
  const approval: VaultShare = {
    user_id: memberId, role: 'decrypt', version: target.version, fingerprint: target.fingerprint
  }
  if (!await confirm({ ...approval, vault_id: workspaceVaultId })) return 'declined'
  await client.credentials.shareVault(workspaceVaultId, approval, signal)
  const { data } = await client.api.GET('/api/v1/vaults/{id}/members', {
    params: { path: { id: workspaceVaultId } }, signal, cache: 'no-store'
  })
  const current = data?.items.find(item => item.user_id === memberId)
  if (current?.role !== approval.role || current.fingerprint !== approval.fingerprint) {
    throw new Error('成员身份或权限已变化，请重新检查共享')
  }
  return 'shared'
}

export async function openShared(client: FeraeClient, workspaceVaultId: string) {
  await client.credentials.unlockShared(workspaceVaultId)
  return client.credentials.isUnlocked(workspaceVaultId)
}
```

1. 成员登录并解锁个人保险箱，在 `GET /encryption-identity` 返回 404 `identity_not_found` 时由本人选择 `publishFirstIdentity`。已有身份无需重建。该操作仅提交公钥和私钥密文，返回 `user_id`、`vault_id`、`version` 和 `fingerprint`。通过独立可信渠道将指纹告知管理者。已有身份再创建会得到 409 `identity_rotation_required`，不能自动轮换。
2. 管理者选择或新建保险箱，创建时采用第 1 节方式，将 `scope` 改为 `workspace`。解锁后在 `GET /members` 选择成员，把其 `id` 传给 `shareForDecryption`。`confirm` 显示本人核对过的成员、指纹、角色和保险箱。拒绝不发送共享请求。授予 `manager` 涉及额外的配置、授权与共享权限，需要另行评估并由管理者确认。
3. 成员刷新 `GET /vaults`，在个人保险箱保持解锁的情况下，用共享项 `id` 调用 `openShared`。密钥只在本地内存使用。SDK 在保存解锁状态前再次校验身份版本及成员信封。若收到 `identity_changed`，要求管理者重新核对最新指纹并分享。
4. 管理者移除该成员后，成员应锁定本地状态并刷新可见保险箱。再次打开不再可见的保险箱会得到 404 `vault_not_found`。如果成员此前接触过机密，还须轮换有关模型密钥。

把共享成员从 `manager` 调整为 `decrypt` 时，先提示用户该成员在此箱签发的模型与插件执行许可会同时撤销。其他管理者的授权仍可用。调整后重新读取保险箱的 `version`、成员角色和可用授权。调整前已打开的页面不能继续沿用旧的管理权限。

### 迁移检查

迁移旧部署时保持既有客户端加密信封格式、认证上下文、服务器解密密钥和 Passkey RP ID。不要因品牌变更重写持久化标签。验证旧密码、恢复密钥和现有 PRF 的解锁；账号恢复替换 Passkey 后使用备用方式解开旧保险箱，再配置新的解锁信封。服务器无法替用户从账号恢复令牌推导保险箱密钥。

## 6. 常见故障和检查方式

| 症状 | 处理 |
| --- | --- |
| `vault_locked`、`invalid_envelope` | 选择有权限的保险箱和正确的解锁方式。若有多个候选，要求本人选具体信封 |
| `vault_not_found`、`vault_access_changed`、`vault_manage_required` | 关闭旧操作、锁定本地缓存并刷新权限。不能用管理员身份绕过 |
| `provider_required`、`provider_purpose_mismatch`、`scope_mismatch` | 重新核对用途、默认选择和保险箱作用域 |
| `authorization_required`、`job_provider_mismatch` | 检查修订、任务、授权期限和服务重启情况。仅在用户确认后重建适当许可 |
| `endpoint_not_allowed`、`invalid_endpoint` | 检查 URL 及运维方的服务端允许列表。不能为了联调开放任意网络目标 |
| `model_auth_failed` | 上游拒绝凭据或权限。检查密钥、模型访问权限和协议，更新配置后另行授权。它不代表当前 Ferae 账号已登出 |
| `model_rate_limit`、`model_request_failed`、`empty_model_response` | 保留真实失败结果和任务 ID。按实际状态及重试语义处理，无有效响应不能标记成功 |
| `thread_busy`、`idempotency_conflict` | 查询原 Thread 和请求键。已有运行中的消息先等待或明确取消，不要并发重复扣费 |

隔离测试可在授权前、撤销后分别 POST 连接测试，两次都应在没有其他许可时收到 409 `authorization_required`。使用错误的夹具密钥应收到 502 `model_auth_failed`。关闭浏览器后再登录，确认 Thread 可恢复但保险箱仍锁定；更新配置后确认旧授权不能用于新修订。
