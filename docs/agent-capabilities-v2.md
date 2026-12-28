# 为阅读和工程应用接入 Ferae 项目能力

从具体操作开始。阅读应用可以只提供选资料、提问和引用回跳。工程应用可以先实现选模型、提交工况和查看结果。流程图、知识审阅和外部授权的入口由独立客户端提供。

## 五分钟运行

安装 Node.js 24 和 Python 3。在仓库根目录执行

```sh
npm ci
npm ci --prefix server/workbench
node --import tsx examples/agent-harness/run.ts
```

没有配置模型时会执行真实 Python 程序。先得到 30 MPa，再验证精度不足时的有界重算和超限时的拒绝。程序使用独立 Workbench 的临时本机 HTTP 服务、内存 SQLite 和临时工作目录，结束后关闭服务。无需安装 PostgreSQL、Docker、工作流引擎或 MCP 客户端。试样的轴向应力公式与下文的悬臂梁有限元示例不同。改动示例后可以单独运行 `npm run typecheck:domain`，它会检查 SDK、生成的调用类型和 `examples/` 里的所有 TypeScript 示例。

已通过[公开 SDK 登录](frontend/sdk.md)的应用可以直接访问项目。`client` 为当前用户的 `FeraeClient`。在独立客户端的异步操作中使用以下代码。先从 `(await project.catalog()).items` 中确认该版本与环境仍可用，再让用户确认保存和执行。

```ts
const project = client.project(project_id)
const csv = await project.save({ kind: 'csv' }, 'x,y\n1,2\n2,4')
const key = crypto.randomUUID()
const run = await project.run(
  { tool: 'plot_csv', version: '1', environment: 'local' },
  { kind: 'svg', input_version_ids: [csv.id] }, key,
)
const current = await project.task(run.id)
```

`project_id` 取自用户在当前宿主的选择。保存 `key`、`run.id` 和输入版本。遇到断线先查询同一个任务。使用 `project.subscribe(run.id, cursor, signal)` 接收状态更新，成功后从 `result.version_id` 下载文件。另一次操作生成新键。项目有相关审批规则时按[审批示例](project-constraints.md)取得许可。调用本身不需要模型。

## 从空库启动 Ferae

在装有 Docker Compose 的 Linux 机器上，从仓库根目录启动一次性开发服务。首次安装需要访问 npm 与容器仓库。

```sh
npm ci
npm ci --prefix sdk/client
npm run build --prefix sdk/client
npm run sandbox -- --example
```

临时 API 在 `http://localhost:4333`，独立示例站点在 `http://localhost:4334`。按[快速上手](frontend/quick-start.md)用通行密钥注册，初始化材料只从终端显示的私有文件读取。没有配置模型时仅使用确定性工具。自建服务须配置可信前端来源、通行密钥 RP ID 和受控的工作进程。见[认证边界](frontend/authentication.md)与[部署手册](deployment.md)。

### 只运行独立示例测试

如仅验证示例，可使用另一个空测试检出和 Docker Compose。下列测试端口与开发服务独立，不要把测试生成的环境文件载入开发终端。

```sh
export COMPOSE_PROJECT_NAME="ferae-example-$$" FERAE_TEST_DB_PORT=47821 FERAE_TEST_APP_PORT=47822
node scripts/test-v2-db.mjs
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx \
  --test --test-concurrency=1 tests/domain/example-apps.test.ts
node scripts/test-v2-db.mjs --down
```

启动测试前，请确认端口和 Compose 项目名未被使用，且 `work/v2-tests` 不含旧配置。测试用临时用户和独立子进程运行梁计算、文献对照和可恢复工作流三个命令。子进程通过 HTTP 访问项目。

## 在独立前端使用浏览器 SDK

想先运行一份完整页面，可直接使用[独立悬臂梁对比应用](../examples/beam-study/web/README.md)。它展示了从当前项目发起计算、刷新后重开报告和下载两版 CSV 的全过程。

向维护者取得与服务匹配的 [`@ferae/client` 发行包](sdk/README.md)。按[客户端接入](frontend/sdk.md)创建独立实例，完成登录、确认项目后调用 `client.project(projectId)`。工作区、项目和资料的写权限分别检查。换账号或退出后重建客户端绑定。扩展工作台需要另装[隔离宿主](frontend/extension-host.md)。

需要可独立安装的终端与 TypeScript 工程时，先构建 SDK，再执行 `node examples/export.mjs ../ferae-examples`。导出清单、会话文件、工具凭据与账号边界见[独立样例说明](../examples/standalone.md)。独立 Workbench 按[连接指南](agent-harness-v2.md#在独立-workbench-调用模型或工具)单独授权。

## 按需选入口

| 我要做的事 | 可直接复用 | 额外依赖 |
| --- | --- | --- |
| A 一次文本生成 | [`agentCalls(sdk).ask`](agent-harness-v2.md#在独立-workbench-调用模型或工具) 或原 `provider.generate` | 已配置的模型 |
| B 一次工具执行 | `calls.tool`，或上方 Ferae 制图示例 | 宿主已注册的工具 |
| C 普通单 Agent | `calls.agent`，Ferae 使用 [`project.research`](agent-harness-v2.md#用现有研究-agent-分析指定修订) | 支持工具调用且已授权的模型 |
| D 可定制的预设 | [`measure` 示例](../examples/agent-harness/client.ts) 只开放载荷，预算和工具由宿主决定 | 仅按预设需要 |
| E 自定义 Harness | [试样工具、受限参数、程序和校验](../domain-sdk/examples/specimen-host/specimen.ts)，[工程执行器](../server/engineering/beam.ts) | 可完全使用确定性代码 |
| F 组合几个执行者 | [可视工作流](visual-workflows.md) 绑定单 Agent、指定外部运行或协作组产物，[MCP 委派](external-agents.md#内部任务委派给外部-agent) | 按实际节点安装和授权 |
| 只接入项目服务 | [Ferae SDK](frontend/sdk.md)、[OpenAPI](openapi.json) | 登录会话和允许的前端来源 |
| 让独立程序访问项目 | [外部客户端配置、stdio、HTTP、Codex](external-agents.md) | 限项目、有效期和操作的令牌 |
| 接入受控主机 | [Linux 和 SSH](agent-linux.md) | 受信的环境绑定、工作区和固定程序 |
| 复核结论和结果 | [知识检索](project-knowledge.md)、[自定义约束和验证器](project-constraints.md)、[来源查询与重跑](provenance.md) | 向量检索另需已授权的嵌入模型 |

独立 Workbench 的 `space`、`session`、SQLite 版本和 Bearer 只对该宿主有效。Ferae 的资料修订、产物版本、任务和用户会话有各自的类型。原生编辑器工作副本和外部客户端也各自绑定来源。跨宿主移动内容须取得源端读取权限和目标写权限，并在目标端生成明确的新版本。不要把另一宿主的 ID、令牌或本地路径当成当前资源。

旧的 `sdk.start`、`sdk.run`、`project.run`、提问、研究任务、个人线性模板和工具定义仍可按原格式使用。新增高级接口不会为旧请求创建团队或委派任务。安装根依赖后，独立 Workbench 可用 `npm run workbench` 启动。使用独立锁文件的步骤及扩展模型、上下文、生命周期、预算和输出的例子见 [Harness 指南](agent-harness-v2.md)。[领域 SDK](domain-sdk.md) 说明如何加入普通领域工具。

## 两个应用和一个流程

- [科研阅读](provenance.md#文献比较示例) 可以使用 Planck 与 SH0ES 的摘要摘录，也可以[直接选择两篇已导入 PDF 的修订](provenance.md#用资料库中的两篇完整-pdf)。两个来源的口径不同。先让研究者检查冲突，再修正主张并提议保存知识。报告保留原文位置和证据指纹。新会话可以打开私人草稿和原始引用。
- [工程计算](engineering.md) 使用固定 Python 程序求解 16 个 Euler–Bernoulli 梁单元，独立检查解析解。可改变宽度、对比两个方案、回到旧模型、单独重建报告。模型意图与程序核验结果分开。这个教学算例不提供工程认证。
- [流程编辑和恢复](visual-workflows.md) 在图上连接节点，保存个人模板后单独绑定版本和运行参数。流程记忆的编辑、采纳和删除由个人控制。迁移到其他项目只复制经过筛选的步骤结构。遇到需要确认的步骤，用户可以离开页面再回来审核。

## 公共接口

下表路径均在 `/api/v1` 下。`P` 代表当前项目 `/projects/{projectId}`，外部客户端管理沿用 `/projects/{id}`。以生成的 [请求和响应类型](../sdk/client/src/generated-api.d.ts) 为准。

| 用途 | 路由 |
| --- | --- |
| 知识检索、历史与审阅 | `POST P/knowledge`、`POST P/knowledge/search`、`GET P/knowledge/{entryId}`、`POST P/knowledge/{entryId}/review` 和 `/index` |
| 强制条件与执行额度 | `GET/POST P/constraints` 和 `P/run-approvals`，各自的 `POST /{id}/review`，另有 `POST P/run-approvals/approve-batch` |
| 客户端、审计和撤权 | `GET/POST P/external-clients`、`GET P/external-clients/{client}/audit`、`DELETE P/external-clients/{client}` |
| 独立客户端 | `POST /external/call`、`POST /external/mcp`，由同一权限服务执行 |
| 文件建议 | `GET P/external-edits`、`POST P/external-edits/{id}/review` |
| 设计、启动和查看 | `GET/POST P/visual-workflows`、`GET/PUT P/visual-workflows/{id}`、`POST P/visual-workflows/runs`、`GET/POST /jobs/{id}/visual-workflow` |
| 流程经验 | `GET/POST P/workflow-memory`、`PUT P/workflow-memory/{id}`、`POST P/workflow-memory/{id}/template` |
| 实际来源 | `GET P/provenance/{id}` 读取版本依赖和影响，`?scope=inputs` 仅取上游 |

## 权限与数据生命周期

| 数据 | 归属、留存和重新授权 |
| --- | --- |
| 知识 | 归项目，作者和外部提议者分开记录。审阅前保留旧确认版。归档保留历史，检索按当前权限、来源、状态和版本过滤。 |
| 约束和运行批准 | 项目负责人审核，提议、变更、停用和审批均留记录。规则不依赖召回。验证缺失会阻止封存。用户可以保留未完成草稿，上传草稿受原系统限额和 24 小时清理规则约束。 |
| 可视流程与经验 | 属于用户和项目。模板保存版本，运行保存快照，删除经验追加墓碑。流程审批随任务保留，撤权或重新加入不会恢复旧批准。 |
| 文件版本与依赖 | 沿用 `work_versions` 和 `work_artifacts`。比较并更新版本头，旧结果仍可查询。来源图展示已发生的事实，手动上传的依赖是提交者声明。追溯和重跑不保证模型输出字节相同。 |
| 外部访问 | 授权人、客户端、项目、输入与输出范围独立绑定。签发只返回一次明文。撤销不删除已发布的项目历史，也不能追回已经下载的文件。会话和外部令牌不得混用。 |

模型引用列表只列出实际引用。单轮和多轮问答的访问控制另外保留本次提供给模型的全部原文依赖，包括没有被引用的命中项。产生新一轮回答、压缩历史和发布结果时复核输入。撤销其中一份资料的访问权会隐藏依赖该资料的旧回答。旧记录只能复核当时实际保存的依赖，无法从回答倒推未记录的输入。

“只读知识助手”“文件审阅者”“工程复核者”“研究协作者”“计算执行者”和“流程操作员”都是范围预设。用户可以逐项修改、缩短有效期和撤销。它们不改变项目成员角色。模型可以提出语义建议，确定性的账号权限、操作范围、刚性约束、领域验证器、用户要求的人工确认分别生效。对**相同操作**的单份许可可设置 1–100 次，五次是示例额度。策略要求逐次审批（`each`）时只能批准一次。要一次确认多组不同参数，请使用[批量审批](project-constraints.md#一次确认多组不同的参数)，由项目管理者一次审阅本人在同一程序版本、环境和输出类型下的 2–5 组固定输入。每组只批准一次且必须另存为新产物，逐次审批规则下不可批量操作。更换参数版本、工具、环境或适用规则需要重新确认。自动通过某个流程复核节点不授予下一步的工具权限。服务无法撤回用户在平台外独立授予的 SSH 访问。

## 运维与实现依据

升级前按[部署说明](deployment.md)备份并停止旧工作者。迁移由现有 `migrate()` 按文件名执行。保留 022 与 036 的兼容升级逻辑。042–049 增加外部授权、约束、知识、执行批准、可视流程、撤权、来源索引和委派模板。复用平台线 053、054 持久化对话文档和原始项目。060–063 增加文件建议、失效等待清理、子任务批准绑定和运行中产生的输入版本许可。064 保存精确的原文块和修订依赖。065、066 固定个人执行器部署与客户端连接。067 支持按用户和原项目检查对话历史。068 为未确认的远端取消通知记录重试时间。069 对齐执行环境绑定，070 补发需要确认的撤权取消通知。完整顺序以[迁移文件](../server/migrations/)为准。多副本需部署相同的可信工具与验证器版本。

- [T3 Code](https://github.com/pingdotgg/t3code) 的独立工作树和 [Orca](https://github.com/stablyai/orca) 的远端运行与会话恢复说明了协作中的两个边界。每个编辑者要保留自己的工作副本，断开客户端后任务仍由执行环境持有。两个仓库的源代码均采用 MIT 许可证。本项目使用已有版本头、任务日志与 SSH 绑定，没有引入它们的运行时或界面资源。
- [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/guides/agents/) 的工具和指令组合，以及 [LangGraph 持久化](https://docs.langchain.com/oss/javascript/langgraph/persistence) 和 [Temporal Activity](https://docs.temporal.io/activity-definition) 对重试边界的区分，帮助确定少量宿主扩展点。恢复使用现有租约、账本和幂等键。
- [React Flow 保存与还原](https://reactflow.dev/examples/interaction/save-and-restore) 是[历史画布](architecture/client-handoff.md)的实现参考，当时采用 `reactflow@11.11.4`（MIT）。Ferae 服务端独立检查图结构、参数和执行条件。现行 MCP 连接依据[MCP 传输规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)，使用官方 `@modelcontextprotocol/server@2.6.0` 和同版本客户端。分发须保留依赖许可证及适用声明。

- [DVC 的受影响步骤重算](https://doc.dvc.org/command-reference/repro) 和 [RO-Crate 1.2 的来源描述](https://www.researchobject.org/ro-crate/specification/1.2/provenance.html) 启发了版本依赖分析与清单导出。清单是本项目的轻量 JSON 格式。没有引入 DVC 服务或声称通过 RO-Crate 合规认证。

构建后用 `npm run api:generate`、`npm run workbench:api`、`node scripts/domain-types.mjs` 核对类型。普通路径的最小量测工具是 [measure-agent-paths.mjs](../scripts/measure-agent-paths.mjs)。只对独立测试库执行，使用同一脚本依次测基线和候选，记录预热、样本数、SQL 次数和耗时。模型路径使用本地固定响应以排除网络和推理速度波动。

历史页面启动实验使用空缓存 Chromium 和短 Markdown，丢弃首轮后保留七次观测，记录正文首次可绘制时间、JS 与 CSS 解码体积及可选能力请求。原始脚本见 `39d1c0478cd164578dd2791bb186ba55ded8218f:scripts/measure-reading-start.mjs`，旧结果和条件见[历史索引](history/README.md)。当前服务按[后端性能记录](architecture/performance.md)复核。
