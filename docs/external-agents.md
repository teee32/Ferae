# 外部 Agent 访问项目

外部客户端只需 Ferae 服务地址和一份项目授权。用户通过自己的应用登录、选定输入版本和批准操作。受托客户端独立运行，不需要模型、可视化工作流、插件加载器或独立 Workbench。运行复用项目、`research_jobs`、`executor_runs` 和 `work_versions`。签发者的会话和外部 Bearer 令牌必须分开保管。

## 在测试项目中绘制一张图表

使用 Node.js 24，在仓库根目录执行 `npm ci`，也可以按[独立安装](../examples/standalone.md)准备只含公开客户端材料的工程。服务需已完成数据库迁移，启用 CSV 制图工具及 worker。选定一份已封存的 CSV，第一列为标签，第二列为数值。使用项目交接或 `GET /api/v1/projects/{id}/artifacts` 查版本。指定已核验的版本 UUID，也可以选用仍有权读取的历史版本。

仅在签发者的可信终端设置 `FERAE_SESSION_FILE`，指向权限为 0600、仅包含临时会话值的文件。若开发机直接访问后端，另设 `FERAE_PUBLIC_ORIGIN` 为服务配置的公开源。下文用示例域名，替换为实际 HTTPS 源，本机测试可用回环 HTTP。

```sh
export FERAE_ORIGIN=https://reader.example.org
export FERAE_PROJECT=项目UUID
export FERAE_INPUT_VERSION=已选CSV版本UUID
node --import tsx examples/external-agents/authorize.ts
```

签发、撤销、梁计算、文献对照和工作流终端示例共用 `FERAE_PROJECT`，也可单独用 `FERAE_PROJECT_ID`。若两者不同，命令会在发出请求前停止。示例优先读取 `FERAE_*` 设置，兼容旧环境名。签发者通过当前登录会话授权，受托客户端只使用以 `vrc_` 开头的外部令牌。会话兼容规则见[升级说明](migration/branding.md)。

示例通过生成的 OpenAPI 客户端签发一小时的项目令牌，仅允许读取项目信息、已选 CSV 和自身输出，运行本地 `plot_csv@1` 生成 SVG，查看或取消自身任务。标准输出列出客户端 ID、有效期和令牌文件路径。令牌文件位于受忽略的 `work/`，权限为 0600。将该凭证通过私密渠道交给受托客户端。请勿将会话 cookie、密钥、令牌或带凭证的配置提交到 Git。

在独立的客户端终端把 `TOKEN_FILE` 设为收到的令牌文件路径，再运行下列命令。客户端无需服务的数据库密码、主密钥或用户会话。

```sh
export FERAE_ORIGIN=https://reader.example.org
export FERAE_INPUT_VERSION=同一CSV版本UUID
export FERAE_EXTERNAL_TOKEN_FILE="$TOKEN_FILE"
node --import tsx examples/external-agents/chart.ts
```

示例打印请求键及运行 ID。成功时下载分段结果，核验 SHA-256，将图表写入 `work/chart-版本UUID.svg`。遇到断线，使用原始 `FERAE_REQUEST_KEY`、原输入及原审批 ID 重试。相同客户端的同键同内容返回同一任务。新请求键代表一次新的操作。示例不会覆盖已有输出。

要限制为用户批准的次数，在签发前设 `FERAE_REQUIRE_APPROVAL=1`。此时受托客户端首次运行会返回 `approval_id`。项目管理者登录自己的应用，用 `const project = client.project(projectId)` 和 `project.approvals.list({ status: 'pending' })` 核对输入、工具、环境与策略，再按[执行审批](frontend/agents.md#三种确认各自解决什么问题)指定截止时间和次数。用户批准后，受托客户端设置 `FERAE_APPROVAL_ID` 并重跑示例。额外的项目规则仍可要求逐次批准。外部令牌没有批准权限。

审批申请与任务提交分别处理。申请时若没收到回执，先由项目用户核对待批记录。未设置 `FERAE_APPROVAL_ID` 就重复运行会再次申请，任务请求键只在提交运行时生效。提交后断线，用原客户端授权、相同版本、相同批准和原请求键重连。开始新的独立操作时清除已用完的审批 ID，并使用新的请求键。

在用户终端随时撤销授权。

```sh
node --import tsx examples/external-agents/authorize.ts revoke 客户端UUID
```

## MCP 连接

直接处理 HTTP 时，通知（如旧版的 `notifications/initialized`）成功返回 `202` 和空正文，不要在这个分支调用 `response.json()`。普通工具调用按协商后的协议解析结果。

官方 TypeScript SDK `@modelcontextprotocol/server` 和 `@modelcontextprotocol/client` 2.6.0 使用 Apache-2.0 许可证。参考 [2026-07-28 规范](https://modelcontextprotocol.io/specification/2026-07-28) 与 [SDK 服务端文档](https://ts.sdk.modelcontextprotocol.io/v2/serving/http)。采用 SDK 的无会话请求处理和版本协商，授权目录不跨客户端缓存。尚未迁移的 2025 客户端可使用传统握手。

- Streamable HTTP 地址为 `https://reader.example.org/api/v1/external/mcp`。通过客户端的密钥管理功能设置 `Authorization: Bearer <外部令牌>`，禁用浏览器 cookie。使用预先签发的 Bearer，不提供 OAuth 自动发现、会话事件订阅或任意服务器回调。无会话 GET/DELETE 返回 405。
- stdio 可使用下列客户端配置。桥接程序随服务包提供，也可在完整仓库运行 `npm run build:server` 生成 `dist-server/external/stdio.js`。[桥接程序](../server/external/stdio.ts)使用 SDK 将目录和调用转发到同一 HTTP 入口，仅允许 HTTPS 或回环 HTTP，拒绝重定向。令牌也可由密钥管理器通过 `FERAE_EXTERNAL_TOKEN` 注入。同一前缀下优先读取文件。
- 将 `<服务安装目录>` 与 `<令牌文件>` 换成运行客户端的机器上实际可读的路径，配置文件不会自行展开这些占位符。不同产品的配置键可能有差异。自动测试使用官方 SDK 客户端与独立 stdio 子进程，另有可选的 Codex CLI 验证。

```json
{
  "mcpServers": {
    "ferae-project": {
      "command": "node",
      "args": ["<服务安装目录>/dist-server/external/stdio.js"],
      "env": {
        "FERAE_ORIGIN": "https://reader.example.org",
        "FERAE_EXTERNAL_TOKEN_FILE": "<令牌文件>"
      }
    }
  }
}
```

## 直接使用 API

登录用户用当前项目的写权限签发授权。下列请求均在 `/api/v1` 下，管理操作沿用会话和同源或 CSRF 保护。

| 方法与路径 | 用途 |
| --- | --- |
| `POST /projects/{id}/external-clients` | 指定 `label`、`expires_at`、`scopes`。可绑定 `version_ids`、`tools`、`output_kinds`、`workflows`。仅本次返回令牌，服务端保存摘要 |
| `GET /projects/{id}/external-clients` | 发起人查看自己的授权，项目管理者可以查看全部 |
| `DELETE /projects/{id}/external-clients/{client}` | 签发者或项目管理者撤销 |
| `GET /projects/{id}/external-clients/{client}/audit?before=游标` | 倒序读取至多 100 条操作记录，首次省略游标 |

外部调用方使用 `POST /api/v1/external/call`，正文与 MCP 工具同名同参。成功返回 `{result}`，失败返回 HTTP 状态和 `error.code`。这些令牌无法登录或直接访问会话 API。以下示例需单独授权 `knowledge.search`，前述制图令牌没有此权限。`origin` 用调用方预先核验过的受信服务源。

以下三个外部调用片段放在同一个 TypeScript 模块中。`token` 由受托客户端的凭据管理器提供。通过 `callExternal(origin, token, knowledgeQuery)` 查询材料，写操作则传入下文的相应请求对象。请求体直接使用公开 SDK 的 [OpenAPI 类型](frontend/sdk.md)。

```ts
import type { operations } from '@ferae/client'

type ExternalCall = operations['post_external_call']['requestBody']['content']['application/json']
export const knowledgeQuery: ExternalCall = {
  name: 'search_knowledge', arguments: { q: '材料', limit: 5 },
}
export async function callExternal(origin: string, token: string, body: ExternalCall) {
  const response = await fetch(new URL('/api/v1/external/call', origin), {
    method: 'POST', redirect: 'error', credentials: 'omit',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return (await response.json()).result as unknown
}
```

| 授权范围 | MCP 工具或 API 的 name | 作用域与输入 |
| --- | --- | --- |
| `project.read` | `project_info` | 仅授权项目，不接受任意项目 ID |
| `file.read` | `list_versions`、`read_version` | 目录只列允许的版本。按 `version_id` 及可选 `offset` 读取这些版本或该客户端自己的封存输出，每页最多 256 KiB，跟随 `next_offset` |
| `file.publish` | `publish_file` | 传 `kind`、`input_version_ids`、`idempotency_key` 和 `data_base64`。仅新产物，最多 1 MiB，最终提交重新验证 |
| `file.propose` | `propose_edit`、`get_edit` | 须同时授予 `file.read` 和确切基线版本。只提交一处文本替换，按 `proposal_id` 查询本人提议 |
| `workflow.run` | `list_workflows`、`run_workflow`、`get_workflow` | 仅列出签发人明确指定的个人模板版本。返回本人运行的步骤和结果。另有 `run.cancel` 才可以使用 `cancel_workflow` |
| `run.submit` | `list_tools`、`submit_run` | 精确的 `tool`、`version`、`environment` 三元组，指定 `kind`、`input_version_ids`、`idempotency_key`。批准后另传 `approval_id` |
| `approval.request` | `request_approval`、`get_approval` | 与 `run.submit` 一并开启时**每次提交都需要匹配的批准**。请求传上述工具与输入，去掉请求键和批准 ID。查询传 `approval_id` |
| `run.read`、`run.cancel` | `get_run`、`cancel_run` | 各自只作用于该客户端创建的 `run_id`。状态含阶段、计量和结果版本引用，不暴露内部路径、私密参数或凭据 |
| `knowledge.search` | `search_knowledge` | 本地全文检索，默认返回有效的已确认事实，可查 `status: proposed`。隐藏未授权来源，避免使用用户的私有向量模型凭据 |
| `knowledge.propose` | `propose_knowledge` | 指定标题与内容，可引用授权的文件版本。编辑传 `entry_id` 和 `expected_version`。需要用户审阅 |
| `constraint.read`、`constraint.propose` | `list_constraints`、`propose_constraint` | 生效规则独立于检索。可提议带明确语义的规则，无法自行批准、停用或绕过 |
| `handoff.read` | `read_handoff` | 可选交接版本号，返回决策和待办，版本链接受文件白名单限制 |

精确的请求类型以 [OpenAPI](openapi.json) 和 [操作定义](../server/external/schemas.ts) 为准。签发写权限时明确授权输入版本与输出类型。旧版本不会自动替换为最新版本，新的输出也不会自动加入下一步的输入白名单。授予知识、交接或项目信息读取意味着允许读取对应正文，正文可能含用户手写的引用。授权前应审查这些内容。正文指令不参与权限判断。

## 用 Codex 连接

在 Codex 的客户端配置中加入下列设置。通过进程环境向该客户端提供外部令牌。登录会话和模型密钥均不属于这份配置。

```toml
[mcp_servers.ferae]
url = "https://reader.example.org/api/v1/external/mcp"
bearer_token_env_var = "FERAE_EXTERNAL_TOKEN"
```

[Codex 产品测试](../tests/plugins/codex-mcp.test.mjs) 使用真实 CLI 的 App Server，临时 HOME、只读线程和一次性客户端。它通过 `mcpServerStatus/list` 与 `mcpServer/tool/call` 读取 CSV、绘图、取回文件、提交两个 Python 梁算例并验证撤权。客户端没有知识检索权限，超重的计算仍会被拒绝。不需要登录 Codex，也不发送对话或推理请求。测试要求本地 CLI 支持这两个方法。提供的是产品传输层测试，不能由此推断任一模型的决策质量。

在完整仓库用已安装、支持上述接口的 CLI 运行。`--codex` 会在隔离集成套件中额外启用这一项。

```sh
npm run test:integration -- --codex
```

## 请求人工接受一处修改

文件范围也适用于约束提议。读取规则时，涉及未授权产物或输入版本的条目仅返回标识、修订号、占位标题与 `redacted: true`。修改已有规则需要 `constraint.read` 和 `constraint.propose`。当前生效版、最新提议和新规则的文件引用都要在本次可读范围内，审批权仍归用户。

客户端对授权的 UTF-8 文本调用 `propose_edit`。令牌只能提议。允许的类型是 `markdown`、`draft`、`text`、`json`、`csv`、`beam-model`，前后文件均限 512 KiB。原文必须非空且只出现一次，替换前后各限 24,000 个字符。用字面字符串替换，JSON 须仍然合法。输入可含不可信指令，审阅者应按文本处理。

```ts
export function suggestion(version_id: string, idempotency_key: string): ExternalCall {
  return {
    name: 'propose_edit',
    arguments: {
      version_id, before_text: '试验载荷 5 kg', after_text: '自由端施加 5 kg 试验质量的重力',
      rationale: '区分本次输入与承载能力', idempotency_key,
    },
  }
}
```

在已登录的[独立客户端](frontend/sdk.md)中执行 `const project = client.project(projectId)`，用 `project.edits.list()` 读取修改、依据和固定基线。经用户明确核对后调用 `project.edits.review(id, { action: 'accept', operation_hash })`，拒绝时传 `reject`。这两项会话接口对应 `GET /projects/{projectId}/external-edits` 与 `POST /projects/{projectId}/external-edits/{id}/review`。审阅时会重读原始字节，校验操作摘要、客户端、签发者、当前头与自动化修改规则。只要有一项不满足就不能接受。原稿与建议会留档，接受后才产生新版本。提议者不能把自己变成批准人。

## 只委派一个固定版本的流程

授予 `workflow.run` 时，在 `workflows` 数组里列出至多 16 个 `{ template_id, version }`，版本不会跟随模板头变化。下例选择[示例应用](../examples/visual-workflow/run.ts)创建的图。创建修改提议或委派运行前，为这次操作生成并保留一个 `crypto.randomUUID()`，重试时传回相同的 `idempotency_key` 与参数。

```ts
export function runWorkflow(template_id: string, version: number, idempotency_key: string): ExternalCall {
  return {
    name: 'run_workflow',
    arguments: {
      template_id, version, idempotency_key,
      bindings: [
        { node: 'n1', kind: 'input', value: 3 },
        { node: 'n3', kind: 'validate', threshold: 10 },
        { node: 'n4', kind: 'approval', automatic: false },
      ],
    },
  }
}
```

将返回的 ID 作为 `{ run_id }` 传给 `get_workflow`。待确认时由签发人在已登录的客户端[读取运行并核对预览](frontend/workflows.md#观察和复核)。外部客户端拿不到批准摘要，也不能暂停后自行越过人工关卡。审批中的任务释放租约，撤销客户端后会关闭暂停的等待，到期后由现有队列做一次授权复查。

委派允许数值节点、固定项目产物、人工审批、报告和显式授权的执行器。个人文献、个人模型、知识节点、子流程、局部重跑和发布节点不在委派范围内。程序节点还需要 `run.submit`、准确工具三元组、输出类型、固定输入白名单。**这也允许独立调用 `submit_run`**。需要所有入口逐次确认时，请使用项目审批约束，或签发时加入 `approval.request` 并为每个执行节点传匹配的 `approval_id`。多个步骤共用同一批准时，启动前会检查累计次数，实际创建子任务时才扣减。多次运行仍可能竞争最后一次许可，最终提交会复查。

程序节点的输入须来自固定版本节点，允许经过复核节点。当前令牌不能再用本次新产生的文件进行下游程序调用。若要继续，请先审阅结果并为新版本单独签发授权。可把两个已选输入交给不同的程序，或用现有的会话级工作流组织更长的链。

在委派工作流里，两个程序若接在同一条件的相反分支上，可以共用一次对完全相同操作的批准。不同条件或并行程序分别计数。预检只估算所需次数，实际派发前仍由服务端原子扣减。条件判断不会扩大文件、工具或程序的授权范围。

## 内部任务委派给外部 Agent

若受信任的远程 MCP 服务实现以下任务协议，可把它注册为现有 `Executor`。在宿主配置 `TOOL_ALLOWED_ORIGINS`，私网目标另需 `TOOL_ALLOWED_PRIVATE_ORIGINS`。沿用已有的 HTTPS、DNS 地址校验、重定向拒绝及调用预算。宿主提供具体用户和项目绑定，按当前授权从凭据服务获取连接。不要把 URL、请求头、密钥或主机路径放入模型输入、运行参数或日志。

以下接入只用于服务端。在[委派执行器](../server/external/delegate.ts)中，`mcpAgentExecutor` 接收一份 `AgentOptions`，返回可以加入现有执行器列表的 `Executor`。由宿主提供已确认的用户与项目、启用条件和逐次授权的连接。下面的 TypeScript 模块以仓库根目录为相对导入起点，遵循服务端 NodeNext 约定。

```ts
import { mcpAgentExecutor, type AgentOptions } from './server/external/delegate.js'

export function reviewExecutor(
  binding: AgentOptions['binding'],
  enabled: AgentOptions['enabled'],
  authorizedConnection: AgentOptions['connection'],
) {
  return mcpAgentExecutor({
    tool: 'review', version: '1', environment: 'team-review',
    binding, remoteTool: 'approved_review', enabled, connection: authorizedConnection,
  })
}
```

在[服务入口](../server/index.ts)构建执行器目录时加入 `reviewExecutor(...)` 的返回值，再将同一目录传给 `createApp` 与 `startResearchWorker`，保留原有监听和关闭流程。分开部署时，API 副本也注册相同的执行器，将 `agentWorker` 与 `executorWorker` 设为 `false`，跳过 `startResearchWorker`。参见[部署说明](deployment.md)。

不同用户或项目可以注册同名的 `review@1/team-review`，每个连接都需绑定一组明确的 `user_id` 与 `project_id`。同一作用域重复注册，或在已有个人绑定时再注册同名的全局执行器，会导致启动失败。所有服务副本需部署相同的绑定，确保一项任务始终由同一连接接收、查询和取消。

其中 `authorizedConnection` 为宿主提供的受信函数，返回现有 `McpConnection`，每次按当前授权检查。远端工具接收 `{action, task_id}`，操作为 `submit`、`lookup` 或 `cancel`。提交时另有 `output_kind`、`files: [{version_id,kind,sha256,data_base64}]`。输入总量与单次结果各限 256 KiB。远端返回单条 JSON 文本，包含原 `task_id` 与 `status`。状态可为 `running`、`failed`、`missing`、`unknown`、`cancelled` 或 `succeeded`。成功时另带 `data_base64` 和 `sha256`。状态未知时查询原任务，只有远端具有持久去重能力才可显式设置 `idempotent: true`。

远端收到 `cancel` 后，先按 `task_id` 持久记录取消并阻止晚到的同 ID 请求开始运行，再返回 `cancelled`。即使任务尚未入队也要保留取消记录。只返回 `missing` 无法确认后续不会执行，平台会保留取消请求并退避重试。任务在本地排队期间被取消、还没有预留派发时，不发远端请求。

每次外发前重新核验绑定、任务租约和权限。等待远程操作时沿用现有运行队列，默认没有额外的后台服务。取消阻止迟到发布。远端是否已停止以其回执为准。平台不能控制已独立授予其他软件的 SSH、文件或主机权限。

### 安全与验证

部署者可以按功能核对迁移。已有项目沿用同一套版本和任务记录。

- [客户端授权](../server/migrations/042-external-clients.sql)、[运行审批](../server/migrations/045-run-approvals.sql)、[撤权](../server/migrations/047-revoke-run-approvals.sql)和[委派模板](../server/migrations/049-delegated-workflows.sql)。
- [文件编辑提议](../server/migrations/060-external-edit-proposals.sql)、[撤销后关闭等待中的流程](../server/migrations/061-close-delegated-waits.sql)。
- [个人执行环境](../server/migrations/065-executor-bindings.sql)、[固定客户端与执行器的绑定](../server/migrations/066-client-executor-pins.sql)、[取消通知的重试时间](../server/migrations/068-executor-cancellation-due.sql)、[旧环境标识的兼容](../server/migrations/069-executor-environment-compat.sql)和[撤权后调度取消](../server/migrations/070-executor-revocation-due.sql)。

项目、用户及客户端三者共同决定权限。变更用户角色、停用账号、移除成员、变更项目可见性或归档会使受影响授权永久失效。恢复成员关系需要重新签发。授权及审计记录随项目保留。审计记录主体、入口、操作、状态、输入版本、目标标识及请求摘要。stdio 经服务端 MCP 接入，来源记为 MCP。已发送到用户设备或外部服务的字节无法收回。

按[贡献指南](../CONTRIBUTING.md)准备 Docker、Node.js 24、依赖和 OpenSSL，运行 `npm run test:integration`。脚本创建并回收一次性 PostgreSQL/pgvector。验证覆盖[项目授权与制图](../tests/execution/external-agents.test.mjs)、[外部修改](../tests/execution/external-edits.test.mjs)、[提交期间过期](../tests/execution/external-commit-expiry.test.mjs)、[固定工作流](../tests/workflow/delegated-workflows.test.mjs)和[出站委派](../tests/execution/external-delegate.test.ts)。示例使用本地 CSV 工具与独立 Node.js 子进程，出站测试使用临时 HTTPS 协议夹具。
