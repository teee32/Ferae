# 多 Agent 任务组

Ferae 用现有会话和 PostgreSQL 运行任务。一个任务组属于请求者及选定项目。项目里的其他成员、工作区管理员都不能通过任务组接口查看请求者的提示词、输入范围或模型返回。发布到项目的产物按项目成员权限读取。使用同一账号重新登录后，可以找回任务、处理待批准操作并从事件游标继续。

## 第一次运行

在可写项目中准备一个已经解析并直接链接到项目的文献、一份封存的 CSV 产物。可在文献中包含检索词「实验方法」。CSV 至少有两列和一行表头，第二列为有限数值，例如表头 `time,value` 下放 `1,4`、`2,8` 两行。文献填写文档 UUID，CSV 填写版本 UUID。启用 Ferae 后台 worker。本例不需要模型、第三方插件、SSH 或 Docker。先在独立客户端通过[公开包](frontend/sdk.md)登录。下文 `app` 是当前用户的 FeraeClient，`client = app.project(project)` 绑定一个项目，`agents = client.agents`。示例独立执行，涉及提交前均应取得用户确认并保存幂等键。不可在任务体内填写凭据。

```js
const project = '项目 UUID'
const documentId = '文献 UUID'
const csv = 'CSV 版本 UUID'
const base = '/projects/' + project + '/agent-groups'
const client = app.project(project)
const agents = client.agents
const binding = app.bindSession()
async function call(path, body, key) {
  const response = await binding.request('/api/v1' + path, {
    method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: { ...(body && { 'Content-Type': 'application/json' }),
      ...(key && { 'Idempotency-Key': key }) },
    body: body && JSON.stringify(body)
  })
  const data = await response.json()
  binding.signal.throwIfAborted()
  return data
}
const tool = (key, name, goal, settings = {}) => ({
  key, kind: 'tool', tool: name, version: '1', environment: 'local', goal, ...settings
})
const requestKey = crypto.randomUUID()
const spec = {
  goal: '核对样本、绘图并汇编研究记录',
  mode: 'graph', max_concurrency: 2,
  tasks: [
    tool('sources', 'library.search', '实验方法', { document_ids: [documentId] }),
    tool('statistics', 'csv.stats', '计算数据摘要', { input_version_ids: [csv] }),
    tool('figure', 'plot_csv', '绘制样本图', { input_version_ids: [csv], depends_on: ['statistics'] }),
    tool('report', 'research.report', '编写报告', {
      approval: true, depends_on: ['sources', 'statistics', 'figure'],
      share_from: ['sources', 'statistics', 'figure']
    }),
    { key: 'check', kind: 'summary', goal: '汇总报告', depends_on: ['report'], share_from: ['report'] }
  ]
}
const group = await call(base, spec, requestKey)
const path = '/agent-groups/' + group.id
async function observe(cursor, signal, consume) {
  for await (const event of agents.watch(group.id, cursor, signal)) {
    await consume(event)
  }
}
const inspect = () => call(path)
const act = (snapshot, action, options = {}) =>
  call(path + '/actions', { revision: snapshot.revision, action, ...options })
```

检索和统计可以同时启动。绘图依赖统计完成，直接使用选定 CSV。报告需等待前三项并取得用户批准。可以在同一账号的另一客户端查看上游结果、调整目标和批准。短例只向核对节点共享报告。若改用协调模型规划，先复核选中的角色与共享关系，放行计划后仍要单独批准报告。

报告中的节点标题显示封存版本的格式。例如，统计项标记为 `JSON`，绘图项标记为 `SVG`。末尾保留完整版本链接和 SHA-256。格式来自项目版本记录，不从上游生成的正文猜测。

在报告节点进入 `waiting_approval` 后执行 `const reviewed = await inspect()`，展开 `reviewed.tasks`，核实任务目标、前面三项的结果、版本和待发布内容范围。再用同一份快照调用 `await act(reviewed, 'approve', {task_key: 'report'})`。若返回 409，重新取得并审阅最新快照，不要自动替换修订号重试。报告返回的 `result.version_id` 直接用于 `GET /api/v1/artifact-versions/{id}/content`。输入 CSV 头版本推进后，历史记录仍引用原始版本。

首次观察可以调用 `observe(group.event_cursor, signal, consume)`。处理完成后保存字符串游标，重连前重读快照。停止订阅不会取消任务。切换账号时清空界面与旧游标。详见[事件与恢复](frontend/events-and-streaming.md)。

`depends_on` 只安排先后。图表节点只收到所选 CSV，无法借等待统计完成而取得统计结果。用 `share_from` 明确传递直接上游的结果对象，其中可以有正文、产物版本或提案 ID。汇总节点 `summary` 至少需要一个明确共享的直接上游结果。规划者必须在提案中明确列出保留的共享结果，省略或传空数组都会使本次派发失败，错误码为 `summary_input_required`。每个任务另有独立的 `context`。内置工具、运行环境和模型须以当前项目实际可用的目录及授权为准。

### 只共享原文摘录和已确认的交接字段

由用户勾选所需原文段落和项目交接中的已确认决定或待办。提交前按实际内容复核。授权只针对当前节点及其模型，更换模型时须重新选择。文件版本、私有上下文和共享的上游结果各按自己的授权提供。

以下示例的 `hit` 来自本项目的 `GET /api/v1/search` 原文结果，`handoff` 来自 `await client.handoff()`。用 `source === 'document'` 的命中，核实将发送的摘录和交接版本后提交。

```ts
await client.agents.start({
  goal: '核对实验决定与选定证据',
  tasks: [{
    key: 'check', kind: 'model', provider_id, goal: '指出需要复查的假设', approval: true,
    source_blocks: [{
      source_block_id: hit.source_block_id, document_id: hit.document_id,
      revision_id: hit.revision_id, content_hash: hit.content_hash,
    }],
    handoff: { version: handoff.version, fields: ['decisions'] },
  }],
})
```

- `source_blocks` 限 1–8 个不同的原文块。每个只发送标识、修订、内容摘要和前 1200 个 Unicode 码点。不会把定位对象中的其他文字带入。只接受项目直接关联、已建索引的当前修订。已接收的任务固定原修订。撤销关联或索引指纹变化时，任务的读取、事件和发布继续遵守原文权限。
- 摘录与 `document_ids`、模型工具 `library.search` 互斥，避免同一次选择扩大到整篇文献。模型无需搜索即可取得摘录。它属于输入证据，不能把模型的推论自动标为已验证引用。需要自动核对引用时使用下文的检索工具。摘录可以与单独授权的 `csv.stats` 配合。
- `handoff.fields` 只接受 `decisions` 和 `todos`。版本须存在于本项目，所选字段非空。未确认建议、作者、交接内的文件列表及先前对话均不随之传递。更新项目交接不会替换排队中的选择。
- 宿主保存引用及所选内容摘要，派发前复核内容、版本与权限。已识别的明文凭据会导致拒绝。协调者使用私有摘录或交接时，子任务的新指令须由用户审核。

### 从目标生成任务

动态模式使用一个 `plan` 节点。用已完成执行授权的对话模型配置 ID 替换下面的变量。建议先用合成目标核对哪些信息会送到所选模型。协调者看到自己的任务说明、获准输入和角色目录中的名称、目标、依赖与共享范围。执行者的私有上下文、凭据、文件和其他会话历史不会自动复制给协调者。

```js
const planner = '模型配置 UUID'
const writer = '另一模型配置 UUID'
const objective = '比较两份独立分析，审阅一致与分歧之处'
const planned = await call(base, {
  mode: 'dynamic', goal: objective, max_concurrency: 2,
  tasks: [{ key: 'lead', kind: 'plan', provider_id: planner, goal: objective }],
  agents: [
    { key: 'first', kind: 'model', provider_id: writer, goal: '分析数据', input_version_ids: [csv] },
    { key: 'second', kind: 'model', provider_id: planner, goal: '独立核对数据', input_version_ids: [csv] },
    { key: 'review', kind: 'summary', provider_id: writer, goal: '比较结论', approval: true,
      depends_on: ['first', 'second'], share_from: ['first', 'second'] }
  ]
}, crypto.randomUUID())
```

未指定结构化计划时，模型只可返回包含 `key`、`goal` 和可选 `depends_on`、`share_from` 的 JSON 数组。可以选取部分角色、增加顺序约束、缩小共享范围。只能引用预先确定的角色和模型版本。缺失依赖、循环、未经允许的上下文共享或注入插件参数会使整个派发事务回滚。协调者使用私有输入或上下文时，生成的任务都需要用户复核。动态派发的插件调用和编辑请求也需要审批。每个角色最多派发一次，当前只允许一层模型委派，执行者不能递归生成规划者。

#### 先复核完整计划

协调者设置 `review_plan: true` 后应让用户先检查完整计划。一个真实的小模型曾把获准的旅游写作角色也派进科研任务。即使权限和依赖校验都通过，仍应核对角色选择和实际说明。

1. 打开待复核的组，对照总目标查看各角色、工具、模型、输入版本、依赖与共享范围。单项详情支持修改目标和取消任务。先检查是否有其他节点依赖要取消的任务。取消前置任务会阻塞相应下游。
2. 在这一会话或另一客户端完成复核，显式恢复整组。需要单独批准的调用依然等待批准。恢复后再次手动暂停仍沿用普通暂停语义。
3. 同一账号可跨设备继续。复核时若其他客户端修改了组，撤销未确认的操作并重新展示最新计划。提交时若修订号再次变化，服务会拒绝旧请求。取消过部分任务的组仍可完成其他独立工作，最终状态为 `partial`，记录保留被取消的建议。

SDK 与 CLI 可在协调者节点设置 `review_plan: true`。已有的完整规划模式省略该字段时保持自动派发。服务在同一事务中写入已校验的子图、暂停组、提升修订号并追加 `plan_review` 事件。详情中 `review_pending: true` 表示这份计划尚未放行。只有组级 `resume` 才会放行，单个节点的批准、恢复或陈旧的重试请求都不能放行整组。无效计划不进入复核，用户仍须单独批准插件和受保护的编辑操作。

```ts
const view = await client.agents.show(id)
if (view.review_pending) {
  // 这里的 reviewedKey 是用户在此版本中明确选择取消的节点。
  const revised = await client.agents.act(id, {
    revision: view.revision, action: 'cancel', task_key: reviewedKey,
  })
  // 保存 revised.revision，待用户核对此版本后在另一次交互中放行。
  await showReview(revised)
}
```

用户确认时提交 `client.agents.act(id, { action: 'resume', revision: reviewedRevision })`。不要在发送前用后台轮询得到的新修订号替换用户核对过的修订号。

#### 可选的结构化计划

选定协调模型后，如果服务明确支持结构化输出，可请求结构化计划。SDK 和 CLI 在 `kind: "plan"` 的节点增加 `plan_format: "json_schema"`。默认保持上面的数组协议。选中后，宿主发送一个固定 JSON Schema，要求顶层对象只有 `tasks` 数组，每项都要包含 `key`、`goal`、`depends_on` 和 `share_from`。没有依赖或共享的字段使用空数组。

| 模型协议 | 传输字段 |
| --- | --- |
| OpenAI Chat Completions、兼容该端点的 Ollama | `response_format.json_schema` |
| OpenAI Responses | `text.format` |
| Anthropic Messages | `output_config.format` |

服务端不接收用户定义的 Schema，结构约束不指定有哪些角色、如何拆分、选几个角色或生成何种回答。模型返回后仍逐项校验可用角色、依赖和共享范围并执行正常的预算与批准检查。权限越界会拒绝整份提案。模型选了无关但已获授权的角色时，结构合法并不能证明选择合理。请按需减少候选范围、缩小授权或设置执行前批准。服务明确拒绝结构化输出时不会自动移除约束再次请求。四种协议均有本地 HTTP 契约测试，各服务商的实际支持取决于端点与模型版本。

#### 只由模型选择角色

当任务的目标、依赖和结果共享范围已经明确，可只让协调模型选择角色。端点须支持 JSON Schema。任务组在完整计划复核前保持暂停。这个选项适合能选择角色、但容易抄错共享关系的小模型。默认的确定性任务图不调用协调模型。

例如用户已经配置资料检索、统计、图表、报告、核对和一个无关的写作角色。协调者可以只返回 `{"roles":["verify"]}`。服务端在已固定的授权模板中查找 `verify` 及其全部前置角色。任务目标、依赖、工具、文件范围和 `share_from` 来自用户配置。报告所依赖的绘图可以等待统计，却不读取统计结果。依赖本身不传输上下文。核对节点能读取的内容取决于其明确的共享字段。未选且没有被依赖的角色不会派发。

- 协调节点使用 `kind: "plan"`、`plan_format: "select_roles"` 和 `review_plan: true`。发起时不启用复核会被拒绝，错误码为 `role_review_required`。角色键必须存在、非空且不重复。协调者不能选择自己或添加新角色。
- 模型响应保留原文。服务端展开的计划单独展示。复核时可以取消节点、修改目标，再按当前修订放行。逐项批准、租约和预算沿用原策略。
- `plan_format: "json_schema"` 仍允许模型提出具体指令、收窄上下文共享并增加先后顺序。缺失某项共享授权时不会自动补回。两种模式都在本地重新检查依赖图。服务端不会因提供方拒绝格式、模型遗漏角色或请求越权而自动改用另一模式。

复核页应区分模型直接选择的角色、按依赖补齐的角色和原计划未包含的角色。协调节点的 `result.role_selection` 对应 `selected`、`prerequisites`、`omitted` 三个角色键数组。这份记录在服务端生成，后续手工追加、取消或修改目标都不改变它。即使显式向下游分享协调结果，也不会传递这些复核字段。已有任务缺少记录时，页面保留实际任务列表，不推断来源。

### 模型自行调用只读工具

先为当前模型修订确认工具调用能力。`GET /api/v1/projects/{projectId}/agent-options` 只列出可用的模型授权。`models[].tools` 表示本人对此修订的手动设置或发现结果。让用户授权检索原文、CSV 统计或两者。提交后用 `agents.steps(group.id, runId)` 逐次检查调用和引用。

使用上例的文献、CSV 和已授权的模型配置 UUID 也能通过 SDK 发起同一个节点。

```ts
await client.agents.start({
  goal: '核对冷却实验数据和有关的原文',
  tasks: [{
    key: 'analyst', kind: 'model', provider_id: provider,
    goal: '检索 cooling，给出测量值均值并说明原文如何解释该现象',
    model_tools: ['library.search', 'csv.stats'],
    document_ids: [documentId], input_version_ids: [csv], output_kind: 'markdown',
    budget: { model_calls: 3, tool_calls: 3 },
  }],
})
```

- 此选项仅限不修改文件的模型节点。未选工具时维持原有单轮调用。规划器不能自行授予工具。编辑、插件、MCP 和外部执行需要各自的显式任务授权。
- `library_search` 只接受最长 256 字符的查询。全文检索只查指定项目的固定文献修订，每次最多 8 段，按每段 1,200 个码点和本轮结果 16 KiB 截止。模型须返回含 `answer` 和非空 `source_block_ids` 的 JSON。宿主按本次检索所得片段、修订、原文哈希和定位数据逐一核对。核验确认出处匹配，结论本身仍需人工审阅。
- `csv_stats` 不接受参数。任务必须指定一个 CSV 版本。宿主从该版本计算统计量，仅把版本 ID 和统计结果交给模型。列名也属于这些统计结果。另行授权的上游文本与产物会进入模型上下文。不要在这些内容中放入需要保密的行。两种工具都选中时，两者都必须实际产生相应结果。
- 每次派发至多 3 次模型调用、3 次工具调用，先从任务和组共同预留，内部每一步独立记账。首次派发和重试均须至少剩余 2 次模型调用，每个选中的工具还须有 1 次可用额度。同时选择检索和统计时，如果任务或组只剩 1 次工具调用，调度器会在请求模型前拦下。失败和重试共用节点的总预算。已收到的已知用量据实结算，无法确认的提交保留预留。原始模型回复不会写入调用记录。模型步骤记录摘要及请求的调用数，已验证的工具输入和输出单独显示，最外层记录最终成果与耗时。
- 检查 `tests/agents/platform-model-tools.test.ts` 可复验多轮协议、临时授权、受限检索、拒绝未知工具、撤权、重试和精确用量。此测试只用回环 HTTP 协议夹具，数据库、文献解析、检索与版本发布均走正式路径。

### 核对 CSV 统计结果

独立的 `csv.stats` 和模型调用的 `csv_stats` 读取同一份[固定版本](../server/platform/builtins.ts)。`rows` 是数据行数，列的 `count` 只统计可识别的十进制数，允许科学记数法。空白和文本不计入。没有数值的列只返回名称与零计数。工具不会将超出浮点范围的数静默略去。溢出或非零数下溢至零时，返回 `invalid_number`，报告节点等待有效输入。

输入按 IEEE 754 双精度浮点数读取，均值对这些值精确累加后一次舍入。例如 `1e20`、`1`、`-1e20` 的平均值约为 `0.3333333333333333`，调换行序不影响结果。此规则不会恢复转换为双精度时已经丢失的小数。精确十进制结算等场景请选用相应的专业工具。可查看[边界用例](../tests/agents/platform-statistics.test.ts)与[工作进程测试](../tests/agents/platform-reading.test.ts)。

### 为单个模型选择第三方文本技能

1. 管理员[审核插件并启用技能](plugins/README.md)。用户在可写项目选择模型和技能，按需输入参数。参数留在个人任务记录中，禁止填写凭据。
2. 通过 `previewSkill` 预览展开的正文并显示校验摘要，经用户核对后才能提交。
3. 节点停在等待批准时，在当前或另一登录设备重新预览正文并比对 SHA-256。核对目标、模型修订、文件及上游结果后才批准。包升级、权限撤销或技能变化时须重新选择。

通过 SDK 时，`skills` 只在有可选项时出现。以下示例假设已在目录中安装并授权 `brand-guidelines`，并已从可用模型列表取得本次选择的 `provider` 对象和保存的幂等键 `requestKey`。由调用方提供异步函数 `showForReview`，向用户显示名称、完整正文与摘要，明确确认时才返回 `true`。示例提交后仍需要单独批准。

```ts
const choice = (await client.agents.options()).skills?.find(s => s.name === 'brand-guidelines')
if (!choice) throw new Error('请先授权并启用技能')
const preview = await client.agents.previewSkill(choice)
if (!await showForReview(preview.qualified, preview.text, preview.selection.sha256)) {
  throw new Error('用户尚未确认技能正文')
}
const goal = '从所选指南提取主要强调色的十六进制色值'
const group = await client.agents.start({
  goal,
  tasks: [{
    key: 'style', kind: 'model', provider_id: provider.id,
    expected_provider_revision_id: provider.revision_id, goal, skill: preview.selection,
    approval: true, output_kind: 'txt', budget: { tool_calls: 1, model_calls: 1 },
  }],
}, requestKey)
```

CLI 在可信终端使用 `FERAE_ORIGIN`、`FERAE_PROJECT_ID` 和 `FERAE_SESSION_FILE`。会话文件仅保存临时 cookie 值，限制为本人可读。代理后端需要单独指定公开源时再设置 `FERAE_PUBLIC_ORIGIN`。旧名 `VIBE_*` 仍兼容。提交任务组前设置并保留 `FERAE_REQUEST_KEY`，断线时查询原组，重放时沿用该键和原内容。`npm run --silent agent:cli -- --help` 列出完整命令。

`POST /api/v1/projects/{projectId}/agent-skill-preview` 只接收 `installation_id`、`package_id`、`grant_revision`、`name` 和可选的 `arguments` 数组。SDK 和 `npm run --silent agent:cli -- preview-skill < choice.json` 可以直接使用 `options` 的一项或旧任务的 `skill`，发送前会投影这些字段，收到后复算正文 SHA-256 并检查旧摘要。审批主体是当前 Ferae 用户。管理员的插件授权不代表用户同意把技能和资料发给指定模型。

- 每个模型节点可选择一份明确授权的 L0 技能。使用与阅读任务相同的调用方式检查、命令替换过滤和单次参数展开。占位符 `${CLAUDE_SESSION_ID}` 展开为固定的 `[private]`。虚拟路径没有文件权限。正文上限 24 KiB，超限或包含疑似凭据时拒绝。实际预算还须容纳目标、消息格式和其他选定材料。
- 加载是本地的 `skill.load` 步骤，消耗一次工具调用，模型费用另计。此步骤只存标识、摘要和长度。模型可能在回答中复述输入。第三方指令可能影响模型判断，请审阅产物。技能不提供可引用的原文证据，无权读取附件、执行代码、调整权限或增加模型工具。需要程序时另选经过授权的工具节点。
- 动态规划只能选择已定义角色。协调者看不到角色的技能正文与参数，不能改变角色的技能或免去逐项批准。批准、执行、续租和发布都复查安装状态、包、授权、项目及模型。停用会中断执行，无法撤回已经提交给模型的内容。仅撤销远程 MCP 凭据时，未使用该凭据的纯文本模型任务继续运行。
- `tests/plugins/platform-skill.test.ts` 使用本地 HTTP 协议夹具及真实 PostgreSQL 复验越权、预算、跨会话、动态权限变化和撤销。历史原型的预览异常与人工重试见[平台专项对照](architecture/platform-validation.md)。`tests/browser/platform-live-skill.mjs` 在显式选择的 CPU 权重上验证真实原包、预览、推理及版本读取。

### 从下拉选项固定模型修订

`GET /projects/{projectId}/agent-options` 的每项模型提供 `id` 与 `revision_id`。应用在选择时应保留这一对标识。快速任务、模型汇总、协调任务、候选角色及后续追加均把它们作为 `provider_id` 和 `expected_provider_revision_id` 提交。即使名称相同，更新后的服务地址、模型或凭据也只能通过新修订使用。选择时的修订已经变更且新配置已有授权时，服务返回 HTTP 409 `provider_revision_changed`。请重新打开表单，核对列表后再选择。服务不会采用客户端指定的历史修订来绕过最新授权。

已有 API 客户端可以省略预期修订，此时按入队时获准的当前配置绑定。SDK 使用者可以从 `await agents.options()` 中对用户所选的 `choice` 传入以下字段，CLI 的任务 JSON 结构相同。

```ts
const identity = { provider_id: choice.id, expected_provider_revision_id: choice.revision_id }
const task = { key: 'review', kind: 'model' as const, goal, ...identity }
await agents.start({ goal, tasks: [task] }, requestKey)
```

已经受理的任务始终引用原修订和原授权。用相同幂等键和内容取回原组不会切换模型。撤销原授权仍会阻止派发和发布。[双账号验证](../tests/agents/platform-provider-revision.test.ts)在授权均有效的前提下核对原地址与新地址各收到对应的一次请求。

已选模型后再改选或切换工作方式，建议表单提醒你清空该任务的目标、输入、私有上下文和发布范围。取消会保留原草稿。确认后仍保留总目标、依赖顺序、预算与人工批准设置。请为新模型重新选择需要共享的结果。由本地直接汇总切换成模型汇总时也要重新授权。

本机 OpenAI 兼容服务如果不校验 API 密钥但要求非空的客户端配置，使用独立生成的长随机占位值。服务端会拒绝包含执行密钥的模型输出，单字符占位值很容易与普通文字重合。Ollama 无鉴权时可使用空值。请勿把其他服务的有效凭据拿来占位。

## 任务控制与断线恢复

客户端深链接可只保留项目和任务组 UUID。禁止放入指令、文件正文、授权或事件游标。刷新时按原组读取，避免其他客户端新建的组切换当前目标。重新登录后须核对账号。转发链接不授予访问权。

服务端仍支持携带可信 Origin 的请求。浏览器发出的显式 `X-CSRF-Token` 必须与请求携带的当前会话相符。另一个标签页更换账号后，旧页面提交草稿、重试或批准会得到 HTTP 401 `SESSION_CHANGED`。丢弃旧界面并刷新身份，禁止自动把旧操作作为新账号重发。

全部路径使用 `/api/v1` 前缀。写请求遵循现有 Origin 或 CSRF 检查。

| 请求 | 语义 |
| --- | --- |
| `POST /projects/{projectId}/agent-groups` | 必须提供 `Idempotency-Key`。相同用户、键和内容返回原组。不同内容返回 409。 |
| `GET /projects/{projectId}/agent-groups` | 最新 100 组。以末项的 `?before={id}` 继续。 |
| `GET /agent-groups/{id}` | 返回当前任务图、状态、尝试、结果、用量、预算、`revision` 和 `event_cursor`。 |
| `POST /agent-groups/{id}/actions` | 必填 `revision`、`action`。原样重发同一次操作不会重复生效。其他客户端已更改时返回 409。 |
| `GET /agent-groups/{id}/history?cursor=0` | 返回严格晚于游标的最多 200 条事件和 `has_more`。续传使用最后一条的十进制字符串游标。 |
| `GET /agent-groups/{id}/events` | SSE 的 `Last-Event-ID` 优先于 `cursor`。收到 `agent` 时按需重新获取详情，收到 `complete` 时关闭。权限变化发送 `error` 后断开。 |

用户命令、动态派发和因撤权而自动取消任务组都会增加 `revision`，普通进度只推进事件游标。重连可以先读取当前组，再从返回的游标订阅。事件只携带任务标识、阶段、时间和序号。会话续订、项目撤权、过期和账号停用在每轮批量查询中重新判断。

- `pause`、`resume` 在组级控制新任务派发。已经开始的调用可以完成。指定 `task_key` 可暂停和恢复尚未派发的节点。
- `approve` 在所需上游结果就绪后，批准指定的等待节点。拒绝时用 `cancel`。批准不能恢复被撤销的模型或插件权限。
- `amend` 传入 `task_key` 和新的 `goal`，只允许改尚未派发的节点。原审批同时失效。用 `add` 传入新的 `task`，可以接续已结束的组，须重新检查输入、工具和依赖。
- `retry` 只处理失败或结果未知的节点，可以指定 `task_key`。已成功的兄弟节点不会重复执行。失败导致的 `blocked` 节点在依赖恢复后重新计算。失败节点若带有 `retry_blocked_by`，表示已用尽可分配预算（`budget_exhausted`）或已达提交上限（`retry_limit`）。对此节点重试或整组重试返回 HTTP 409，组修订号和事件游标保持不变。其他允许重试的节点仍可单独操作。判断时只计入已结算用量，未结算的预留可能退回，不会永久阻止重试。
- `cancel` 可以指定单个任务。取消整组会保留已完成的结果。取消立即阻止发布，外部取消请求在后台按原运行 ID 重送。远端是否已退出要以执行器的实际回执为准。
- `unknown` 表示无法确认执行结果。对它调用 `retry` 先核对同一个运行的回执。只在执行器保证幂等且明确报告 `missing` 时才允许按原 ID 重发。非幂等操作不重发。已提交的非幂等操作即使耗尽预留时长，未取得回执前仍保持 `unknown`。没有查询通道或该操作的核对时间已过时，返回 HTTP 409 和 `reconciliation_unavailable`。其他节点退回的预算不能用来重复提交这项操作。先在外部系统核对执行情况，可取消旧任务，确认安全后再另行发起新任务。不要把失联当作失败重跑。

已提交的 `add` 与权限复核分开处理。重复请求先核对请求人、当前项目权限和该修订的操作摘要。原输入已受理但回执丢失时，即使插件后来停用，仍可查回同一组及追加节点。新操作必须通过最新授权，任务数量与 `added` 事件不会因重放而增加。

另一个需要核对的状态是 `failed` 且 `reconciliation.mode = "unavailable"`。这表示模型调用可能已送达，继续执行的条件却已失效，例如请求中途移除了编辑权限。即便恢复权限或预算还有余额，也不能按同一运行 ID 重发，包括整组重试。已确认用量和未决预留分开保留。没有本次确认标记的历史记录会根据已核验调用数、计费次数和确知收到的拒绝响应保守判断。未出站的预检和已明确收到的拒绝仍按权限与预算决定是否能手动重试。详见[中断和回执实测](../tests/agents/platform-orchestration-receipts.test.ts)。

处于 `unknown` 的节点会在详情中返回 `reconciliation`。按当前宿主与该节点固定的执行器共同判断可用操作。旧服务未返回此字段时，客户端也应隐藏核对操作。只要收到了期限 `expires_at`，客户端就应在到期时收起操作，服务端会在收到请求时复核。

| `reconciliation.mode` | 可用操作 |
| --- | --- |
| `lookup` | 仅按原运行 ID 查询回执。 |
| `lookup_or_replay` | 查询原回执。执行端明确确认记录不存在时，允许同一个 ID 幂等补交。 |
| `unavailable` | 没有可查询的通道。停止自动轮询，核对请求返回 HTTP 409。 |
| `expired` | 原运行预算已到期。核对请求返回 HTTP 409。 |

Ferae 的模型请求和一次性本地程序没有按运行 ID 查询回执的接口。模型请求遭遇 503 或连接在提交后中断时，请先在服务商处检查使用记录，确认安全后再取消旧节点。当前 Linux 插件服务按固定的环境、包摘要和运行 ID 查询。只要原授权有效，重启后可以继续收取同一远端运行的结果。

例如，任务组共 60 秒，A 先预留 50 秒，B 获得剩余 10 秒。B 提交非幂等外部操作后断线。即使 A 提前结束并退回额度，B 的原始 10 秒期限也不会延长。工作进程在执行或对账时发现期限已过且没有确定回执，会停止自动查询并登记外部取消请求。此前已停止自动查询的任务不会因到期而重新唤醒。原运行保持 `unknown`，预留仍计入组预算。此时再次核对返回 409，旧结果不能发布。请先在执行端核实该运行 ID，再取消这个节点。取消会释放组内名额，并保守地将剩余预留计入该任务的消耗。若执行端无法确认实际结果，请勿另起相同操作。其他具备独立预算和名额的任务可以继续。

调整待执行目标时保留本地输入。另一会话修改同一目标后，应展示冲突，让用户明确选择。保存时服务端校验组修订号，竞争时拒绝旧提交。独立应用应在修订变化时关闭失效审批，在退出或失权时清空未提交的草稿。

### 删除有协作任务的项目

项目管理员删除项目前，先让发起者在独立客户端中完成或取消活动任务组。等待批准、暂停、仍在执行或等待回执的任务也属于活动任务。已确认取消的任务组可能还有待送达的停止请求。此时应等 worker 核对，或先归档项目。归档本身不会代替取消。

`DELETE /api/v1/projects/{id}` 遇到这些状态或并发中的任务组操作会返回 `409 PROJECT_HAS_AGENT_TASKS`，不附成员、目标、文件和组 ID。只有项目管理者能触发这项检查。等待审批的节点不会因尝试删除项目而自动获批或取消。没有活动组和待送达请求后，管理者可再次明确选择删除。确认删除会按原有外键移除项目关联的记录，不能用于保留历史。

[项目生命周期用例](../tests/agents/platform-project-lifecycle.test.ts) 用真实 PostgreSQL 等待一次并发创建的事务，并在另一个事务持有任务组锁时核对冲突。模拟回执未知的外部适配器验证从取消到首次送达的间隔。真实执行器中，送达取消和远端进程已经退出仍是不同的事实。

## 审阅并保存研究报告

选中已完成的内置 `research.report` 任务。具备项目编辑权限的用户可核对原版和固定输入、修改正文并保存新版本。报告预览可能截断，编辑前须从原版读取并校验全文，按 LF 换行处理。要求非空且确有变化，最多 512 KiB。

手工提交的版本对项目读者可见。它以原报告为父版本，保留图表和统计文件等全部输入引用。原报告、任务、用量和已生成的汇总保持原样。要让后续 Agent 使用新内容，需显式选入修订后的版本。插件输出、普通输入和自动修改提案不能使用此入口。受保护行限制的是自动替换。人工保存后按已有规则重新定位受保护内容。

两个会话从同一原稿开始时，旧基线会收到 `409 version_conflict`。保留草稿并展示当前头版本，由用户确认下一步。再次从原任务打开审阅时，基线依然是任务的原始输出。

## 文件、预算和运行边界

Ferae 的内置工具允许省略 `version` 和 `environment`。省略时按 `1` 和 `local` 处理，创建时先按原请求核对幂等键，再把实际选择写入任务。任务详情、审批、动态角色和派发时新增的步骤均使用同一选择。旧任务仅在读取时补全，早先已封存的步骤保持不变。此约定不适用于第三方插件或 MCP。后者必须显式指定已批准的版本及执行环境，名称和内置工具相同也不会继承权限。

每个节点都有独立的 `run_id`，对应 `research_jobs.id`。版本输入限定于同项目已封存产物。文献必须在本项目中直接关联且已建立索引，创建时同时固定修订和索引指纹。读取组详情、委派结果传递和发布前会复核权限及来源。用户撤销项目访问后，原任务链接和订阅失效。禁用插件不会删除已获准的历史产物。

编辑建议可以使用 `writing.revise`，令 `input_version_ids` 包含与 `edit_version_id` 一致的共同基线，把待审阅文本放在 `context`。两次修改分别保留独立的提案。接受时由宿主按当前头版本和保护范围重新审阅。调度器不把模型生成的路径作为读写许可，也不将其他人的工作副本挂进子任务。

取消整个任务组会停止后续派发。已经完成的修改提案仍能由原发起人凭当前项目写权限审阅。选中部分修改并确认后，`GET /agent-proposals/{id}` 返回 `applied_id`、原始修改组与实际接受的 `accepted_group_ids`。后续人工编辑不会把已接受的修改重新标成冲突。旧服务未提供分组记录时，界面引导打开合并版本。不能再次接受同一提案的其他分组，重复提交同样的选择返回已有版本。

每个用户跨项目最多保留 32 个活动组。新建任务组和通过 `add`、`retry` 重新打开已结束的组共用这个上限。达到上限时返回 HTTP 429，错误码为 `queue_full`。

worker 启动和之后每分钟检查一批最多 8 个失去项目写权限或文献来源的闲置组，达到用户限额时也会立即检查该用户。组内仍有正在执行、等待外部执行完成或可以派发的节点时，继续使用正常执行和发布检查。仅剩待批、暂停或等待对账等无法推进的工作，且复核确认访问已失效时，按取消处理并记录 `access_changed`，保留成功结果和历史用量。重新获得访问权限后可查看历史，旧的审批和恢复请求不能让已取消的任务再次运行。

每组最多 32 个节点，最长依赖链 8 层。组内并发范围 1 至 8，默认 3。Ferae 每个 worker 进程默认并发为 4，可用 `FERAE_AGENT_CONCURRENCY` 在 1 至 32 间设置。直接调用 `startAgentWorker(host)` 的 SDK 默认值为 8。外部等待释放本地调用槽，同时保留组内额度。每次派发前在组锁内原子预留，模型单次输入、输出上限分别为 32768 和 4096 个 token，任务和组设置可进一步收紧。调用次数、输入和输出 token、累计执行秒数分别受控。

`usage` 只包含已知计量，执行秒数向上取整。并行运行的两个任务分别计时。组和节点的 `charged` 还包括执行中的预留及未知回执的保守扣减。宿主明确确认失败发生在发出请求之前，且确认零调用、零 token 时，退回未用额度。缺失模型用量的成功报告不能发布。节点最多允许 5 次执行提交，回执查询单独记录。

协作模型明确报告截断、拒答或未完成时，该次任务以 `model_incomplete` 结束。即使回复已经构成有效 JSON，也不会据此启动子任务、调用工具、生成候选修改或发布文件。提供方返回的有效计量仍入账。缺失计量时保留模型预留额度，前面已执行的本地只读工具按实际次数结算。兼容旧的 Chat 服务未提供结束标志的情况，不能据此断定没有截断。相同请求键只重放已登记的操作，调整输出上限需在新节点另行选择。

同一 worker 在短事务中最多领取 8 个可运行节点，按上一次派发时间选组，给选中的每组留一个位置。每次领取都扣除本批先前的预留。新发起的本地幂等内置任务可以共用项目写权限锁，但仍逐项复核输入、宿主授权并记录独立执行意图。任一项复核失败会回滚本组本批意图，逐项重新判断，避免其他获准节点受到影响。模型、插件、外部运行及接管保持单独的派发检查。发布仍逐项检查租约和当前授权。

其他节点暂时占满预算时，未执行的任务保留为 `ready`，在额度结算或取消后重新判断。确定超出额度才返回 `budget_exhausted`。未知结果持有的额度和组内并发名额不能借给其他节点。只要仍有空余名额和预算，独立任务可以继续。组内有未决回执且没有正在执行或可继续派发的节点时显示 `unknown`，包括回执占满名额或预留预算的情况。审批不会阻碍仍在有效期内的原运行对账。远端取消在单独的后台流程中送达，失联不会阻塞其他任务。

## 接线与复验

先按[部署步骤](deployment.md)备份并停掉旧实例，执行全部迁移。`050-agent-groups.sql` 增加任务组、任务元数据和事件表，也会读取并重建 `research_jobs` 的类型与队列约束。原有任务保留旧规则。新增的 `agent_task` 必须使用 `agent` 队列，绑定项目且不直接绑定文档。

独立 Workbench 的身份和版本 ID 不进入 Ferae。后端接口在 `server/platform/orchestration/index.ts`，宿主只通过 `AgentHost` 的选择、授权、执行、回执、取消和发布接口接线。

- `pin` 只返回允许保存的标识符、版本、摘要和行为承诺。新任务、执行和发布分别调用 `authorize`。执行器只收到当前节点及其获准的结果集合。外部工具不得取得数据库连接。
- 混合宿主应实现同步、无副作用的 `canLookup(task, pin)`。仅当节点绑定的执行器具有真实查询能力时才返回 `true`。单一宿主未声明该方法时，沿用是否提供 `lookup` 的判断。不可用的通道不能用 `missing` 代替查询结果。
- `execute` 和 `lookup` 在事务外运行，须尊重 `AbortSignal`。耗时操作通过 `request.assertActive()` 和 `request.progress(stage)` 复核租约与权限。阶段只传简短、无敏感内容的代码。
- `publish` 与 `record` 在组锁和作业租约保护下，只能使用传入的 PostgreSQL 连接写入版本和脱敏记录。不要在这两个回调内另开事务或调用网络。后台使用任务尝试表、步骤账本和租约。工作进程崩溃后可接管过期租约，旧进程不得提交迟到结果。

下面命令使用专用、名称以 `_test` 结尾的 PostgreSQL 空库，要求 pgvector、pg_trgm、Node.js 24 和 Python 3。预先通过受保护的环境变量提供 `DATABASE_URL`。测试建立随机 schema，使用独立的会话和回环端口。

```sh
npm ci
NODE_ENV=test FERAE_INTEGRATION_TESTS=1 node --import tsx --test --test-concurrency=1 \
  tests/agents/platform-orchestration*.test.ts
```

测试运行实际 PostgreSQL、Fastify、SSE、Python 和 Node 子进程。一次恢复测试让子进程收到回环 HTTP 服务响应后直接退出，仅将该作业的数据库租约设为过期，再启动新进程按相同 ID 查询。断言外部调用只有一次 POST 和一次 GET，且只有一份步骤记录。模型规划、工具适配器和外部回执服务使用可控测试实现。该套件不会使用真实外部模型或执行生产命令。

## 在项目中快速开始单个任务

独立应用可以为单个节点提供简化入口。仍用相同的 `agents.start` 提交接口。

- 选择已授权的模型后，仅发送本次输入的目标，不附带会话、文件、技能或工具。该节点最多调用一次模型，会消耗模型额度。回答留在个人任务记录中，不自动发布到项目。
- 选择 Ferae 服务器内置的统计或制图工具后，核对并选定一份 CSV 的固定版本。任务名称仅作记录。统计结果保存为新的 JSON 产物，前两列的折线图保存为新的 SVG 产物。两者都不调用模型。

若丢失请求回执，先刷新任务列表。确需重试时用完全相同的内容和请求键读取原结果。多角色协作需要显式配置每个节点的输入、上下文和预算。
