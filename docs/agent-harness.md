# 领域开发者快速开始

已有阅读项目从 [项目 SDK](#在现有阅读项目中提问) 开始。只想验证一次计算、模型或工具调用，可以直接运行下面的独立示例。两种宿主的身份、会话、项目和版本各有作用域。它们复用工具校验和 Agent 循环，不会自动复制用户资料。

## 五分钟运行一次真实计算

在仓库根目录使用 Node.js 24 和可从 PATH 找到的 Python 3。Python 只用标准库。没有模型配置时，这条命令只做确定性计算。

```sh
npm ci
npm ci --prefix server/workbench
node --import tsx examples/agent-harness/run.ts
```

[示例应用](../examples/agent-harness/demo.ts) 临时启动本机 HTTP 服务，使用进程内随机令牌和内存 SQLite。它保存一份试样，调用隔离工作目录中的固定 Python 程序，比较两个截面，检查报告的父版本与输入版本，最后关闭服务。这条路径无需 PostgreSQL、容器、SSH、前端构建、插件或模型。

| 操作 | 期望结果 |
| --- | --- |
| 单次工具调用，90 N、3 mm² | 30 MPa，模型调用数 0 |
| 预设，100 N、3 mm² | 两位小数达不到精度要求，明确重算一次，得到 33.33333333 MPa |
| 将截面改成 4 mm² 后再运行 | 25 MPa，首份报告仍可下载 |
| 改成 260 N、4 mm² | 65 MPa 超过示例上限 60 MPa，任务返回 `validation_failed`，有效报告保持原版本 |

计算采用均匀轴向应力公式 σ = F/A，1 N/mm² = 1 MPa。它不包含有限元、屈曲或疲劳分析。示例阈值只为演示验证逻辑，不能作为材料许用值或工程认证。Python 通过普通工作区运行，有当前服务账号的主机权限。示例仅允许服务器固定的程序和参数，用户数值作为 JSON 文件传递。

**上限判定与报告精度分开处理。** 验证器用公共约束模块的十进制乘积比较原始载荷和「应力上限 × 截面」。输入以 JSON 数值在 JavaScript 中可表示的值为准。24.6 N 作用在 0.41 mm² 上正好达到 60 MPa，可以通过。若改为 24.600000000000005 N，即使报告会舍入为 60 MPa 也不能通过。

试样预设先保留两位小数，正载荷不能报告为零。独立复算要求绝对误差不超过 10⁻⁶ MPa、相对误差不超过 10⁻⁶。精度不足时允许再计算一次，保留八位小数，小于 0.1 MPa 时增加小数位数以保留至少八位有效数字。两次仍未达到精度时返回 `numerical_check_failed`，保留上次有效报告。该示例使用 `specimens` 第 2 版与 `lab-2` 验证逻辑。

## 在现有阅读项目中提问

Ferae 项目使用 PostgreSQL/pgvector、登录会话和已授权的模型配置。`client` 是独立应用按[SDK 指南](frontend/sdk.md)登录的实例。`project_id` 来自用户选定的项目。先查当前能力和模型授权。以下示例各自位于操作函数中，有默认聊天模型时可省略 `provider_id`。

```ts
const sdk = client.project(project_id)
const { answer, citations } = await sdk.ask('叶片如何冷却？', {
  document_ids: [document_id], provider_id,
})
```

这次请求复用 `POST /api/v1/conversations`，默认全文检索。它返回已核验的 `document_id`、`revision_id`、`source_block_id` 和 `locator`。无可引用证据时服务会拒绝回答。需要混合检索时传 `retrieval_mode: 'hybrid'` 并配置向量模型。若用户选定了**历史修订**，使用下一节的 `research`，因为会话问答按资料范围检索。

持续问答使用个人线程。先保存请求键，断线后只对同一内容复用这个键。线程详情会按当前权限隐藏不能访问的来源。

```ts
const thread = await sdk.newThread('冷却方案')
const key = crypto.randomUUID()
const message = await sdk.sendMessage(thread.id, {
  question: '实验条件是什么？', document_ids: [document_id],
  provider_id, retrieval_mode: 'fulltext',
}, key)
const updated = await sdk.thread(thread.id)
const reply = updated.messages.find(m => m.id === message.id)
// 仍在生成时，可以稍后刷新线程或显式取消
if (reply?.status === 'running' && userCancelled) {
  await sdk.cancelMessage(thread.id, message.id)
}
```

### 用现有研究 Agent 分析指定修订

模型需要已确认的工具调用能力。服务器继续使用原有的 `research_task`、ToolGateway、TaskLedger、原文指纹、预算、租约和引文复核。先由应用获取用户明确选定的资料和修订。这里的 `revision_id` 是文献修订 UUID，不能填入公共产物版本、独立 Workbench 版本或本地路径。

```ts
const key = crypto.randomUUID()
const job = await sdk.research({
  document_id, revision_id, provider_id, question: '哪些试验支持这一结论？',
  budget: { model_calls: 4, tool_calls: 6 },
}, key)

for await (const state of sdk.watchResearch(job.id)) {
  console.log(state.status, state.event_cursor)
  if (state.status === 'waiting_authorization') break
}
const latest = await sdk.researchTask(job.id)
const { items: steps } = await sdk.researchSteps(job.id)
```

保存 `job.id` 和最后收到的 `event_cursor` 即可用 `sdk.watchResearch(job.id, cursor, signal)` 续读。中止监听只关闭连接。要停止执行，调用 `sdk.cancelResearch(job.id)`。若选择插件工具，按已有任务契约传 `plugins` 并显式设置 `budget.egress_bytes`，仍需服务器核对安装、源站和授权。

普通项目工具继续走 `sdk.catalog()`、`sdk.run(binding, { kind, input_version_ids })`、`sdk.subscribe(run.id)` 和 `sdk.download(version_id)`。详见 [领域 SDK](domain-sdk.md)。这条路径不依赖研究 Agent 或独立 Workbench。

### 让研究 Agent 使用用户选中的项目知识

在任务表单选择项目和资料，查找已确认的知识，勾选允许发送给本次模型的条目。也可以在应用里显示检索结果，等用户勾选后才提交。下例的 `selectedIds` 来自用户这次选择，类型为 `Set<string>`。

```ts
const page = await sdk.knowledge.search({ q: '冷却', status: 'confirmed', limit: 20 })
const knowledge = page.items.filter(item => selectedIds.has(item.entry_id))
if (!knowledge.length || knowledge.length !== selectedIds.size) throw new Error('请核对当前页选择')
const job = await sdk.research({
  document_id, revision_id, provider_id, question: '试验数据支持哪种冷却方案？', knowledge,
})
```

若页面已展示模型配置的版本，可以给 `sdk.research` 增传 `expected_provider_revision_id: provider.revision_id`，避免在用户操作期间自动换成新配置。SDK 从每个条目只复制 `entry_id`、`version` 和 `content_hash`。模型获取被选版本的标题和正文。文献引用仍须来自本任务检索到的原文块。普通任务省略 `knowledge` 即可。作用域、大小、版本更新和权限变化见[知识审阅](project-knowledge.md#给研究任务提供背景)。

### 用临时数据库验证这几行代码

[真实 HTTP 集成测试](../tests/domain/harness.test.ts) 使用独立测试 schema、真实 Markdown 上传、解析、PostgreSQL 检索、任务工作者与 SSE。模型是只引用实际输入的本地协议夹具。测试验证同键重发、跨项目请求、旧修订和撤权。请在专用测试目录中使用空闲端口。

```sh
export FERAE_TEST_PROJECT="ferae-test-harness-$$"
export FERAE_TEST_DB_PORT=47111 FERAE_TEST_APP_PORT=47112
node scripts/test-database.mjs
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 tests/domain/harness.test.ts
node scripts/test-database.mjs --down
```

测试脚本只在首次启动时生成 `work/database-tests/.env`。已有测试目录时，请指定独立的 `FERAE_TEST_STATE_DIR` 并相应修改 `--env-file`。不要复用线上连接或其他团队的 Compose 项目。

## 在独立 Workbench 调用模型或工具

独立 Workbench 使用仓库根目录的共享编辑保护模块和解析器。使用 Node.js 24，在仓库根目录启动。已按本页开头安装依赖时，直接执行第二条命令。

```sh
npm ci
npm run workbench
```

需要使用 Workbench 自己的锁文件时，保留根依赖，再运行 `npm ci --prefix server/workbench && npm start --prefix server/workbench`。两种启动方式都无需 PostgreSQL。

服务默认只监听本机。按 [工作台连接指南](agent-workbench.md) 创建工作区和会话。宿主把当前用户的临时 Bearer 请求头留在内存中，不传入 URL、前端构建变量或文件内容。`workbenchOrigin` 是可信工作台服务源地址，不带尾斜杠。`headers` 只附带该服务的临时 Bearer。已有 `connect` 客户端只需再调用 `agentCalls(sdk)`，独立安装和调用见[外部样例](../examples/standalone.md)。

```ts
import { connect } from '@ferae/client/client'
import { agentCalls } from '@ferae/client/harness'

const sdk = connect({ api: workbenchOrigin + '/api/v1', space, session, headers })
const calls = agentCalls(sdk)
```

### 一次普通模型调用

在可信服务进程设置 `WORKBENCH_MODEL_URL`、`WORKBENCH_MODEL`，需要时提供 `WORKBENCH_MODEL_KEY`。URL 应包含兼容 Chat Completions 的根路径，例如 `/v1`。无模型时会返回 `provider_required`。

```ts
const answer = await calls.ask('将这句话改写得更简练：试验测量了三个样件。')
```

它复用原任务入口，提交 `template: 'agent'`、`tools: []` 和空附件，只调用一次 `Provider.generate`。不会向模型发送工具、会话历史、检索上下文或文件。只需在可信服务内直接生成文本时，原有 `await provider.generate(prompt, signal)` 也可单独使用，调用者负责授权和预算。

### 单次工具调用

例如将用户保存的 `main.mjs` 版本交给 Node 解析器。不会执行上传的 JavaScript。

```ts
const checked = await calls.tool('check_javascript', [saved.id])
if (checked.status === 'succeeded' && checked.steps[0]?.validation === 'passed') {
  console.log((await sdk.artifact(checked.id)).text)
} else {
  console.warn(checked.reason ?? '语法未通过验证')
}
```

这里设置 `calls: 1, models: 0`。工具可以接收严格校验的参数，例如样件宿主的 `calls.tool('axial_stress', [specimen.id], { forceN: 90 })`。旧模板仍按原来的 `sdk.start`、`sdk.run` 调用。任务执行结束与验证合格是两个状态，应用要同时检查 `status` 和步骤的 `validation`。

### 默认单 Agent

模型只能请求当前任务授权的工具。附件按版本 ID 明确选择，读取以步骤的 `inputs` 记录。

```ts
const result = await calls.agent('读取 chapter.md，列出三个待核实的说法', {
  inputs: [chapter.id], tools: ['read_text'], budget: { models: 3, calls: 2 },
})
```

### 领域预设

宿主已注册样件模板后，前端可以只提供试样选择和施加载荷两个控件。

```ts
const measure = calls.preset({
  template: 'measure', goal: '分析试样', tools: ['axial_stress'],
  budget: { calls: 2, models: 0 },
})
const report = await measure([specimen.id], { forceN: 100 })
```

预设只允许覆盖 `forceN`。应用层的封装负责便利性，真正的限制来自服务器的严格参数 schema、工具授权和结果验证。模板目录中的可选 `parameters` 是输入 JSON Schema。参数会随任务持久化，限 32 KiB，不得传递凭据。

### 自定义 Harness

参考 [完整的试样工具、模板与验证器](../domain-sdk/examples/specimen-host/specimen.ts)。受信开发者用 `tool` 声明读取、写入、程序和参数，按需用 `single(tool)` 开放直接调用。模板的 `decide` 按已完成步骤返回 `{tool, args}` 或 `{done}`，需要模型时返回 `{model: true}` 交给原循环。始终需要模型的模板设置 `needsModel: true`。模板不能靠请求中多填几个工具扩大自己的工具集合。

```ts
import { chatProvider } from './server/workbench/provider.js'
import { createWorkbench } from './server/workbench/http.js'
import { specimenLab } from './domain-sdk/examples/specimen-host/specimen.js'

const lab = specimenLab(workspace => approvedLimits.get(workspace))
const app = createWorkbench({
  database, tokens, host, environments: ['local'],
  extensions: [lab.extension],
  harness: lab.harness,
  // 只有模型场景需要 provider
  provider: chatProvider(modelURL, model, key, { maxTokens: 1024, temperature: 0.2 }),
})
```

| 可选定制 | 行为 |
| --- | --- |
| `instructions`、`context(state)` | 系统说明由受信宿主提供。检索文本按不可信数据放入每轮模型请求，不能直接授权。模型可能引用这些文本，只能提交当前用户有权查看、且允许发送给模型的内容。 |
| `allowTool(state, name, args)` | 获得通过 schema 解析的参数，必须明确返回 true 才能继续。工具、附件和程序白名单仍然生效。 |
| `validate(state, name, result)` | 在同一步的文件组写入前复核。返回 false 会拒绝整组文件，保留历史。 |
| `acceptAnswer(state, answer)` | 在非人工等待的任务结束前检查最终答复。拒绝后不会发布该答复，不会回滚此前已完成的独立步骤。 |
| `version` | 受信策略修订号。修改策略语义时递增。模板、工具语义变化时递增对应扩展的版本。执行期间会核对策略修订，恢复和采纳还会核对计划摘要。 |

**人工审阅与分段采纳**。启用 `validate` 后，Workbench 会在等待验证前保存本步输出的内存快照。验证通过的草稿仍需人工采纳。比如载荷和重算结果分别占一段，仅替换载荷会使报告与验证结果不符。审阅时可采纳完整候选，或选取能还原相同字节的全部修改组。若分段选择改变了内容，接口返回 `409 validation_failed`，任务仍待审阅，文件头不变。需要另一种组合时，请生成新候选并重新验证。

服务端在生成候选的步骤事件中记录整体验证。即使重启后同版本的宿主移除了验证器，已记录整体验证的候选仍须完整采纳。宿主未配置 `validate` 且候选没有整体验证记录时，独立 Markdown 段落（`independentParagraphs: true`）仍可按合法分组选取。文件格式检查与最新的[编辑保护](agent-edit-boundaries.md)始终生效。完整候选涉及受保护的内容时，即使验证通过也会返回 `409 edit_blocked`。

使用 Workbench 的 `GET /api/v1/workspaces/{space}/versions/{choice}/edit-diff` 获取分组。向 `POST /api/v1/workspaces/{space}/tasks/{id}/review` 提交 `{ choice, groups }`，其中 `choice` 为候选版本 ID，`groups` 仅包含选中的组 ID。省略 `groups` 表示采纳完整候选。不要在失败后自动改成整份采纳。

工具通过 `ctx.scope` 获取宿主固定的工作区、操作者、会话、任务和环境。样例的约束 Map 由程序在测试进程中注入，进程退出即消失。正式 Ferae 项目应在自己的授权服务中读取和强制检查约束。独立 Workbench 的账号和对象 ID 不能直接访问 Ferae 数据。Markdown 报告只是演示结果，不能代替项目正式验收。

嵌入式 Workbench 可通过 `store.open(actor, spaceId)` 取得本次工作区授权。撤销后，曾打开的工作区不能继续读取文件、任务或审阅事件。即使重新授予同名成员，也要重新打开工作区。恢复历史时使用已发布版本或已经接受的版本 ID，候选稿只能走审阅流程。独立 Workbench 的授权只适用于对应工作区。

### 按需要组合角色

示例在同一授权工作区用两个独立会话分担当前版检查与旧版复核，两者使用同一测试账号。应用明确指定各自读取的版本，并通过任务步骤核对实际读取记录。需要远端工作区时由受信宿主注入已授权的 [Environment](../server/workbench/environment.ts)。多人授权、远程 Agent 调度和平台图验证由各自宿主负责。这个 SDK 不维护第二个任务调度器。

长任务建议先调用 `const run = await sdk.start(request)` 并保存 `run.id`，随后用 `await calls.wait(run.id, signal)` 读取事件流和最终快照。中止监听不会重发任务。显式取消用 `sdk.cancel(run.id)`。等待人工审阅时，调用 `sdk.review(id, choice)` 提交选中的提议版本 ID，或传 `null` 拒绝。恢复中断的外部步骤前，应先确认上次操作是否已产生副作用。确认安全后才可调用 `sdk.resume(id, { confirmRetry: true })`，已完成步骤按原有断点规则处理。

## 验证模型和兼容性

```sh
npx --no-install tsc -p tests/workbench
npx --no-install tsc -p domain-sdk
npm run test:workbench
NODE_ENV=test node --import tsx --test tests/domain/workbench.test.ts
```

需要可核验的真实 CPU 推理时，先在仓库根目录准备临时依赖和模型。下例针对 Linux x64，下载约 1.12 GB。模型来自 [Qwen2.5-1.5B-Instruct-GGUF](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/tree/91cad51170dc346986eccefdc2dd33a9da36ead9)，许可证为 Apache-2.0。推理适配器使用 MIT 许可的 node-llama-cpp 和预编译 CPU 后端。依赖、权重都保留在忽略目录中。

```sh
set -eu
umask 077
mkdir -p work/inference
npm install --prefix work/inference --omit=optional --ignore-scripts --save-exact node-llama-cpp@3.22.5 @node-llama-cpp/linux-x64@3.22.5
if [ ! -e work/inference/qwen.gguf ]; then
  curl -fL --proto '=https' --proto-redir '=https' --max-filesize 1117320736 \
    'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf' \
    -o work/inference/qwen.gguf
fi
echo '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e  work/inference/qwen.gguf' | sha256sum --check
TEST_MODEL_PORT=47110 TEST_MODEL_THREADS=3 TEST_MODEL_TIMING=1 node tests/workbench/local-inference.mjs work/inference/qwen.gguf
```

等回环监听就绪，再在另一终端运行下面的命令。测试端点只适合合成内容。它用 JSON 语法约束把模型决策映射成工具调用，未验证厂商原生工具协议。模型输出和耗时可能随设备、并发和采样变化。建议依次运行，预留空闲 CPU。超出默认 90 秒任务预算会返回 `budget_exhausted`。

```sh
export WORKBENCH_MODEL_URL=http://127.0.0.1:47110/v1
export WORKBENCH_MODEL=Qwen2.5-1.5B-Instruct
node --import tsx tests/workbench/live-model.ts
node --import tsx examples/agent-harness/run.ts
```

设计参考了 [OpenAI Agents JS 的模型配置与结果检查](https://github.com/openai/openai-agents-js/blob/main/packages/agents-core/src/agent.ts) 和 [Pi 的上下文转换、工具调用前后检查](https://github.com/badlogic/pi-mono/blob/main/packages/agent/src/agent.ts)。两者上游均标为 MIT。此处仅借鉴接口分工，沿用仓库的 `drive`、`invoke`、Engine 和 ToolGateway，没有复制第三方代码或引入额外运行时依赖。
