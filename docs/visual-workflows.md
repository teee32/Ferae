# 可视工作流与个人流程经验

Ferae 保存图、执行任务、记录判定结果并验证审批。宿主客户端提供画布、表单和结果视图。以下例子只需要 API、PostgreSQL 和研究任务 worker，无需模型、SSH 或插件。登录[公开 SDK](frontend/sdk.md) 后，使用 `const project = client.project(projectId)` 绑定当前项目。

用下面的「计算与复核」模板试跑，输入 4，阈值 10。平方结果 16 超出上限，校验节点会停止。查询失败原因，保留原任务 ID，把阈值改为 16 并从 `n3` 局部重跑。稍后可按新任务 ID 重新读取快照，核对结果并批准。成功后用 `project.workflows.steps(id)` 读取私有 Markdown 报告。也可直接从阈值 16 开始。

客户端可通过拖动节点及端口、选择上游、断开连线或删除节点来编辑图。条件节点提供满足和不满足两个出口。建议在切换页面前提醒用户保存草稿。重新登录后从服务端读取已保存的模板、经验和运行。关闭页面不会取消任务。线性 [CSV 制图与个人模板](workflow-templates.md) 仍有独立的路由和参数。

从条件节点的「是」或「否」端口直接连到程序、Agent 或发布节点，可以控制是否执行。另接版本、文档或报告作为该节点的数据输入。多个条件必须同时满足。跳过时任务记录保留判断结果，不发起审批、调用程序或发布文件。条件本身不能授予文件权限。审批预览和操作摘要包含实际分支。

### 调整程序接收的版本顺序

假设程序第一个输入应为模型，第二个输入应为工况。若先连入工况，客户端需提供单独的输入排序操作，将模型上移一位后再保存新版本。移动卡片位置不会改变输入顺序。运行预览沿用此次运行固定的编号。

用 API 建图时，程序按 `visual.edges` 中指向该节点的数据连线顺序接收 `input_version_ids`。条件线不占输入位置。上移、下移只交换当前程序的两个数据输入，其他连线和旧模板版本保持原状。若项目要求程序许可，需要确认其输入版本和顺序均匹配。

### 从历史运行制作个人模板

用 `project.workflows.list()` 读取最近至多 20 次运行。更早的任务通过 `GET /api/v1/jobs?offset=0&limit=20` 分页，在本人的作业中按项目、`kind: 'workflow'` 和 ID 核对，再用 `project.workflows.status(id)` 确认是可读的图作业。核对模板版本与步骤后调用 `project.memory.propose({ title, method, source_job_id })`。用户采纳时发 `project.memory.change(id, { version, action: 'adopt' })`，再用采纳后返回的版本调用 `project.memory.template(id, { version, target_project_id, name })`。

只有本人仍可访问、已成功且记录完整的运行可提取。模板采用这次运行保存的图结构，即使原图后来改版也会保留当时的步骤和输入顺序。实际版本、模型、环境与参数须重新选择，自动审批恢复为人工。

## 用 TypeScript 启动同一流程

将本页 TypeScript 片段放入独立前端的同一个模块。传入用户选定的 `project` 和本次请求的幂等键。只有用户明确发起新运行时才生成新键。模板可以事先建立。

```ts
import type { FeraeClient, operations } from '@ferae/client'

type Project = ReturnType<FeraeClient['project']>
type Create = operations['post_projects__projectId_visual_workflows']['requestBody']['content']['application/json']
type Run = operations['post_projects__projectId_visual_workflows_runs']['requestBody']['content']['application/json']
type Template = Awaited<ReturnType<Project['workflows']['create']>>

export async function createReview(project: Project) {
  const graph: Create = {
    name: '计算与复核',
    visual: {
      concurrency: 2,
      nodes: [
        { id: 'n1', x: 0, y: 0, op: { kind: 'input' } },
        { id: 'n2', x: 210, y: 0, op: { kind: 'tool', tool: 'square' } },
        { id: 'n3', x: 420, y: 0, op: { kind: 'validate', cmp: 'lte' } },
        { id: 'n4', x: 630, y: 0, op: { kind: 'approval', mode: 'manual' } },
        { id: 'n5', x: 840, y: 0, op: { kind: 'report' } },
      ],
      edges: [1, 2, 3, 4].map(i => ({ source: 'n' + i, target: 'n' + (i + 1) })),
    },
  }
  return project.workflows.create(graph)
}

export function startReview(
  project: Project, t: Template, value: number, threshold: number,
  key: string, restart?: Run['restart'],
) {
  const run: Run = {
    template_id: t.id, version: t.version,
    bindings: [
      { node: 'n1', kind: 'input', value },
      { node: 'n3', kind: 'validate', threshold },
      { node: 'n4', kind: 'approval', automatic: false },
    ],
    ...(restart ? { restart } : {}),
  }
  return project.workflows.start(run, key)
}
```

调用 `const t = await createReview(project)`。保存本次请求键 `const key = crypto.randomUUID()`，执行 `const job = await startReview(project, t, 4, 16, key)`。通过 `project.workflows.status(job.id)` 查询，或[订阅事件](frontend/workflows.md#观察和复核)。若选择阈值 10 的失败路径，确认从 `n3` 重跑后生成并保存 `nextKey`，执行 `startReview(project, t, 4, 16, nextKey, { job_id: job.id, node: 'n3' })`。相同幂等键不能用于变化后的请求。

### 在自己的页面复核

生成接口中的 `Job.progress` 还供其他任务使用，扩展字段的类型为 `unknown`。用 SDK 从 `waiting_approval` 快照中提取类型明确的审批。以下浏览器示例仅在用户主动开始复核时调用，使用上方的 `Project` 类型。

```ts
export async function reviewOnce(project: Project, jobId: string) {
  const { workflows, knowledge, approvals } = project
  const { job } = await workflows.status(jobId)
  const review = workflows.pendingApproval(job)
  if (!review) return job
  const pins = review.preview.inputs.flatMap(input => input.knowledge ?? [])
  const context = []
  for (const pin of pins) {
    const { items } = await knowledge.search({
      entry_ids: [pin.entry_id], min_version: pin.version, max_version: pin.version, limit: 1,
    })
    const record = items.find(r => r.entry_id === pin.entry_id && r.version === pin.version)
    if (!record || record.content_hash !== pin.content_hash) throw new Error('知识已变更，请重新检索')
    context.push([pin.entry_id + ' · v' + pin.version, record.title, record.content].join('\n'))
  }
  if (context.length && !window.confirm('以下背景将发给所选模型，请核对内容\n' + context.join('\n\n'))) return job
  const permit = review.preview.execution_approval
  if (permit && !permit.request_id) {
    if (!window.confirm('为当前输入申请执行许可？\n' + JSON.stringify(review.preview, null, 2))) return job
    return workflows.requestExecution(review)
  }
  if (permit?.request_id) {
    const [entry] = (await approvals.list({ id: permit.request_id })).items
    if (entry?.status !== 'approved') return job
  }
  const details = JSON.stringify(review, null, 2)
  if (!window.confirm('请核对本次操作、输入和策略摘要\n' + details)) return job
  return workflows.approve(review)
}
```

实际应用可以在复核页展示 `review.preview.op`、`binding`、`inputs`、`conditions` 和策略摘要 `policy`。研究节点还提供 `provider_revision_id`，资料输入附带 `file.revision_id`。长报告应使用可滚动视图供用户阅读。将本次展示的 `review` 直接传给批准按钮的回调。SDK 重读当前状态，核对项目、任务、游标、节点与操作摘要后，才向 `POST /api/v1/jobs/{id}/visual-workflow` 发送原有 `approve` 命令。审批已变化时会返回 `workflow_changed`，应重新展示并由用户确认。不要在 SSE 回调或重试循环中自动批准下一条请求。

### 运行中才产生的输入版本

例如 CSV 程序必须同时使用模型与本轮求解结果。启动时保留人工确认，不必猜测下一个版本号。工作流在求解成功后停在制表节点，列出两份固定输入。若项目规则要求额外许可，先为本次实际输入申请。负责人可在自己的会话中[核对并批准](frontend/agents.md#三种确认各自解决什么问题)，例如授权 15 分钟内的一次执行。

重新读取运行和许可状态，核对版本和顺序后批准。重读不会创建待审记录。只有子任务入队成功才扣减一次。若批准被拒绝、撤回或已到期，重新核对并申请。若项目规则已改变，工作流重新生成待确认的操作。已启动的外部程序仍受取消、租约与执行前复查约束。

SDK 通过 `workflows.requestExecution(review)` 请求许可。再次读取同一工作流，`review.preview.execution_approval.request_id` 为项目申请编号。项目负责人可以通过 `approvals.review` 处理申请。调用 `workflows.approve` 时 SDK 会校验本次确认并附上该编号。直接用 HTTP 时两个命令均提交本次 `node` 和 `operation_hash`，后者另传 `approval_id`。批准历史记录这项许可及对应子任务，原始模板和运行输入保持不变。外部客户端只能使用委派时已获授权的输入与额度，不会得到本人的项目许可。参见[真实工程回归](../tests/domain/workflow-execution.test.ts)。

## 节点与绑定

每个节点包含图内唯一的 `id`（例如 `n1`）、坐标 `x`、`y`、操作 `op`，还有可选的 `retries`。绑定按 `node` 和 `kind` 对应实际节点。图内最多 32 个节点、96 条边，每批同时执行 1–4 个无副作用的就绪节点。普通连线按 `source`、`target` 指定，条件出口还要指定 `when: 'yes'` 或 `'no'`。每次运行在提交时锁定模板版本和关联文件。所有参数都在服务端复核。

| 节点 | 图内配置 | 本次运行 |
| --- | --- | --- |
| `input` | 数字输入 | `value` |
| `file` | 项目资料 | `document_id`、`revision_id`，可以显式选旧修订 |
| `version` | 项目封存产物 | `version_id` |
| `knowledge` | `limit` 为 1–20，直连研究节点时为 1–4 | `q`、可选 `scope`。默认在运行时按关键词检索当前项目已确认知识。也可传 `selection` 只用事先选定的版本。输出条数、引用和版本摘要 |
| `csv` | `tool` 为 sum、mean、min、max、product | 上游 file，填写 `column`，复用 CSV 大小及内容校验 |
| `tool` | `tool` 为 abs、square、sqrt、round | 上游一个数字 |
| `loop` | `tool` 为 add 或 multiply，`count` 为 1–32 | 填写 `operand`，每轮记录实际结果 |
| `join` | 与 csv 相同的汇总操作 | 等待上游分支，合并实际运行分支的数值 |
| `condition`、`validate` | `cmp` 为 lte、gte、eq | `threshold` 作为数值界限。前者分流，后者失败时停止 |
| `approval` | `mode` 为 manual、authorized | 显式传 `automatic`，界面应默认关闭，manual 禁止设为 true |
| `report` | 将直接输入输出为 Markdown 表格 | 先在私有任务保存 |
| `publish` | 每图至多一个，作为最终出口 | 检查人工批准、当前权限和强制约束后发布 workflow-report |
| `agent` | 调用现有研究任务 | 一份项目资料，可直连一个 `knowledge`。填写 `question`、`provider_id`、`model_calls`（1–6）。沿用模型授权，明确确认后才外发 |
| `executor` | 一个或多个已封存产物版本 | 从 `/run-tools?project_id=…` 选择 `tool`、`version`、`environment`，另填 `output_kind` 和可选 `approval_id` |
| `handoff` | `source` 为 external 或 group | external 填本项目成功外部运行 `run_id`，group 将 `result.version_id` 或 `result.version_ids` 中明确选定的一个版本填入 `version_id`，不能传 Agent 任务 ID |
| `subflow` | 单输入、单输出的数值子图 | `template_id` 和 `version`。限定 input、tool、join，运行时保存此前选定的完整子图 |

例如设计项目依据复核，用知识检索、条件分支、确定性工具、人工审批和报告组成流程。把 `condition` 设为 `gte`，绑定阈值 1，命中时进入人工审批，零命中时保留空检索结果的计数。此例只用命中数，按当前权限另查正文。图中的数值校验适用于本次流程，公共服务的强制约束独立生效。客户端可从节点记录打开子任务，查看已核验的原文引用或下载封存的程序输出。

### 先检索并选定本次依据

运行前可输入检索词和可选的知识范围，通过 `project.knowledge.search` 实施关键词、语义或混合检索。后两种需要授权向量模型和对应索引，检索或翻页时会发送检索词。核对正文后由用户选择 1 至 4 条有效记录，不能超过节点设置的上限。若更换范围或改用新版本，先移除原选择。省略 `selection` 时，运行中会动态检索关键词。

将已确认的候选 `chosen` 转成运行绑定。以下函数使用含 `knowledge` 节点 `n2` 的模板。将 `bindKnowledge(chosen)` 的结果加入 `project.workflows.start` 的 `bindings`。上方数值示例的 `n2` 用于平方运算，请给知识检索单独建图。

```ts
type KnowledgeHit = Awaited<ReturnType<Project['knowledge']['search']>>['items'][number]

export function bindKnowledge(chosen: readonly KnowledgeHit[]): Run['bindings'][number] {
  if (!chosen.length || chosen.length > 4) throw new Error('请选择 1 至 4 条当前有效的知识')
  if (new Set(chosen.map(item => item.entry_id)).size !== chosen.length) throw new Error('知识条目重复')
  return {
    node: 'n2', kind: 'knowledge', q: 'CPU overheating prevention', scope: 'design',
    selection: {
      method: 'semantic',
      pins: chosen.map(({ entry_id, version, content_hash }) => ({ entry_id, version, content_hash })),
    },
  }
}
```

手动选择时，`q` 和 `method` 记录用户的查找方式，不证明检索排名。服务按原顺序核对项目、范围、有效状态、版本和内容摘要，标题与正文合计最多 16 KiB。启动、执行或恢复时不会重发向量查询，也不会改选其他命中项。记录归档、过期、发生冲突、被替代或不再可读时，重新检索并由用户确认。检索词和选定版本都属于这次运行，不进入个人模板或流程经验。见[本地向量模型与工作流实测](../tests/research/knowledge-nomic.test.mjs)。

### 为单份文献补充项目背景

将「项目资料」和「检索知识」分别连到同一研究节点。连线顺序不限。将检索上限设为 1–4 条，运行时选定文献修订、模型和问题，再填写检索词和可选的知识范围。例如，知识节点 `n2` 绑定 `{ node: 'n2', kind: 'knowledge', q: 'cooling', scope: 'design' }`。仅把检索结果用于条件判断、数值计算或其他分支，不会把这些记录转发给模型。保留只接资料的图即可按原方式运行。

批准前核对检索范围、命中条数、记录 ID 和版本，查看将发送的具体标题和正文。只有明确批准后才会发送这些背景，合计上限为 16 KiB（UTF-8）。内容较长时，自建审批页应使用可滚动纯文本视图展示全文。上面的 SDK 示例从 `input.knowledge` 逐条核对匹配版本，零命中时该数组为空。研究子任务只保存命中的 `{ entry_id, version, content_hash }`，零命中时省略 `payload.knowledge`。背景不能提供授权或直接充当引用，模型的引用仍须对应本次文献修订中实际检索到的原文块。

配置研究节点时，客户端应核对所选模型修订的工具能力。能力未知或不支持时，先确认配置或改选其他模型。读取已保存的能力设置不会调用外部模型。

接收外部运行结果时，可以分页选择已完成的运行，也可填写本项目运行 ID。切换页码时须保留已选编号。子流程使用当前项目中的个人模板，可以指定历史版本。最小示例是在目标项目先保存一张「数值输入 → 数值工具」的图，再给主图的 `subflow` 绑定该模板和版本。只读取选定子图版本，包含报告、审批或其他非数值操作的子图无法提交。

授权程序使用已注册的项目执行器，可由宿主绑定 Linux、Python 或 SSH。这里没有任意 Shell 输入。外部 Agent、协作组通过已交付结果交接，调度和身份认证由提供结果的宿主负责。协作组交接只核验该项目的封存版本，不能据此证明某个具体角色曾执行。程序节点只接受产物版本。Ferae 的文档修订、独立 Workbench 的工作区令牌和文件 ID 不能作为产物版本提交。

## 从终端启动，在浏览器或终端逐次复核

按[独立安装说明](../examples/standalone.md)准备 Node.js 24 环境，在可信终端设置 `FERAE_ORIGIN`、`FERAE_PROJECT` 和 `FERAE_SESSION_FILE`。后者指向权限为 0600、仅包含临时开发会话值的文件。勿把会话、密钥或主机路径写入模板、源码和命令历史。浏览器应用使用 SDK 登录。若本机测试后端的监听地址和公开源不同，另设 `FERAE_PUBLIC_ORIGIN` 为该服务实际配置的公开源。既有环境变量的兼容顺序见[示例配置](../examples/standalone.md)。

```sh
node --import tsx examples/visual-workflow/run.ts
```

[示例](../examples/visual-workflow/run.ts)将 3 的平方与阈值 10 比较，停在人工确认处，打印 `FERAE_WORKFLOW_RUN`、实际输入 9、操作、策略和摘要。终端可能显示资料名、模型问题或报告内容，请在受信任的环境复核，避免将输出转发到共享日志。

- 在独立浏览器应用中，用 `project.workflows.status(id)` 读取任务。经用户主动操作，调用上面的 `reviewOnce(project, id)`。
- 在终端中，仔细阅读本次操作后，可执行输出中的完整命令。格式如下，尖括号内以实际输出为准。

```sh
FERAE_WORKFLOW_RUN='<任务 UUID>' node --import tsx examples/visual-workflow/run.ts --approve '<事件游标>:<64 位操作摘要>'
```

`--approve` 必须配合已有任务和当前完整确认值使用。一次命令至多批准一个节点，遇到下一个待确认操作会再次停下。任务被退回后，即使同一操作摘要再次出现，也必须重新核对新的事件游标。确认值只用于匹配状态，不能替代登录与授权。

把 `FERAE_WORKFLOW_RUN` 设为第一次输出的任务 UUID，去掉 `--approve` 及其参数再执行命令，可以只查看该运行。应用用 `project.workflows.subscribe` 从已读游标接收 SSE，重连后再读服务端快照。查看不会创建第二份任务。

## 控制、恢复和权限

前端按返回的 `Job.id` 跟踪运行。列表中模板的 `version` 是最新保存版本，`runs[].version` 是那一次实际选择的版本，两者可以不同。排队时的 `result` 是 `null`。未绑定资料或模型的流程也会返回空的文档、修订或模型 ID。用 TypeScript 读取时，先检查 `status` 和 `result` 再读取产物。向普通 `POST /jobs` 提交时仍按原格式省略未使用的 ID，有值时传 UUID。

审批对应本次运行的节点、实际输入、条件分支、所选版本与当时的策略。运行被取消或失败后，重新排队不会沿用停止前的批准。已完成步骤的日志和产物仍会保留。仅出现网络中断时，先打开原运行查看进度。

编辑器应在上游输入、参数或执行条件改变后清除受影响节点的自动审批选择。程序的执行许可只覆盖匹配的操作，不会代替上游的人工确认。遇到授权被撤销、许可过期或新一轮待审批时，重新读取当前运行并逐项核对，不要重发之前的批准。

检索到的知识可能在排队期间被归档、取代或撤销。工作流的执行器和单 Agent 在外发前与提交结果时都会复核上游知识版本和引用。独立运行许可也不能跳过这些检查。依据失效时需回到检索步骤重新确认。

所有路径相对 `/api/v1`。令 `P=/projects/{projectId}`，`J=/jobs/{jobId}`。

| 请求 | 用途 |
| --- | --- |
| GET、POST `P/visual-workflows` | 查看最近 20 个运行、分页查看个人图模板，或新建模板 |
| GET、PUT `P/visual-workflows/{id}` | 可选 `?version=1`，更新时提交当前 `version`，并发写入返回 409 |
| POST `P/visual-workflows/runs` | 指定模板与版本、bindings、Idempotency-Key。可选 `restart: { job_id, node }` |
| GET `J/events`、`J/steps` | 原任务事件流、节点输入输出、时长、失败码和复用来源 |
| GET、POST `J/visual-workflow` | 查看运行和最近 100 条审批操作，或发送 pause、resume、request_approval、approve |
| POST `J/cancel`、`J/retry` | 取消任务和未完成子任务，或使用原快照恢复失败步骤 |
| GET、POST `P/workflow-memory` | 查看个人经验，或以 title、method、可选 source_job_id 提出建议 |
| PUT `P/workflow-memory/{id}` | 以 version 和 action 指定 edit、adopt、delete。编辑后重新待采纳 |
| POST `P/workflow-memory/{id}/template` | 提交 version、target_project_id、name，在可访问的项目创建个人模板 |

列表可按每页 20 条请求。翻页前提示用户保存或取消经验卡片中的修改。编辑或采纳会创建新修订，更新后的经验排在最新页。删除会隐藏该经验的所有修订。

两个列表都只返回当前项目中本人的最新修订。无参数的 `workflows.list()` 和 `memory.list()` 仍返回最多 100 项。需要较短的页面时用 `const page = await project.memory.list({ limit: 20 })`，只有当 `page.next` 存在时才继续 `project.memory.list({ before: page.next, limit: 20 })`。图模板同样适用。通过 HTTP 时把 `before` 作为不透明查询参数传回，`limit` 取 1–100。游标定位上一页末尾的确切修订，修改或删除这条记录不会使游标失效。翻页时已更新的其他条目可能移至首页，请返回最新页查看。最近运行仍单独显示，更早的运行请按任务列表查找。

暂停及待审批时会释放 worker，任务状态保持 `queued`，通过 `progress.stage` 区分 `paused`、`waiting_approval`、`waiting_job`。已派发的外部工作无法任意暂停，可取消整个流程。人工批准关联请求人、图快照、输入、节点和项目策略摘要，有效期 15 分钟。授权型复核步骤的自动通过只对本次有效。程序外发与正式发布仍需通过项目授权和确定性约束。待批准的外部执行可以提供已经批准、仍有次数且在有效期内的项目批准 ID。程序、用户、版本、环境和适用约束都需匹配。

执行器与研究任务的子请求由父任务租约和固定幂等键保护。完成入账、父任务等待之后，子任务才可执行。等待中的子任务按退避间隔检查状态，不重复执行已完成步骤。重新连接只读运行快照。读操作可对工具临时不可用、超时或传输故障重试至多两次。并行批次仅在每个失败节点都有剩余重试次数且故障类型允许时才自动重试。会产生外部影响的节点禁止自动重试。

局部重跑会保留旧任务，创建一条独立运行。打开重跑表单时应重新读取节点记录。

- 已完成、输入相同且在所选范围之外的步骤会沿用原结果，原程序不会再次消耗执行额度。
- 程序或研究任务已提交而子任务未成功时，先核对外部环境是否已产生结果，再显式选择该节点或其上游重跑。
- 其他分支里上次未启动的程序会保持工具、环境、输入和输出类型不变。表单应清空原批准选择，允许重新指定有效的项目执行批准。即使 API 提交了旧批准 ID，派发这一分支前仍需要本次人工确认。
- 在所选范围内重新执行程序时，须重新确认或选择能覆盖新操作的有效批准。表单修改上游输入或条件后，应清除受影响分支的程序批准选择和自动通过勾选。每次运行都应重新询问是否自动通过可授权的复核节点。

子任务派发和提交时，服务检查父流程绑定的原始文件、修订摘要和当前项目路径。即使某份 CSV 只参与了上游条件判断，撤掉子项目成员资格或移除资料关联也会阻止后续外发和封存。仍有权限的用户可以继续使用明确选中的旧修订。

报告发布时，服务在同一事务中锁定引用的知识条目、修订及来源，包括文献与项目的关联、原文块、文件版本和执行记录。若在等待封存期间知识过期，或锁定前依据已变更，整次发布回滚。请从检索节点局部重跑，检查最新依据后再发布。

[迁移 062](../server/migrations/062-workflow-review-fences.sql) 将人工确认与实际生成的子任务绑定。[迁移 063](../server/migrations/063-workflow-execution-approval.sql) 支持为运行中生成的输入申请项目执行许可。十五分钟时限覆盖入队、外发和提交，成员移除、降权、账号停用、项目归档或适用策略变化后需要重新检查。重新加入项目不会复活旧批准。失去确认的子任务不能外发或发布，失败后从对应节点新建运行。独立的项目运行批准仍按各自的范围和次数执行。

[迁移 046](../server/migrations/046-visual-workflows.sql) 给个人模板版本增加 `visual`，给研究任务增加 `parent_workflow_id`。原记录两列都为空。审批历史随任务删除，经验属于项目和当前用户，删除追加墓碑。跨项目复用只传步骤类型、受限配置、布局和连线。文本经验、文件引用、模型选择、运行参数和授权不进入模板。不能通过模板自动取得资料权限。部署前先停止旧 worker，迁移完成后统一启动新版本。

## 验证与设计依据

按[贡献指南](../CONTRIBUTING.md)准备依赖后，在仓库根目录运行 `npm run test:integration`。脚本用 Docker 创建并回收一次性 PostgreSQL 实例。无需单独加载数据库配置。

| 核对内容 | 回归入口 |
| --- | --- |
| 线性模板与图模板、升级数据、版本与复制 | [线性流程](../tests/workflow/workflows.test.ts)、[图流程](../tests/workflow/visual-workflow.test.mjs)、[迁移](../tests/database/migration-workflows.test.mjs) |
| SDK 运行状态、预览和确认交互 | [客户端](../tests/workflow/visual-workflow-sdk.test.mjs)、[复核](../tests/workflow/visual-workflow-review.test.mjs) |
| 审批时效、子任务和外部执行 | [审批有效性](../tests/workflow/workflow-review-fences.test.mjs)、[研究节点](../tests/workflow/visual-workflow-agent.test.mjs)、[执行器](../tests/domain/workflow-execution.test.ts) |

服务维护任务账本和租约，客户端可自行选择画布、表单和渲染库。协作结果通过[多 Agent 任务组](multi-agent-orchestration.md)的产物版本交接。
