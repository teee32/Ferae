# 工作流、审批和复用

[前端接入](README.md) · [SDK](sdk.md) · [Agent](agents.md) · [扩展协议](extensions.md) · [OpenAPI](../openapi.json)

[个人经验](memory.md)经本人确认后可提出参数化工作流草稿。请用下述原有接口复核、保存和审批，个人记忆不会自动发布到项目方法库。

这里的 HTTP 路径相对 `/api/v1`，代码中的 `client.request` 使用完整路径。通过[登录和选择项目](agents.md#跑通两节点协作)取得已登录的 `client` 和 `project`。下面的 JavaScript 函数可以放进同一个独立的 ES 模块。示例需要可写的活动测试项目和消费研究队列的服务，不消耗模型额度。

| 入口 | 适用场景 | 保存的内容 |
| --- | --- | --- |
| `project.workflows`，对应 `/projects/{projectId}/visual-workflows` | 画布、分支、人工复核、使用 Agent 产物或调用执行器 | 项目内的名称、节点、坐标、边和并发度。启动时另传本次输入 |
| `/projects/{projectId}/workflows` | 从 CSV 图表任务或研究任务的真实原文检索步骤抽取参数 | 有版本的线性模板。复制到其他项目时重新绑定文件和文本 |
| `project.memory`，对应 `/projects/{projectId}/workflow-memory` | 个人记录验证过的方法，确认采纳后再转成模板 | 本人的方法笔记和可复用的图结构 |

两套模板按用户和项目隔离。本人仍有项目访问权时可读写自己的模板。项目成员无法仅凭模板 ID 读取别人的模板。一次运行是独立的 `kind: "workflow"` 作业。发起人的参数、步骤、决策和运行结果保持私有，读取仍受来源权限影响。执行器产生的项目运行和发布后的项目产物使用项目权限。不要把私有步骤的全文直接显示给其他模板使用者。

## 创建和运行一张图

以下例子把 4 的平方与上限 16 比较，请用户核对后生成一份私有报告。发送前为本次运行生成并保存一个 `crypto.randomUUID()`。网络中断时用原键和原请求重发 `startCheck`。创建模板和启动运行是两个独立操作。

```js
function chain(operations) {
  const nodes = operations.map((op, i) => ({
    id: 'n' + (i + 1), x: 220 * i, y: 0, op,
  }))
  return {
    concurrency: 2, nodes,
    edges: nodes.slice(1).map(({ id }, i) => ({
      source: nodes[i].id, target: id,
    })),
  }
}

export function createCheck(project) {
  return project.workflows.create({
    name: '数值复核',
    visual: chain([
      { kind: 'input' },
      { kind: 'tool', tool: 'square' },
      { kind: 'validate', cmp: 'lte' },
      { kind: 'approval', mode: 'manual' },
      { kind: 'report' },
    ]),
  })
}

export function startCheck(project, template, key) {
  return project.workflows.start({
    template_id: template.id, version: template.version,
    bindings: [
      { node: 'n1', kind: 'input', value: 4 },
      { node: 'n3', kind: 'validate', threshold: 16 },
      { node: 'n4', kind: 'approval', automatic: false },
    ],
  }, key)
}
```

先调用 `const template = await createCheck(project)`，再调用 `const job = await startCheck(project, template, key)`。保存项目 ID、模板 ID、模板版本和 `job.id`。模板的 `version` 固定本次图结构。作业快照的 `event_cursor` 用于恢复订阅，两者不能混用。

## 观察和复核

以最新快照的 `job.status` 为准。取消或结束后，`progress.stage` 仍可保留最后一个阶段（包括 `waiting_approval`）。仅在 `status === 'queued'` 且 `flows.pendingApproval(job)` 返回有效预览时显示批准操作。撤销、权限变化或终态都要移除旧按钮。刷新页面后重新读取快照。

```js
export async function nextDecision(project, id, signal, onSnapshot = () => {}) {
  const flows = project.workflows
  function inspect(job) {
    if (job.status === 'queued' && job.progress?.stage === 'waiting_approval') {
      return { job, review: flows.pendingApproval(job) }
    }
    if (!['queued', 'running'].includes(job.status) ||
        job.progress?.stage === 'paused') return { job }
  }
  const { job } = await flows.status(id)
  await onSnapshot(job)
  const current = inspect(job)
  if (current) return current
  let cursor = job.event_cursor
  for await (const update of flows.subscribe(id, cursor, signal)) {
    if (BigInt(update.event_cursor) <= BigInt(cursor)) continue
    await onSnapshot(update)
    cursor = update.event_cursor
    const decision = inspect(update)
    if (decision) return decision
  }
  const latest = await flows.status(id)
  await onSnapshot(latest.job)
  return inspect(latest.job) ?? { job: latest.job }
}

export async function privateReport(project, job) {
  if (job.status !== 'succeeded') throw new Error('运行尚未成功')
  const { items } = await project.workflows.steps(job.id)
  return items.find(s => s.pins.node === 'n5' &&
    s.status === 'succeeded')?.output?.report
}
```

1. 调用 `const { review } = await nextDecision(project, job.id, signal)`。用页面的 `AbortController.signal` 控制订阅。例中等待的是 `n4`，`review.preview.inputs[0].output.value` 应为 16。
2. 界面展示 `preview.op`、`binding`、`inputs`、`conditions`、`policy` 和适用的模型或授权信息。确认按钮只绑定这份 `review`。用户点击后调用 `await project.workflows.approve(review)`。拒绝本次运行可调用 `project.workflows.cancel(job.id)`。
3. 再次调用 `nextDecision`。检查返回的 `job.status`。成功后把这次返回的作业传给 `privateReport(project, job)`。报告应包含 16。多次确认的图要对每个待处理节点重复展示和确认。失去连接或离开页面时清除旧确认按钮。

原始接口为 `GET /jobs/{id}/visual-workflow`，返回 `job` 和 `decisions`。操作用相同路径的 POST。普通确认提交 `{ action: "approve", node, operation_hash }`。SDK 会复查项目、作业、游标、节点和操作摘要。409 `workflow_changed` 表示当前预览已失效。刷新后请用户重新核对。服务端只接受最近 15 分钟内仍有效、匹配当前操作的批准记录，作业停止前的确认不能用于重试。

### 执行器还要求项目审批时

如果 `review.preview.execution_approval` 存在，检查 `mode` 和 `request_id`。有权执行这张图不等同于拥有项目工具的执行授权。

1. 没有 `request_id` 时，用户核对当前输入后调用 `await project.workflows.requestExecution(review)`。原始操作为 `{ action: "request_approval", node, operation_hash }`。这一步仅为当前已经生成的有序输入申请执行权限。
2. 重新读取 `nextDecision`，从新预览获得 `request_id`。用 `project.approvals.list({ id: requestId })` 查询。项目管理者检查工具、环境、输入输出和次数后按[项目审批流程](agents.md#三种确认各自解决什么问题)批准或拒绝。此申请属于项目运行，省略 Agent 专用字段 `agent`。
3. 已批准时再次显示最新预览。用户确认后调用 `project.workflows.approve(freshReview)`。SDK 传入对应的 `approval_id`。项目规则、输入、提供方修订或审批变化时，以新的预览为准。不得默认为用户同意下一项。

## 用 Agent 的产物发布报告

[两节点示例](agents.md#跑通两节点协作)的 `report` 节点完成后，选择其 `result.version_id`。交接按当前项目内可读的版本引用，不能从 `source: "group"` 推断作者或执行经过。需要核验来源时查询 `project.provenance(versionId)`。接收公开项目运行的结果时，换用 `source: "external"` 和绑定 `{ node: "n1", kind: "handoff", run_id }`，该项目运行必须已经成功。

```js
export function createPublication(project) {
  return project.workflows.create({
    name: '复核后发布',
    visual: chain([
      { kind: 'handoff', source: 'group' },
      { kind: 'report' },
      { kind: 'publish' },
    ]),
  })
}

export function startPublication(project, template, group, key) {
  const node = group.tasks.find(t => t.key === 'report')
  if (node?.status !== 'succeeded' || !node.result?.version_id) {
    throw new Error('请先选择已完成的报告')
  }
  return project.workflows.start({
    template_id: template.id, version: template.version,
    bindings: [{ node: 'n1', kind: 'handoff', version_id: node.result.version_id }],
  }, key)
}
```

依次调用 `createPublication` 和 `startPublication`。等待 `nextDecision` 时会遇到发布操作。图中只能有一个最终发布节点。展示 `review.preview.inputs[0].output.report` 和来源，告知用户将创建项目可见的报告。用户允许后单独批准。成功时取最新 `job.result.published.version_id`，用 `project.version(id)`、`project.download(id)`、`project.provenance(id)` 查看新版本、下载内容和查看来源。发布前的节点确认不能代替发布确认。

## 画布、版本和重新运行

- 可用 `project.workflows.list({ limit: 20 })` 恢复模板和最近至多 20 次本人运行。用服务返回的 `next` 作为下一页模板的 `before`。读取指定版本用 `read(id, version)`，修改用 `update(id, { version, name, visual })`。遇到 409 `version_conflict` 时重取并对比。旧作业保留原图。
- 节点 1 到 32 个，边最多 96 条，并发度 1 到 4。节点 ID 为 `n1` 到 `n9999`，唯一且无前导零。坐标是画布位置。每个节点可设 `retries` 为 0 到 2。按输入输出类型连边，禁止环和重复边。条件边填 `when: "yes"` 或 `"no"`。重复数值操作用 `loop`，次数 1 到 32。子流程限单个数值输入、单个出口的计算和汇合图。
- `file` 绑定 `document_id` 和 `revision_id`。`csv` 接收该文件，绑定 `column`。`knowledge` 绑定 `q`，可传 `scope` 和显式 `selection`。`agent` 接收一个资料文件，可另接知识输入，绑定 `question`、`provider_id` 和 1 到 6 的 `model_calls`。运行需要当前模型执行授权。
- `version` 绑定 `version_id`。`executor` 消费按序连接的版本，绑定 `tool`、`version`、`environment`、`output_kind` 和可选 `approval_id`。从当前项目目录选择整行工具。含 `executor` 或 `publish` 的运行需要项目写权限。
- `approval` 只有在图允许 `mode: "authorized"` 且本次绑定明确选择 `automatic: true` 时才能自动通过。它只作用于该检查点。不要从模板继承对项目工具、模型或发布的授权。

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running
    running --> queued: 等待审批或子任务
    running --> paused: 暂停调度
    queued --> paused: 暂停调度
    paused --> queued: resume
    running --> succeeded
    running --> failed
    queued --> cancelled
    running --> cancelled
    failed --> queued: 允许重试
```

图中 `paused` 是界面状态，对应 `status: "queued"` 且 `progress.stage: "paused"`。同样读取 `progress.stage` 区分 `waiting_approval` 和 `waiting_job`。查看 `progress.node`、`nodes`、`child` 与步骤的 `pins.node`、`output.child_id`。子作业发起成功只说明它已经提交。等待用户操作时不要只调用 `client.waitForJob`。

- 原始流为 `GET /jobs/{id}/events`，用十进制 `Last-Event-ID` 恢复。按作业与 `event_cursor` 去重，处理完快照后再持久化游标。中断后退避重连或重新取详情。完成事件后核对终态，读取 `GET /jobs/{id}/steps`。401 先恢复会话，403、404 或 `access_changed` 时清除本地的私有详情和待批内容。
- `project.workflows.control(id, { action: "pause" })` 暂停，`resume` 恢复。409 `child_active` 表示有已派发的工作不能安全暂停。取消整个作业后确认终态，可能还需核对外部执行回执。关闭订阅只停止页面观察。
- 明确失败且允许重试时使用 `POST /jobs/{id}/retry`。要修正一个节点再运行，向原启动请求增加 `restart: { job_id, node }` 并使用新的幂等键，形成新作业。当前节点和下游可重新绑定。其余已完成的分支保持原选择，复用记录可见 `pins.reused_from`。未完成的子任务先核对外部结果。不得自动沿用新的执行和发布确认。

## 保存个人方法

从成功的图作业调用 `project.memory.propose({ title, method, source_job_id })`，用 `project.memory.list()` 查看。笔记保持私有。编辑、采纳和删除用 `project.memory.change(id, { action, version, ... })`，动作分别为 `edit`、`adopt`、`delete`。采纳后调用 `project.memory.template(id, { version, target_project_id, name })` 在本人可访问的目标项目生成私人模板。复用结构时，授权检查点恢复为人工确认。名称和方法中不要写入凭据、路径或私人标识。

## 从资料 CSV 生成可复用模板

另一套入口使用资料的固定修订。选一个项目内已有的 CSV 文件，首行为 `x,y`，后两行为 `A,11` 和 `B,27`。把 `{ document_id, revision_id }` 作为 `file` 传入。下例只通过公开 HTTP 接口工作。

```js
export async function chartDraft(client, projectId, file, key, signal) {
  const base = '/api/v1/projects/' + encodeURIComponent(projectId) + '/workflows'
  const response = await client.request(base + '/runs', {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ file, x: 'x', y: 'y', style: 'line', limit: 100 }),
  })
  const job = await response.json()
  const latest = await client.waitForJob(job.id, { signal })
  if (latest.status !== 'succeeded') throw new Error(latest.error_code ?? latest.status)
  const steps = await (await client.request(
    '/api/v1/jobs/' + job.id + '/steps', { signal }
  )).json()
  const draft = await (await client.request(
    base + '/runs/' + job.id + '/draft', { signal }
  )).json()
  draft.steps[0].inputs.file = { parameter: 's1_file' }
  draft.steps[1].inputs.x = { parameter: 's2_x' }
  draft.steps[1].inputs.y = { parameter: 's2_y' }
  return { points: steps.items[2].output.points,
    template: { ...draft, name: '趋势图', source_job_id: job.id } }
}
```

预期 `points` 是 `[{"x":"A","y":11},{"x":"B","y":27}]`。将返回的 `template` 交用户确认后，作为 JSON 请求体发至 `POST /projects/{projectId}/workflows/templates`。服务核对本人成功作业的步骤和依赖。单项输入可选择 `fixed`、`parameter` 或指向上游步骤的 `from`。参数名由步骤和字段名组成。

- 读取模板用 `GET /projects/{projectId}/workflows/templates/{id}?version=1`。更新用同路径的 PUT，传当前 `version`、名称和步骤。
- 跨项目复制前向模板的 `/preview` 提交 `{ target_project_id, version }`，核对后再向 `/copy` 发送相同请求。名称、说明、结构、数值和选项可以复用。文件与自由文本改为参数。源作业、会话、凭据和授权不会一起复制。
- 在目标项目的 `/workflows/runs` 提交 `{ template_id, version, parameters: { s1_file, s2_x, s2_y } }` 和新的 `Idempotency-Key`。文件必须来自目标项目可读范围。403 `workflow_file_denied` 时重新选文件，`missing_column` 时重新核对列名。步骤输出仍通过私有作业读取。
