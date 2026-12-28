# Agent、工具与项目产物

[前端接入](README.md) · [SDK](sdk.md) · [工作流](workflows.md) · [OpenAPI](../openapi.json)

[独立纯文本模型的个人记忆](memory.md)在 `tasks[i].memory` 控制。多节点分别选择，含记忆的结果不能通过 `share_from` 流出。使用任务的 `run_id` 读取 `agent_job` 回执。

以下 HTTP 路径相对 `/api/v1`。已有会话的浏览器可以使用 `@ferae/client`。先执行 `await client.auth.me()` 并确认返回了当前用户，再调用 `client.project(projectId)`。切换账号时关闭旧客户端、丢弃私有缓存和未提交的确认。

## 选择入口和保存标识

| 用户的目标 | 提交 | 保存与恢复 | 结果可见范围 |
| --- | --- | --- | --- |
| 围绕指定资料版次提问、查看研究步骤 | `POST /jobs`，`kind: "research_task"` | `job.id`，`GET /jobs/{id}`、`/steps`、`/events` | 请求者，仍需具备来源权限 |
| 单个 Agent 或有依赖、预算和确认的多个节点 | `POST /projects/{projectId}/agent-groups`，单节点也用这个入口 | `group.id`、`tasks[].key`、`tasks[].run_id`、`revision`、`event_cursor` | 发起人私有。项目管理员也不能查看其他人的组、指令或执行日志 |
| 运行已登记的项目工具 | `POST /runs` | `run.id`，`GET /runs/{id}`、`/events` | 有项目读权限的用户可见公开运行摘要，取消由发起人操作 |
| 多次复用固定步骤或图，选择已有 Agent 产物作为输入 | [工作流](workflows.md) | 模板 ID、模板版本、每次运行的 Job ID | 私有流程记录。正式发布的版本按项目权限读取 |

私有节点的 `run_id` 只用于 `/agent-runs/{run_id}/steps` 和 `/agent-runs/{run_id}/execution`。普通 `/jobs/{id}`、`/runs/{id}` 及其取消和重试接口不会接管 Agent 节点。模板、图、项目运行和 Agent 组各有自己的提交入口。

## 跑通两节点协作

以下示例需要一个可写、未归档的测试项目、正在消费 Agent 队列的服务和可用的 `csv.stats`、`research.report`。它使用确定性工具，不需要模型密钥或 Linux 执行服务。先选取已登录账号可访问的项目。把以下代码放进独立前端的 ES 模块。

```js
import { createFeraeClient } from '@ferae/client'

export async function openProject(projectId) {
  const client = createFeraeClient()
  const session = await client.auth.me()
  if (!session.user) throw new Error('请登录')
  return { client, project: client.project(projectId) }
}

export async function prepareInput(project, saveKey) {
  const { tools } = await project.agents.options()
  for (const name of ['csv.stats', 'research.report']) {
    if (!tools.some(t => t.tool === name && !t.installation_id)) {
      throw new Error('当前项目不可用的工具 ' + name)
    }
  }
  return project.save({ kind: 'csv' }, 'day,reading\n1,2\n2,4\n', saveKey)
}

export function startReport(project, csv, groupKey, approvalId) {
  return project.agents.start({
    goal: '统计已选文件并生成报告',
    max_concurrency: 2,
    tasks: [
      {
        key: 'stats', kind: 'tool', goal: '统计每一列', tool: 'csv.stats',
        input_version_ids: [csv.id], approval_id: approvalId,
      },
      {
        key: 'report', kind: 'tool', goal: '列出统计结果和版本引用',
        tool: 'research.report', depends_on: ['stats'],
        share_from: ['stats'], approval: true,
      },
    ],
  }, groupKey)
}
```

1. 从 `await openProject(projectId)` 取出 `client` 和 `project`。为保存文件和创建任务组各生成一次 `crypto.randomUUID()`，分别作为 `saveKey`、`groupKey`。发送前将键和本次操作对应起来。
2. 执行 `const csv = await prepareInput(project, saveKey)`。这里的 `csv.id` 是封存的产物版本 ID，资料库的 `document_id` 不能直接填入。
3. 执行 `const group = await startReport(project, csv, groupKey)`。若项目强制审批，先按下节取得 `approvalId` 再传给第四个参数。收到 HTTP 202 后保存 `group.id`。网络中断时保持请求体和幂等键一致。同键不同内容返回 409 `idempotency_conflict`。
4. 读取 `await project.agents.show(group.id)`。只有需要核对[个人记忆](memory.md)的提交选择时才传第二个参数 `{ includeMemory: true }`。第一项成功后，`stats.result.text` 中的 JSON 应显示两条记录，`reading` 列均值为 3。节点结果的 `version_id` 指向 JSON 产物。第二项会等用户确认，下面演示如何持续观察并批准。

```js
export async function observe(project, id, signal, onEvent = () => {}) {
  const agents = project.agents
  const needsAttention = g => g.status !== 'running' ||
    g.tasks.some(t => t.status === 'waiting_approval')
  const snapshot = await agents.show(id)
  if (needsAttention(snapshot)) return snapshot
  let cursor = snapshot.event_cursor
  for await (const event of agents.watch(id, cursor, signal)) {
    if (BigInt(event.cursor) <= BigInt(cursor)) continue
    await onEvent(event)
    cursor = event.cursor
    if (['group', 'waiting_approval', 'plan_review'].includes(event.kind)) {
      const latest = await agents.show(id)
      if (needsAttention(latest)) return latest
    }
  }
  return agents.show(id)
}

export function approveReport(project, reviewed) {
  const node = reviewed.tasks.find(t => t.key === 'report')
  if (node?.status !== 'waiting_approval') throw new Error('请重新读取任务组')
  return project.agents.act(reviewed.id, {
    action: 'approve', task_key: node.key, revision: reviewed.revision,
  })
}

export async function readReport(project, group) {
  const node = group.tasks.find(t => t.key === 'report')
  if (node?.status !== 'succeeded' || !node.result?.version_id) return
  const bytes = await project.download(node.result.version_id)
  return new TextDecoder().decode(bytes)
}
```

调用 `const reviewed = await observe(project, group.id, signal)`，界面展示节点目标、输入和共享范围。只有用户点击确认后才执行 `await approveReport(project, reviewed)`。再次 `observe` 同一组，成功后将快照传给 `readReport`。返回 Markdown 文本，展示时禁用未受信任的 HTML 和危险链接。离开页面时用 `AbortController.abort()` 停止观察。该操作不会取消后台任务。

## 三种确认各自解决什么问题

| 检查 | 请求和生效时机 | 使用边界 |
| --- | --- | --- |
| 复核动态计划 | 规划节点设 `review_plan: true`。查看展开的图后，用当前组的 `revision` 发送 `resume` | 允许继续调度这个计划 |
| 确认节点 | 节点设 `approval: true`。节点进入 `waiting_approval` 后发送 `approve` | 发起人确认该节点目标与上下文。拒绝时取消该节点 |
| 项目执行审批 | `GET /projects/{projectId}/constraints` 查看当前规则。单独申请、由项目管理者批准后，把 `approval_id` 写入节点 | 绑定请求人、项目、工具、版本、环境、有序输入、产物类型和生效的约束修订。插件还要匹配安装、包与授权修订 |

例如项目要求每次执行 `csv.stats` 都要获批，发起人用上例的同一份输入申请。

```js
export function askForStatistics(project, csv) {
  return project.approvals.request({
    agent: { kind: 'builtin' },
    tool: 'csv.stats', version: '1', environment: 'local',
    input_version_ids: [csv.id], kind: 'json',
  })
}
```

管理者在自己的会话中用 `project.approvals.list({ status: 'pending' })` 查看申请。逐项确认后调用 `project.approvals.review(id, { action: 'approve', reason, expires_at, max_runs: 1 })`。其中 `expires_at` 是带时区的未来时间。可用 `reject` 拒绝待审申请，或对已批准的申请发 `revoke`，这两种请求只传 `action` 和 `reason`。发起人也能撤销自己的已批准授权。

- 查询 `project.approvals.list({ id })`，检查 `status`、`expires_at`、`used_runs` 与 `max_runs`。普通项目运行列在 `runs`，只有申请者能通过 `agent_runs` 看到私有 Agent 运行 ID。
- 未设项目审批规则时可省略 `approval_id`。一旦填写，服务会检查该批准。Agent 首次提交执行意图时消耗一次，断线核对和恢复同一意图不再扣次。确认失败后明确重试会重新检查可用次数。并发请求不能超额使用。
- 精确审批支持输入版本固定且只生成一份新产物的 `csv.stats`、`plot_csv`、`markdown_note` 及符合条件的插件工具。插件用 `agent: { kind: 'plugin', installation_id, package_id, grant_revision }`，其余 `tool`、`version`、`environment`、`kind` 取自所选工具，其中 `kind` 对应 `output_kind`。
- 动态共享输入、模型、编辑提案、stdio 调用和多文件输出无法使用这份精确批准。项目规则要求审批时会在执行前拒绝。申请项目运行时省略 `agent`，两种入口不能相互消费批准。规则里的禁止执行、保护范围和证据要求始终单独生效。

## 选择 Agent、模型与共享内容

`GET /projects/{projectId}/agent-options` 返回可用的 `tools`、`models` 和可选的 `skills`。没有写权限时不要呈现创建入口。服务会在派发、运行期间和提交结果前复核权限。执行期间停用插件、修改关键授权或撤销项目权限可能让任务失败或取消。

- 一个组有 1 至 32 个节点，最多 8 层。组并发度 `max_concurrency` 为 1 至 8，默认 3。节点 `key` 在组内唯一。依赖通过 `depends_on` 指定，`share_from` 必须指向显式依赖。仅设顺序时，上游正文和产物不会自动进入下游输入。
- `kind: 'model'` 填 `provider_id` 和 `expected_provider_revision_id`，分别取自模型选项的 `id`、`revision_id`。服务端任务需要可执行的临时授权或 Full 授权。Strict 模式的密钥留在客户端。不要将密钥、Cookie、凭据库内容放入提示、模板或任务负载。
- 选 `document_ids` 允许在已关联、已索引的资料中检索。若只允许读取确定的摘录，则提供 `source_blocks`，每项含 `source_block_id`、`document_id`、`revision_id`、`content_hash`。勿同时授权整份资料检索。项目交接填 `handoff: { version, fields: ['decisions', 'todos'] }`，字段按实际需要选择。
- 支持工具的模型可选 `model_tools`。允许 `library.search` 时必须选资料，允许 `csv.stats` 时明确给一份 CSV 版本。技能先用 `agents.previewSkill` 展示展开文本，再把返回的 `selection` 绑定到单独确认的模型节点 `skill`。文本技能和模型工具调用不能混用。
- `kind: 'summary'` 至少共享一个上游结果。无模型时使用确定性的汇编结果。要保存 Markdown 可指定 `output_kind: 'markdown'`。
- 动态团队用 `mode: 'dynamic'`。在 `tasks` 中只提交一个 `kind: 'plan'` 的协调模型，把用户选定的角色模板放在 `agents`。使用 `plan_format: 'select_roles'` 时必须开启 `review_plan`。模型只能选择预设角色，服务端补齐其必需依赖。审阅完整展开图后方可继续。具体节点仍按各自的授权运行。
- 预算可按组和节点指定 `model_calls`、`tool_calls`、`input_tokens`、`output_tokens`、`wall_seconds`。界面分开显示已核实的 `usage` 和计入额度的 `charged`，未收到回执的请求可能仍占用额度。

单份资料的研究任务另有简短入口 `project.research({ document_id, revision_id, provider_id, expected_provider_revision_id, question }, key)`。用 `client.jobEvents(job.id)`、`project.researchTask(job.id)` 和 `project.researchSteps(job.id)` 查看状态、原文证据与工具记录。定位依据应使用返回的来源块、修订和位置，不要把汇总文本当成原文。

## 状态、事件与恢复

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> waiting_approval
    pending --> ready
    waiting_approval --> ready: approve
    ready --> running
    running --> waiting_external
    waiting_external --> running: 核对回执
    running --> unknown
    unknown --> running: 核对原运行
    running --> succeeded
    running --> failed
    failed --> pending: 允许重试
    pending --> blocked: 依赖未成功
    blocked --> pending: 依赖恢复
    pending --> paused
    paused --> pending: resume
    ready --> cancelled
    running --> cancelled
```

图展示节点的常见转换。组状态有 `running`、`waiting_approval`、`paused`、`unknown` 和 `succeeded`、`partial`、`failed`、`cancelled`。部分成功时读取各节点，不要丢弃已发布的结果。恢复页面时可按 `GET /projects/{projectId}/agent-groups?before={id}` 向前翻页，每页至多 100 组，或直接按组 ID 查询。

- 刷新现状先取 `GET /agent-groups/{id}`，再带快照的 `event_cursor` 接入 `GET /agent-groups/{id}/events?cursor=…`。SSE 的 `Last-Event-ID` 优先。事件名为 `agent`、`complete`、`error`。进度事件只提供 `cursor`、`kind`、`task_key`、`stage`、`created_at`，最终结果要再查详情。
- 需要完整时间线时从上次成功处理的游标调用 `agents.history(id, cursor)`，每页最多 200 条。处理完成后推进到最后一个 `cursor`，按 `has_more` 继续。按组 ID 与十进制游标去重。不要把 64 位游标转成 JavaScript `Number`。
- `stream_interrupted` 时退避并重连同一组。收到 `complete` 后停止观察并重读详情。收到 `access_changed`、401、403 或失去访问权导致的 404 时关闭订阅并清除私有内容。切换会话后不自动重发旧命令。
- `POST /agent-groups/{id}/actions` 使用用户刚审阅的 `revision`。可对组或指定节点执行 `pause`、`resume`、`cancel`、`retry`。暂停组只阻止后续派发。未派发节点可用 `amend` 更新目标，`add` 携带新 `task` 追加工作。发生 `revision_conflict` 时重新展示差异，切勿自动替换修订号后批准。
- `unknown` 表示送达结果未明。按 `reconciliation.mode` 显示“核对回执”或“需外部核对”。`lookup` 仅查询，`lookup_or_replay` 只在幂等执行器明确确认缺失时按原 ID 重送。`unavailable`、`expired` 或 `retry_blocked_by` 出现时收起相关重试入口。不可核对的模型请求应由用户判断是否另起任务。
- 取消阻止后续发布，后台可能仍在按原运行 ID 等外部终止回执。不要把 `cancelled` 显示成远端进程已经退出。`cancellation_pending` 和 `PROJECT_HAS_AGENT_TASKS` 表示还有任务或清理需要处理，先核对原任务，必要时使用归档。删除项目会级联移除该项目下的协作记录。

## 产物、提案与编辑保护

`task.result` 可能只有 `text`，也可能包含 `artifact_id`、主 `version_id`、所有 `version_ids` 或待审的 `proposal_id`。项目产物的 ID 表示长期对象，版本 ID 指向不可变内容。用 `project.version(id)`、`project.head(artifactId)`、`project.download(id)` 读取封存版本、该产物的当前版本与字节。下载入口 `GET /artifact-versions/{id}/content` 支持 Range。调用 `project.provenance(id)` 获取来源图，`origin: "agent"` 可以出现在共享产物上，其他用户不能由此查看私有任务。

新汇编报告和 `markdown_note` 笔记使用绝对链接 `https://<服务主机>/api/v1/artifact-versions/{id}` 指向固定版本的只读元数据，读取仍需项目权限。要在本客户端打开引用，先核对受信任的服务地址、版本 ID、项目和 `input_version_ids`。历史 Markdown 的旧页面片段保持原始字节，可用版本记录中的输入 ID 直接定位。切勿向正文中的任意 URL 转送会话或授权。

要让 Agent 修改现有 Markdown，把 `edit_version_id` 同时放进 `input_version_ids`。内建 `writing.revise` 的 `context` 是候选全文。任务成功后读取 `agents.review(group.id, proposalId)`，展示差异、当前 `head_id` 和每项 `reason`。跳过 `protected`、`conflict` 项。用户确认后将选中项 ID 放进 `agents.accept(group.id, proposalId, { head_id, groups })`。返回的 `version` 才是新版本。若遇 `version_conflict`、`edit_blocked` 或 `constraint_violation`，重取当前头和保护规则，保留用户未确认的选择。

项目管理者可以用 `GET/PUT /artifacts/{id}/agent-protection` 管理从 1 开始的行区间，写入时带 `head_id`、保护 `revision` 和 `ranges`。对象级保护先读 `GET /artifacts/{id}/edit-context`，再向 `/artifacts/{id}/edit-boundaries` 提交原 `version_id`、`kind`、`object_id`。遵循返回的 `unit`。两套保护和项目约束同时作用于自动替换，选中差异也不会跳过封存时的复检。

## 从其他系统调用

- 插件工具需要同时选择同一行的 `installation_id`、`tool`、`version`、`environment`。根据声明按序提供输入。通过 `project.agents.execution(group.id, runId)` 查看执行记录和输出。多文件按名称与版本 ID 对照。一份未通过发布规则会使本次产物整体回滚。
- 需要把确认过的结果用于另一个操作时，使用[工作流交接](workflows.md#用-agent-的产物发布报告)。跨项目复用方法时仅移植结构，重新选择目标项目下的输入和授权。
- 独立 Workbench、插件及领域工具、Linux 环境、原生编辑和外部 Agent 的接入与撤权见[扩展协议](extensions.md)。要嵌入已审核的插件界面，见[隔离宿主](extension-host.md)。

收到 `tool_unavailable` 时重新加载选项。收到 `approval_required`、`approval_changed` 或 `constraint_unverified` 时展示缺失条件，请用户复核对应权限或证据。不要自动改选同名工具、放宽版本或重发审批。
