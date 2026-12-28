# 扩展、执行环境与独立 Workbench

[前端接入](README.md) · [SDK](sdk.md) · [Agent](agents.md) · [工作流](workflows.md) · [插件开发](../plugins/README.md) · [插件界面宿主](extension-host.md) · [主服务 OpenAPI](../openapi.json) · [独立 Workbench OpenAPI](../../workbench/openapi.json)

## 先选宿主和凭据

| 要做的事 | 连接和身份 | 边界 |
| --- | --- | --- |
| 读写 Ferae 项目、提交项目工具、审查变更 | 主服务 `/api/v1`，用户会话，写请求带 CSRF 保护 | 受项目成员和资料权限约束。项目运行摘要与封存版本可共享 |
| 安装插件、审核能力、启用特定包 | 主服务 `/api/v1`，有管理权限的工作区会话 | 安装、授权、启用相互独立。用户仍需有相应项目权限 |
| 让外部 Agent 访问有限的项目输入和工具 | 主服务 `/api/v1/external/call` 或 `/api/v1/external/mcp`，独立 Bearer 令牌 | 一个项目及明确的授权范围。不得附带会话 Cookie |
| 使用独立 Workbench 的工作区、会话和建议 | 单独的 Workbench 原点和 `/api/v1`，该服务自己的账户令牌 | 独立 SQLite 数据和版本。与主服务的项目、令牌、任务 ID 不能混用 |
| 提供工具进程或 Linux 环境 | 由部署者配置可信执行器、隔离环境、SSH 目标和执行服务 | 前端仅使用主服务允许的操作。执行服务的私有套接字、内部消息和工作目录不属于前端 API |

以下主服务路径均相对 `/api/v1`。ES 模块示例使用[已登录的客户端和项目](agents.md#跑通两节点协作)。外部调用示例和独立 Workbench 示例应分别在持有对应授权的受信任进程里运行。

## 项目目录、运行与取消

先读取 `GET /run-tools?project_id={id}`，即 `project.catalog()`。这里列出当前用户在指定项目可用的绑定。展示 `tool`、`version` 和 `environment`，保存所选整行。版本或环境变化时重新请求用户选择。内建 `plot_csv` 接受一个 CSV 版本，返回 SVG。`markdown_note` 按顺序接收草稿 `draft`、CSV 和由这份 CSV 生成的 SVG，返回 Markdown。内建项目工具的每份输入上限为 512 KiB。

```js
export async function startPlot(project, csv, key, approvalId) {
  const { items } = await project.catalog()
  const binding = items.find(b => b.tool === 'plot_csv' &&
    b.environment === 'local' && b.version === '1')
  if (!binding) throw new Error('当前项目未提供选定版本的制图工具')
  return project.run(binding, {
    kind: 'svg', input_version_ids: [csv.id], approval_id: approvalId,
  }, key)
}

export async function inspectPlot(project, runId, signal) {
  let run = await project.task(runId)
  if (['queued', 'running'].includes(run.status)) {
    for await (const current of project.subscribe(runId, run.event_cursor, signal)) {
      run = current
      if (!['queued', 'running'].includes(run.status)) break
    }
    run = await project.task(runId)
  }
  if (run.status !== 'succeeded') return { run }
  const version = await project.version(run.result.version_id)
  return { run, version, bytes: await project.download(version.id) }
}
```

使用 [Agent 示例](agents.md#跑通两节点协作)中已经保存的 `csv`，调用 `startPlot(project, csv, key)`，把返回的 `id` 传给 `inspectPlot`。成功时检查 `version.kind === "svg"` 和输入版本，再以隔离的图片资源展示字节。不要把不受信任的 SVG 或 HTML 直接插入页面。

- 底层使用 `POST /runs` 和 `Idempotency-Key`。新建时 `artifact_id` 与 `expected_version_id` 都为 `null`。更新时将已审阅版本作为 SDK 参数 `base`，服务端核对当前头。超时使用同一个键重发原请求。需要[项目批准](agents.md#三种确认各自解决什么问题)时以同一工具绑定、产物类型和有序输入申请，省略 `agent`。
- 记住项目 ID 和 `run.id`。刷新时可查 `GET /projects/{id}/runs` 和 `GET /runs/{id}`，带 `Last-Event-ID` 恢复 `GET /runs/{id}/events`。按十进制 `event_cursor` 去重。遇中断先查快照再重连，收到 `complete` 后重新读取结果。非本人看到的摘要不代表可操作底层作业。
- 发起人调用 `project.cancel(runId)`，底层是 `POST /jobs/{id}/cancel`。SDK 核对返回的 Job 属于同一项目、同一 ID 且 `kind` 是 `external_run`。取消回执可能仍处于运行中，继续观察原 Run。终态仅证明服务端不再发布迟到结果，远程进程的停止回执可能稍后才到。
- 若 `error_code` 表明工具停用、授权失效或输入已变，重新发现目录、申请权限或修正输入。对送达状态未明的执行先核对原运行。不要按名称自动换执行器，也不要依据浏览器超时新建同样的执行。

## 审核和启用插件

从[最小技能包](../plugins/README.md)开始可跑通完整流程。使用 `const admin = client.pluginAdmin()`。先读取 `admin.capabilities()`。只在 `enabled` 和 `can_manage` 均为真时显示上传和授权操作。

| 阶段 | 公共接口或 SDK | 需要呈现给用户的内容 |
| --- | --- | --- |
| 选择来源 | `admin.catalog({ q, ecosystem })`、`admin.preview(row)`，或 `admin.inspect(file)` 和 `admin.importEntry(file, row)` | 选定目录项、来源、版本、仓库提交、包内路径、摘要和兼容性。一个归档可能含多个入口 |
| 上传独立包 | `admin.upload(file)`，即 `POST /plugin-packages`，multipart 的 `file` 字段 | SDK 接收非空、至多 64 MiB 的文件。审核 `admin.review(packageId)` 的清单、文件和兼容性结果。单文件查看用 `GET /plugin-packages/{id}/files/{path}` |
| 暂存 | `admin.stage(packageId)`，即 `POST /plugins` 携带 `package_id` | 保存安装 ID、`version` 和状态。此时仍未获得运行授权 |
| 授权 | `admin.grant(id, { version, skills, ... })`，即 `PUT /plugins/{id}/grant` | 明确列出允许的能力，未选的技能传空数组。修改前重读安装修订 |
| 准备和核对 | 对授权的远程服务调用 `admin.prepare(id, version)`。使用 `admin.tools(id)`、`admin.show(id)` 查询 | 检查实际发现的工具、依赖、限额和 `catalog_digest`。可用 `POST /plugins/{id}/prepare/cancel` 停止准备，用 `/refresh` 重新核对，均带当前 `version` |
| 启用 | `admin.enable(id, version, catalogDigest, expectedActive)` | 传本次复核的目录摘要和最新修订。可用 `expectedActive: null` 声明此前无启用版本，或传已有的 `{ id, version }`，防止并发替换 |
| 停用和移除 | `admin.disable(id, version)`、`admin.remove(id, version)` | 先提示受影响的调用。停用后立即关闭相应 Worker、取消待确认操作、刷新能力和任务状态。历史产物仍按原权限读取 |

授权内容要与清单逐项匹配。每次确认只发送当前安装的预期修订。遇 409 先重读安装、授权和目录，不能盲目使用最新修订重放管理操作。

- 文本技能只在 `skills` 中列出允许的名称。调用前让用户核对展开文本和摘要，见 [Agent 的技能预览](agents.md#选择-agent模型与共享内容)。
- 领域扩展使用 `plugin.json` 下的 `extensions["ferae-domain"]`。读取已安装的 `vibe-domain` 和 `vibe-execution` 时保持兼容。同一种扩展只能声明一个名字。修改清单会改变归档摘要，应发布新版本并重新审批。声明 `schema_version: 1`、包含 1 的 `api_versions`、输入和输出 MIME 列表、`tools` 与 `capabilities` 依赖，每个依赖含 `name` 和 `required`。审核通过后明确授权 `domain: true`。声明描述依赖，宿主仍需提供可信工具实现，客户端应按实际目录隐藏不可用操作。
- 程序工具使用 `extensions["ferae-execution"]`。检查 `schema_version: 1`、`network: "none"`、工具的运行时、入口文件、输入输出文件名和超时。授权 `execution: { tools, environments }`，环境从实际可用的 `bubblewrap`、`workspace`、`container`、`vm` 中选择。项目的 `agent-options` 给出最终可用的安装和环境绑定。多输出必须逐一按文件名和版本展示。
- MCP 工具服务按服务名放入 `servers`。每项必须 `enabled: true` 并选择 `tools`，按需限制 `call_timeout_ms`、`max_output_bytes`、`max_calls_per_task`。仅在已核实可安全重复执行时才列入 `idempotent_tools`。服务凭据通过单独的 `/plugins/{id}/secrets/{server}` 接口管理，不能放进授权、提示词或任务输入。
- 插件前端要求同时授权 `domain: true`。`frontend: { sha256, tools }` 绑定审核过的入口字节和工具。使用无 BOM 的 UTF-8 JavaScript Worker，入口文件至多 512 KiB。使用 `GET /projects/{projectId}/plugins/{id}/frontend` 获取入口和能力，调用前重查 `/status?access=1`。只把固定安装、包、授权修订、摘要以及受限 `request` 交给 `/invoke`。遇 `plugin_not_enabled` 时停止旧入口并清理缓存。具体隔离和消息协议见[插件界面宿主](extension-host.md)。

## 外部 Agent 和 MCP

项目有写权限的用户可以在活动项目中显式委托。以下第一个函数在已登录的管理界面中运行，仅授予读取一份指定版本的能力。只有用户核对授权和有效期后才能调用。返回的 `token` 只展示一次，经安全通道交给受托方。保存 `client.id` 供查询和撤销。不得记录完整响应、写入 URL 或存入浏览器本地存储。

```js
async function postJSON(client, path, body) {
  const response = await client.request('/api/v1' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return response.json()
}

export function issueReadGrant(client, projectId, versionId, expiresAt) {
  return postJSON(client, '/projects/' + encodeURIComponent(projectId) +
    '/external-clients', {
    label: '核对指定版本', expires_at: expiresAt,
    scopes: ['file.read'], version_ids: [versionId],
  })
}
```

另一个进程从安全凭据库读取此令牌。它只向预配置的 HTTPS 服务地址发送请求，本地测试允许回环 HTTP。禁止自动跳转和附带 Cookie。

```js
export async function delegatedVersions(origin, token, signal) {
  const url = new URL(origin)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.origin !== origin || !(url.protocol === 'https:' ||
      (url.protocol === 'http:' && loopback))) throw new Error('服务地址无效')
  const response = await fetch(origin + '/api/v1/external/call', {
    method: 'POST', signal, redirect: 'error', credentials: 'omit',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'list_versions', arguments: {} }),
  })
  if (!response.ok) throw new Error('委托读取失败 ' + response.status)
  return (await response.json()).result.items
}
```

调用结果只含获准版本的标识和摘要。其他操作使用相同的 `{ name, arguments }` 结构。使用 `expires_at` 时指定带时区的未来时刻。按需要选择下表最小范围。

| 能力 | 授权和调用 |
| --- | --- |
| 查看项目和交接 | `project.read` 对应 `project_info`。`handoff.read` 对应 `read_handoff`，交接中的版本链接只暴露获准输入 |
| 下载固定输入或自己的输出 | `file.read`，使用 `list_versions`、`read_version`，传 `version_id` 和可选的字节 `offset`。每次最多 256 KiB，按 `next_offset` 续读并校验完整文件摘要 |
| 建议修改和发布 | `file.propose` 需同时授予 `file.read` 和输入版本，`propose_edit` 传唯一匹配的 `before_text`、`after_text`、理由和幂等键，`get_edit` 查审核结果。`file.publish` 使用 `publish_file`，上限 1 MiB，仅新建允许类型的文件 |
| 提交工具 | `run.submit` 需列出精确 `tools`、`version_ids` 和 `output_kinds`。使用 `list_tools`、`submit_run`。带上同一工具版本、环境、`kind`、有序的 `input_version_ids` 和 `idempotency_key` |
| 逐项授权和取消 | 增加 `approval.request` 会要求每次提交具备匹配批准。调用 `request_approval`，用 `get_approval` 等待管理者批准，再将 `approval_id` 交给 `submit_run`。`run.read` 的 `get_run` 和 `run.cancel` 的 `cancel_run` 仅作用于本客户端的运行 |
| 有限的工作流 | `workflow.run` 配合 `workflows: [{ template_id, version }]`。先 `list_workflows`，再 `run_workflow`、`get_workflow`。取消 `cancel_workflow` 还要 `run.cancel`。允许的参数以发现结果为准，不能借此绑定私人资料、模型或任意子流程 |
| 项目知识和规则 | `knowledge.search`、`knowledge.propose` 分别用于 `search_knowledge`、`propose_knowledge`。`constraint.read`、`constraint.propose` 对应 `list_constraints`、`propose_constraint`。提议须人工审查，检索文本不能赋予执行权限 |

审核外部文字提案时使用会话 API `project.edits.list()`。展示当前版本、差异、理由和保护范围，确认后调用 `project.edits.review(id, { action: "accept", operation_hash })` 或 `reject`。409 `edit_changed` 时重读。外部客户端无权批准自己的提议。

在项目的 `/external-clients` 列表查看授权，在 `/{client}/audit?before={id}` 按审计 ID 向前翻页，每页最多 100 项。签发者或项目管理者可用 `DELETE /projects/{id}/external-clients/{client}` 撤销授权。令牌过期或撤销后停止请求，401 `external_auth_required` 时由授权方重新签发，403 `external_denied` 时重新核对范围。不要用主服务会话替换受限令牌。

### 两个方向的 MCP

- 外部客户端连接 Ferae 的 `POST /external/mcp`，使用 Streamable HTTP 和同一受限 Bearer 令牌。服务按请求鉴权，支持 `tools/list` 和 `tools/call`。工具名、参数和权限与上表一致。使用 MCP 客户端库协商协议。传输无状态，不提供 GET 事件流或 DELETE 会话。收到工具错误同时检查 MCP 的 `isError`。
- 只支持 stdio 的受托客户端可在可信机器运行桥接程序 `node --import tsx server/external/stdio.ts`。安装服务端依赖后配置 `FERAE_ORIGIN` 和受限文件 `FERAE_EXTERNAL_TOKEN_FILE`，标准输出留给 MCP。该程序不需要数据库、SSH 或用户会话。
- 让 Ferae 调用插件提供的 MCP 服务走插件安装和授权。在 `POST /plugin-packages/mcp` 传 `{ name, mcpServers }`，远程服务使用 `type: "streamable-http"` 和部署者允许的固定 HTTPS 地址。普通授权入口不接受任意 stdio 启动命令、安装脚本或额外出站主机。服务凭据与 Ferae 签发的外部令牌彼此独立。

远程服务首次授权分两步。先选服务器，在 `admin.grant(id, { version, skills: [], servers: { [name]: { enabled: true, tools: [] } } })` 中登记。这会替换完整授权，编辑已有安装时需同时保留用户确认过的其他能力。需要凭据时在 `servers[name]` 下声明 `auth: { header: "Authorization", scheme: "Bearer" }`，也支持 `header: "x-api-key"` 和空字符串 `scheme`。授权声明中不得夹带密钥值。工作区保险箱所有者或管理者还需具备插件管理权限，使用专用密钥入口传递密文和明确的临时或 Full 执行授权。若修改密钥，重新读取最新安装和授权。调用 `/prepare` 后核对发现的工具和摘要，再次提交完整授权，选定实际允许的工具，最后确认启用。发现目录与原授权不一致时停止调用，重新审查。

## Linux 运行、个人实验和固定工具

本节 `/execution` 路径均相对 `/projects/{projectId}`。使用用户会话并核对项目写权限。部署没有提供执行能力时隐藏创建操作。

1. `GET /execution` 查看自己的环境和已发布副本，`GET /execution/catalog` 查看可访问的目标、清单、模块和示例。目标引用来自 `targets[].ref`。部署者管理真实地址、SSH 身份和主机指纹。
2. 在同一项目前缀下向 `POST /execution/probe` 提交 `{ target, directory }`。按 `missing[mode]` 展示缺失依赖，允许的 `mode` 是 `workspace`、`container`、`vm`。只有工作区模式使用所选目录。
3. 调用 `POST /execution/environments`，提交新 UUID `id`、`target`、`mode` 和适用的 `directory`。保存返回的环境 ID。409 `ENVIRONMENT_CONFLICT` 时先核对原 ID，409 `RUNTIME_UNAVAILABLE` 时重新检测环境。
4. 下表中的 `E` 代表 `/projects/{projectId}/execution/environments/{id}`。所有安装、执行和发布操作都先展示清单、命令和文件，要求用户明确确认。私钥只能由执行服务管理。

| 操作 | 路径和请求 |
| --- | --- |
| 应用清单 | `POST E/tasks`，传新 UUID `id`、`kind: "apply"` 和 `manifest: { schema: 1, mode, modules }`。模块最多 64 项，各含 `name`、`version`、`install`、`verify` |
| 发起实验 | 同一路径传另一个 UUID、`kind: "submit"`、相同清单和已复核的 `command`，可传文件名到文本的 `files` 映射。可用 `requireMode` 确保隔离模式未变 |
| 查询与停止 | `GET E/tasks` 恢复最近 100 次，轮询 `GET E/tasks/{task}` 取得 `state`、日志尾部和产物名。状态包括 `running`、`succeeded`、`failed`、`cancelled`、`interrupted`。调用 `POST E/tasks/{task}/cancel` 后继续查询，`/retry` 仅重送原输入。中断时先确认是否已有副作用 |
| 下载或发布 | `GET E/tasks/{task}/artifacts/{name}` 下载私人结果。对同一产物的 `/publish` 发 POST 后，从项目 `/execution/published/{task}/{name}` 下载不可变副本。它是个人实验快照。要求正式执行证据时使用项目固定工具 |
| 生命周期 | `POST E/actions/{action}` 支持 `attach`、`lab`、`stopLab`、`stop`、`release`、`delete`。仅在用户核对影响并明确要求删除后向 `delete` 提交 `{ confirm: 环境UUID }` |

### 让同一工具出现在项目目录中

部署者使用 `FERAE_EXECUTION_SOCKET` 连接执行服务，通过受信任的 `FERAE_EXECUTION_TOOLS_FILE` 配置服务端绑定。普通固定程序声明 `binding: { user_id, project_id }`、真实 `environmentId`、对外别名 `environment`、`requireMode`、`enabled`、`tool`、`version`、`program`、固定 `args`、有序 `inputNames` 与 `inputKinds`、输出文件 `output` 和产物类型 `kind`。客户端只能提交已登记的工具绑定和版本输入。公开别名不能替代私有环境 UUID。配置文件、命令和可执行参数均不能由浏览器、模型或插件清单动态写入。

更换实际环境时不能在同一工具版本和别名下悄悄替换 UUID。使用新的版本或新别名，并核对新权限。保留旧部署的核对和取消通道，直到已派发任务完成。项目运行通过 [Run 和事件接口](#项目目录运行与取消) 观察。Agent 程序的回执通过私有的 `/agent-runs/{id}/execution` 读取。个人实验的 `task` ID 不可用于这两个入口。

## 原生编辑器交接与审查

使用 `/native-sources` 管理本人在项目内的私有 Markdown 或 Notebook 工作副本。它有自己的 `artifact_id`、数字 `version` 和不可变 `version_id`。不能把这些 ID 填进项目工具输入。处理已有项目产物时，先用 `project.version(id)` 和 `project.download(id)` 读取原始字节，编辑后用 `project.commit(base, bytes, key)` 保留父版和输入版本。

下面是 UTF-8 小文件的手动交接示例。用户确认回传前保存交接 ID、原文件名、基线版本和摘要。对于选中的本地文件，按原字节编码成标准 Base64，不要重新序列化 Notebook 或丢弃未知字段。源文件上限是 8 MiB。

```js
function sampleBase64(text) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
}

export async function openNative(client, projectId) {
  const filename = 'review.md'
  const base = await postJSON(client, '/native-sources', {
    project_id: projectId, filename, channel: 'manual',
    content_base64: sampleBase64('# 待复核\n'),
  })
  const path = '/native-sources/' + base.artifact_id
  const session = await postJSON(client, path + '/handoffs', {
    version: base.version, channel: 'manual',
  })
  return { path, base, filename, session }
}

export function finishNative(client, { path, filename, session }) {
  return postJSON(client, path + '/handoffs/' + session.id + '/return', {
    filename, content_base64: sampleBase64('# 已复核\n'),
  })
}
```

- 打开 `GET /native-sources?project_id={projectId}` 和 `GET /native-sources/{id}` 恢复列表、历史、未完成交接和依赖。下载固定版本使用 `/{id}/versions/{version}`，对照 `X-Version-Id`、`X-Source-SHA256`。新建时可用 `inputs` 引用本人在同项目中的来源版本。上游变化时 `stale` 提示需要复核，服务不会擅自重跑。
- 手动回传后按 `outcome` 区分 `published`、`unchanged`、`conflict`。重复提交保持交接和正文一致即可取回原结果。发生冲突时下载当前头和冲突副本，保留本地修改并从新头发起另一份交接。找不到会话或失去项目权限时停用回传按钮。
- 使用 `channel: "workspace"` 时先核对可用的工作区。对支持服务端保存检测的工作区，用 `GET /{id}/handoffs/{session}/save` 查看稳定候选，确认后只向 `/return` 提交 `{ sha256 }`。使用个人执行环境的 `execution_id` 时按该环境接口取文件，普通浏览器不获取 SSH 权限。
- `GET /{id}/edit-context` 查询保护对象。向 `/{id}/edit-boundaries` POST `{ version_id, kind, object_id }` 设置保护，重新定位时带规则 `id`。标记为 `needs_confirmation` 的位置需用户核对。解除时使用 `DELETE /{id}/edit-boundaries/{boundaryId}`。命中保护会阻止 Agent 发布。
- `POST /native-sources/agent` 传 `project_id`、`instruction` 和 `target`，新建用 `{ filename }`，继续用 `{ artifact_id, version }`。继续编辑时会把整个源文件连同输出和附件发给已授权的模型。先提示用户并核实提供方。断开请求会请求取消模型调用，恢复时查原文件历史。这是交互请求，不返回可订阅的公共 Run ID。

## 独立 Workbench

独立服务适合由可信操作者托管单独工作区。它默认监听回环地址，服务本身不提供产品网页。依赖 Node 24。签发给独立账户的令牌只在该服务使用。保留主服务与独立服务各自的原点、存储和客户端。命令在服务端源码根目录运行。

```sh
npm ci
npm run workbench
```

默认使用 `http://127.0.0.1:4370`。可用 `WORKBENCH_HOME` 和 `WORKBENCH_PORT` 选择状态目录和端口。默认账户的令牌文件为该目录中的 `access.key`，默认目录为 `work/agent-workbench`。多账户使用 `WORKBENCH_ACCOUNTS` 指向权限受限的 JSON 文件。客户端从自己的可信渠道获得当前账户令牌。不要把整份账户配置或令牌文件放到静态目录。

以下为独立的 Node 端示例。使用 `@ferae/client` 的 `connectWorkbench`，默认本地工具的 `outline` 模板不需要模型。不要通过主服务的 `client.request` 发送独立令牌。

```js
import { connectWorkbench } from '@ferae/client'

export async function startWorkbench(token) {
  const api = 'http://127.0.0.1:4370/api/v1'
  const headers = { Authorization: 'Bearer ' + token }
  async function create(path, title) {
    const response = await fetch(api + path, {
      method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    })
    if (!response.ok) throw new Error('创建失败 ' + response.status)
    return (await response.json()).id
  }
  const space = await create('/workspaces', '独立写作')
  const session = await create('/workspaces/' + space + '/sessions', '复核建议')
  const bench = connectWorkbench({ api, space, session, headers })
  const template = (await bench.catalog()).templates.find(t => t.name === 'outline')
  if (!template) throw new Error('服务未提供写作模板')
  const base = await bench.save({
    name: 'chapter.md', media: 'text/markdown', base: null,
    content: '她把地图放在桌上。\n',
  })
  const task = await bench.start({
    template: template.name, tools: template.tools,
    goal: template.example, inputs: [base.id],
  })
  return { bench, space, session, base, task }
}
```

保存 `space`、`session`、`task.id`。重启客户端后重新获取凭据，再用相同 ID 构造 `connectWorkbench`。待审任务可按以下顺序操作。

1. 调用 `bench.events(task.id, after, signal)` 读取 SSE。首次 `after` 为数字 0，处理后记录事件的 `seq`，断线用同一任务和最后已处理的序号接续。另一个方法 `bench.subscribe(id, signal)` 轮询状态变化。
2. 取 `const latest = await bench.task(task.id)`。状态从 `queued` 进入 `running`。本例在 `waiting` 暂停，`latest.steps[0].inputs` 应固定为保存时的版本。用 `bench.artifact(task.id, 0)` 和索引 1 读取候选。通过 `GET /workspaces/{space}/versions/{baseId}/diff/{candidateId}` 比对。
3. 用户决定后调用 `bench.review(task.id, candidateId)`，或传 `null` 拒绝全部建议，原头保持不变。核对 `bench.task(task.id)`、`accepted` 和 `bench.project()` 的 `heads`。用户手动保存使用 `bench.commit(base, text)`，以旧版本为基线检查并发。
4. 调用 `bench.cancel(id)` 请求取消，再读取 `cancelled`、`failed` 或 `succeeded` 终态。遇到 `interrupted` 时先核对外部程序是否已执行。只有用户明确同意再次执行后才使用 `bench.resume(id, { confirmRetry: true })`。

`GET /extensions` 返回登记的扩展，`GET /catalog` 返回当前可用的工具、模板和环境。独立环境的可信程序由宿主登记。本地执行没有面向不可信程序的隔离保证。不要把插件、模型或用户上传的任意命令交给宿主。独立服务的公开机器契约在 `GET /api/v1/openapi.json`。
