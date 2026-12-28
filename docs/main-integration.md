# Ferae 主线整合与功能清单

Ferae 1.0.0 独立交付后端、处理器、公开 HTTP 协议、SDK 及可选组件。产品界面、桌面打包与站点发布可以各自演进。新客户端从[接入指南](frontend/README.md)开始。维护者请先读[后端设计](backend-developer-guide.md)和[验证命令](../CONTRIBUTING.md)。

## 提交来源

下表记录公开发布前的模块来源。来源编号只用于追溯[历史契约摘要](api/baselines.json)和下方的功能清单。公开仓库从独立的首个提交开始。

| 代号 | 来源 | 原提交 | 处理 |
| --- | --- | --- | --- |
| M | main | `c1a9360752fca8a096d10a9dcf28b7240635b0e2` | 保留身份、阅读、研究、凭据、存储和 TS/Rust 管线，作为第一父历史 |
| W | work | `2168afb4abc0afb00fa6ace798a8ddfe1c0ba902` | M 的祖先。使用已集成的处理器和分发工作 |
| F | feat/agent-framework | `bbffc53fd17d35ba3ab8808e8fc2f30602b0bda8` | 独立 Workbench、执行协议、工具与恢复 |
| E | feat/agent-edit-boundaries | `bbf8d36af2f6d067b9b29248d921533270982a35` | 原文锚点、字符边界和提议审查 |
| P | feat/backend-performance-foundation | `408a5f5103b77d07ec03244b0632b891d75af01a` | 领取调度、处理管线、测量和事件 |
| D | feat/domain-extension-sdk | `2498e2f4a22a0940137b8263bb1cee45ba47352c` | 领域工具、清单和开发者接口 |
| L | feat/linux-research-execution | `dc147135257018ba78ef713eb2e1606c988df25c` | 用户环境、远程工作区与执行回执 |
| N | feat/native-editor-roundtrip | `4e0e1181bd1ebdb487d8dee63641f0779223510f` | 外部编辑器、依赖固定与回传 |
| T | feat/workflow-templates | `091ce7d0ff13297b1c3b884acc013c671bd0de50` | 模板版本、运行、局部重试 |
| H | handoff/agent-workbench-c-44accfb | `44accfbba9da39f3acb9be649d7ea1449cc50132` | 保留阶段交接和回归用例 |
| A | integration/agent-workbench-v1 | `31833182a68e2ae5123aac5ef394507264eea9f7` | 包含 F、E、P、D、L、N、T、H，合并一次 |
| B | feat/agent-capabilities-v2 | `39d1c0478cd164578dd2791bb186ba55ded8218f` | 协作、外部客户端、审批、知识、图工作流、工程求解 |
| C | feat/agent-platform-v2 | `079661574794a3fff9b2910374d75deadf1de40f` | Agent 私有执行、编排、工具、插件、程序审核和领域 UI 宿主协议 |
| S | split/backend-api | `3821362f7fea38ab05162e01d4478753781f3cce` | 采用独立发行边界，逐项核对原删除清单，保留新加入的业务模块与测试 |

## 交付边界

1. [Fastify 入口](../server/app.ts)装配主服务，`/health` 检查数据库。业务路径统一为 `/api/v1`，不挂载产品 SPA。未知路径返回 JSON 404。经[明确允许的客户端](../server/client-origins.ts)可同站跨源使用原有 Passkey、Cookie 和 CSRF。
2. [主服务](openapi.json)契约 2.1.0 包含 238 条路径、301 个操作，[独立 Workbench](../workbench/openapi.json)有 25 个操作。两个宿主各有身份、空间和事件协议。对主服务的通用客户端可用 `client.api`、`client.request`。表中只列代表入口，完整方法、参数、访问范围与返回类型查[操作目录](api/operations.md)。
3. [客户端包](../sdk/client)包含浏览器可用的类型、会话、上传、领域和阅读协议。[扩展宿主](../sdk/extension-host)单独打包。`examples/` 是独立消费者，构建与运行主服务无需安装这些项目。`domain-sdk/` 维护领域开发和打包工具，`server/workbench/` 可以独立启动。
4. [界面交接](architecture/client-handoff.md)按来源提交列出页面、测试、交互约束和新宿主责任。[版本说明](history/README.md)记录了公开仓库的范围。页面布局、选区绘制和本地文件选择留在客户端。证据生成、写权限、版本冲突、作业执行及批准范围由服务端负责。
5. [迁移规则](migration/database.md)保留已发布 SQL、资料修订、SourceBlock、locator、旧授权密文和已入队的处理计划。原有 Cookie、数据库与卷名、加密上下文、兼容的协议名与原生二进制名继续使用。`FERAE_*` 选项兼容旧部署的 `VIBE_*`，优先次序见[实现](../server/environment.ts)。`DATABASE_POOL_SIZE` 等既有通用配置不改名。

## 功能去向与复验

以下每行的“来源”对应上表完整提交。列出的是当前实现保留或修正的行为。HTTP 路径相对于 `/api/v1`。在入口列，`D` 表示 `/documents/{id}`，`P` 表示 `/projects/{projectId}`，`Workbench` 表示独立运行的宿主。实现列无目录前缀的服务模块均位于 `server/`。具体参数名以契约为准。`api` 指 SDK 的类型化 HTTP 客户端，`project` 指 `client.project(id)`。最后一列给出实际验收用例和开发文档。真实数据库、浏览器、模型和可选工具的验证条件不同，请按[贡献指南](../CONTRIBUTING.md)选择相应套件。被跳过的场景不计为通过。

### 身份、资料、阅读和证据

| 能力及合入结果 | 来源 | 实现 | 代表入口 | 访问条件 | SDK | 通过的用例与指南 |
| --- | --- | --- | --- | --- | --- | --- |
| Passkey 引导注册、邀请、恢复与账户状态 | M S | [`auth`](../server/auth.ts) | `/auth/register/options` | 一次性引导或邀请，验证绑定具体来源 | `auth` | [浏览器](../scripts/test-browser-examples.mjs) · [指南](frontend/authentication.md) |
| 工作区成员停用与管理边界 | M | [`access`](../server/access.ts) | `/members/{id}` | 工作区管理，不能因此读取私人资料 | `api` | [core](../tests/v2/core.test.ts) · [指南](frontend/permissions.md) |
| 退出、设备与会话失效 | M S | [`auth`](../server/auth.ts) | `/auth/sessions` | 已登录本人，写入需 CSRF | `auth / api` | [client-origins](../tests/v2/client-origins.test.ts) · [指南](frontend/authentication.md) |
| 发现服务、可选模块与项目权限，按调用者裁剪 | M B C S | [`capabilities`](../server/capabilities.ts) | `/system/capabilities` | 公开基础能力，项目视图另核读权 | `capabilities` | [service-discovery](../tests/v2/service-discovery.test.mjs) · [指南](frontend/concepts.md) |
| 项目树、共享与成员管理 | M B | [`routes/library`](../server/routes/library.ts) | `/projects/{id}/members` | 读项目，变更需管理权 | `api` | [core](../tests/v2/core.test.ts) · [指南](frontend/projects.md) |
| 删除项目，预约、租约和子运行互斥 | M A B C | [`routes/library`](../server/routes/library.ts) | `/projects/{id}` | 管理项目且无活动作业和子项目 | `api` | [project-job-lifecycle](../tests/v2/project-job-lifecycle.test.mjs) · [指南](frontend/projects.md) |
| 资料入库、挂接项目与隔离 | M S | [`routes/library`](../server/routes/library.ts) | `/documents` | 上传权限和目标项目写权 | `upload / api` | [core](../tests/v2/core.test.ts) · [指南](frontend/uploads.md) |
| 修订追加，保留旧稿及并发基线 | M W | [`uploads/revision-transaction`](../server/uploads/revision-transaction.ts) | `D/revisions` | 文档写权，校验基准修订 | `upload` | [uploads](../tests/v2/uploads.test.ts) · [指南](frontend/uploads.md) |
| 取文件、区间与缓存验证 | M P | [`routes/library`](../server/routes/library.ts) | `D/file` | 读指定文档和修订 | `request` | [http-cache](../tests/v2/http-cache.test.ts) · [指南](frontend/reading.md) |
| 断点、校验、取消及幂等合并 | M W P | [`uploads/store`](../server/uploads/store.ts) | `/uploads/{id}/complete` | 本人上传会话，完成前复查写权 | `uploads` | [uploads](../tests/v2/uploads.test.ts) · [指南](frontend/uploads.md) |
| 多文件批次、逐项进度与恢复 | M P | [`imports/store`](../server/imports/store.ts) | `/import-batches` | 本人批次及目标写权 | `imports` | [import-batches](../tests/v2/import-batches.test.ts) · [指南](frontend/uploads.md) |
| PDF 分页、文本、图像与本地坐标 | M W | [`pdf/routes`](../server/pdf/routes.ts) | `D/pdf/pages/{page}/text` | 读指定修订 | `api / request` | [pdf-geometry](../tests/v2/pdf-geometry.test.ts) · [指南](frontend/reading.md) |
| EPUB 章节、片段、正文定位 | M | [`research/epub-parser`](../server/research/epub-parser.ts) | `D/blocks` | 原件和修订可见 | `api` | [research-parsers](../tests/v2/research-parsers.test.ts) · [指南](frontend/reading.md) |
| Markdown、正文及标题解析 | M | [`research/parsers`](../server/research/parsers.ts) | `D/blocks` | 原件和修订可见 | `api` | [research-parsers](../tests/v2/research-parsers.test.ts) · [指南](frontend/reading.md) |
| Office 原件与独立 PDF 派生版本 | M | [`tools/documents`](../server/tools/documents.ts) | `D/derived` | 读资料，处理需工具和沙箱 | `api` | [native-document-tools](../tests/v2/native-document-tools.test.ts) · [指南](document-tools.md) |
| 扫描件 OCR 与词框回查 | M | [`tools/documents`](../server/tools/documents.ts) | `/jobs` | 对可处理修订提交解析，需语言包 | `api` | [native-document-tools](../tests/v2/native-document-tools.test.ts) · [指南](document-tools.md) |
| 文档转换能力与工具状态 | M | [`tools/routes`](../server/tools/routes.ts) | `/document-tools` | 登录查询，管理者安装 | `api` | [document-tools-api](../tests/v2/document-tools-api.test.ts) · [指南](document-tools.md) |
| 文档解析、暂存、按指纹发布 | M W P | [`research/indexer`](../server/research/indexer.ts) | `D/blocks` | 索引作业及来源须仍有效 | `api` | [index-publication](../tests/v2/index-publication.test.ts) · [指南](index-enrichment.md) |
| 结构树和提问检索，保留原块 | M W | [`research/structure`](../server/research/structure.ts) | `D/structure` | 查看固定修订，核对来源指纹 | `api` | [paragraph-structure](../tests/v2/paragraph-structure.test.ts) · [指南](index-enrichment.md) |
| SourceBlock 标识、原文与 Locator | M W | [`research/source-page`](../server/research/source-page.ts) | `D/blocks` | 可读资料，禁止跨修订拼接 | `api` | [source-publication](../tests/v2/source-publication.test.mjs) · [指南](frontend/research.md) |
| 全文与私有笔记检索 | M B | [`research/search`](../server/research/search.ts) | `/search` | 逐项可见性过滤 | `api` | [reader-search](../tests/v2/reader-search.test.ts) · [指南](frontend/search.md) |
| 语义召回与模型版本 | M B | [`research/search`](../server/research/search.ts) | `/search` | 可见证据和可用嵌入配置 | `api` | [research](../tests/v2/research.test.ts) · [指南](frontend/search.md) |
| 当前位置、乐观版本及回退阅读 | M S | [`reading/routes`](../server/reading/routes.ts) | `D/position` | 本人及可读修订 | `api / protocol` | [reader-position](../tests/v2/reader-position.test.ts) · [指南](frontend/reading.md) |
| 活动时长与最近阅读列表 | M | [`reading/routes`](../server/reading/routes.ts) | `/reading/recent` | 本人可见资料 | `api` | [recent-reading](../tests/v2/recent-reading.test.ts) · [指南](frontend/reading.md) |
| 标注、个人笔记、冲突和删除标记 | M S | [`routes/library`](../server/routes/library.ts) | `D/annotations` | 可读资料，个人记录按所有者写入 | `api / protocol` | [reader-annotations](../tests/v2/reader-annotations.test.ts) · [指南](frontend/reading.md) |
| 协作笔记、版本与可见范围 | M B | [`routes/library`](../server/routes/library.ts) | `/projects/{id}/notes` | 项目读写分别校验 | `api` | [core](../tests/v2/core.test.ts) · [指南](frontend/projects.md) |
| 选区与引用回到原文 | M B | [`research/selection`](../server/research/selection.ts) | `D/selections/resolve` | 读实际检索块和修订 | `api` | [citation-location](../tests/v2/citation-location.test.ts) · [指南](frontend/research.md) |
| 图谱和阅读路径 | M | [`research/graphs`](../server/research/graphs.ts) | `/graph` | 按来源读权过滤，路径归本人 | `api` | [research](../tests/v2/research.test.ts) · [指南](frontend/research.md) |

### 模型、知识、Agent 和工作流

| 能力及合入结果 | 来源 | 实现 | 代表入口 | 访问条件 | SDK | 通过的用例与指南 |
| --- | --- | --- | --- | --- | --- | --- |
| 保险箱、PRF 解锁与工作区密钥信封 | M S | [`credentials/routes`](../server/credentials/routes.ts) | `/vaults/{id}/envelopes` | 按保险箱成员和钥匙授权，登录不解密 | `credentials` | [credential-sharing](../sdk/client/tests/credential-sharing.test.ts) · [指南](frontend/vault-and-credentials.md) |
| 提供商版本、探测与默认值 | M B C | [`credentials/store`](../server/credentials/store.ts) | `/providers` | 个人或工作区；项目默认值复查访问 | `credentials / api` | [credentials-api](../tests/v2/credentials-api.test.ts) · [指南](frontend/vault-and-credentials.md) |
| Strict、Temporary、Full，分页发现与撤销 | M B C | [`credentials/store`](../server/credentials/store.ts) | `/grants` | 本人或共享配置可见，撤销按金库权限 | `credentials.grants` | [credentials-api](../tests/v2/credentials-api.test.ts) · [指南](frontend/vault-and-credentials.md) |
| 长调用撤权、停止发送和结果保护 | M B C | [`research/model-grant`](../server/research/model-grant.ts) | `/jobs/{id}/cancel` | 任务所有者，运行和发布复查精确授权 | `api` | [research-task](../tests/v2/research-task.test.ts) · [指南](architecture/local-models.md) |
| 证据问答与流式进度，失败保留真实原因 | M B S | [`research/conversations`](../server/research/conversations.ts) | `/conversations/stream` | 本人上下文和来源可见，需可用授权 | `conversation` | [research](../tests/v2/research.test.ts) · [指南](frontend/conversations.md) |
| 线程草稿、连续消息、压缩与交接 | B C S | [`research/threads`](../server/research/threads.ts) | `/threads/{id}/messages` | 线程归属与当前项目、输入读权 | `project.sendMessage` | [threads](../tests/v2/threads.test.ts) · [指南](frontend/conversations.md) |
| 文档分析缓存与封存 | M C | [`research/analysis`](../server/research/analysis.ts) | `D/analyze` | 作者、修订、来源及精确授权 | `api` | [analysis-publication](../tests/v2/analysis-publication.test.ts) · [指南](frontend/research.md) |
| 页面视觉读取与证据范围 | M | [`tools/vision`](../server/tools/vision.ts) | `D/visual-readings` | 读修订，需已确认视觉能力和授权 | `api` | [document-tools-api](../tests/v2/document-tools-api.test.ts) · [指南](document-tools.md) |
| 科研问题、来源核验、报告与导出 | A B | [`research/science/report`](../server/research/science/report.ts) | `P/science/{id}/export` | 项目及引用输入可见 | `api` | [science-report](../tests/v2/science-report.test.ts) · [指南](science.md) |
| 知识条目、审查、历史与向量检索 | B | [`knowledge/service`](../server/knowledge/service.ts) | `P/knowledge/search` | 项目读写、审查、引用逐层检查 | `project.knowledge` | [knowledge](../tests/v2/knowledge.test.mjs) · [指南](agent-capabilities-v2.md) |
| Agent Framework 独立空间、任务、审查与续跑 | F H A | [`workbench/engine`](../server/workbench/engine.ts) | `Workbench /workspaces/{space}/tasks` | 独立账户令牌与空间权限 | `workbench/api.d.ts` | [workbench](../tests/domain/workbench.test.ts) · [指南](agent-workbench.md) |
| 主服务研究任务、工具预算与证据账本 | F A B | [`research/task`](../server/research/task.ts) | `/jobs/{id}/steps` | 任务所有者，工具独立许可 | `project.research` | [research-task](../tests/v2/research-task.test.ts) · [指南](frontend/research.md) |
| 领域能力、目录、会话和交接 | D A B | [`handoff/routes`](../server/handoff/routes.ts) | `P/handoff` | 本人项目交接，逐项核对来源 | `project.handoff` | [handoff](../tests/domain/handoff.test.ts) · [指南](domain-sdk.md) |
| Agent Platform 私有组与动作 | C | [`platform/reading`](../server/platform/reading.ts) | `P/agent-groups` | 组归属、项目权限及动作许可 | `project.agents` | [platform-acceptance](../tests/v2/platform-acceptance.test.ts) · [指南](frontend/agents.md) |
| 多 Agent 图调度、依赖与预算 | C | [`platform/orchestration/scheduler`](../server/platform/orchestration/scheduler.ts) | `/agent-groups/{id}/actions` | 专用领取，审核限定图和版本 | `project.agents` | [platform-orchestration-db](../tests/v2/platform-orchestration-db.test.ts) · [指南](multi-agent-orchestration.md) |
| 消息、子运行回执与中断恢复 | C | [`platform/orchestration/reconciliation`](../server/platform/orchestration/reconciliation.ts) | `/agent-groups/{id}/history` | 本人，链接按当前权限返回 | `project.agents` | [platform-orchestration-receipts](../tests/v2/platform-orchestration-receipts.test.ts) · [指南](frontend/agents.md) |
| 任务图审核与操作批准分别验证 | B C | [`platform/orchestration/policy`](../server/platform/orchestration/policy.ts) | `/agent-groups/{id}/actions` | 审核主体和操作授权分别检查 | `project.agents` | [platform-orchestration-review](../tests/v2/platform-orchestration-review.test.ts) · [指南](frontend/agents.md) |
| 运行审批、批量与撤销 | B C | [`constraints/approvals`](../server/constraints/approvals.ts) | `P/run-approvals` | 按审批类型、对象和版本匹配 | `project.approvals` | [approval-revocation](../tests/v2/approval-revocation.test.mjs) · [指南](frontend/workflows.md) |
| 约束版本、执行前阻止过期操作 | B C | [`constraints/enforce`](../server/constraints/enforce.ts) | `P/constraints` | 项目写及规则审查权 | `project.constraints` | [constraint-project](../tests/v2/constraint-project.test.mjs) · [指南](frontend/workflows.md) |
| 工作流模板版本、预览和复制 | T H A B | [`research/workflows/store`](../server/research/workflows/store.ts) | `P/workflows/templates` | 项目可见，复制和修改需写权 | `project.workflows` | [workflow-catalog](../tests/domain/workflow-catalog.test.ts) · [指南](workflow-templates.md) |
| 工作流执行、局部重试与封存 | T A B C | [`research/workflows/execute`](../server/research/workflows/execute.ts) | `P/workflows/runs` | 校验输入、所有者、审批和租约 | `project.workflows` | [workflows](../tests/v2/workflows.test.ts) · [指南](frontend/workflows.md) |
| 可视图定义、审核、运行与控制 | B C | [`research/workflows/visual/engine`](../server/research/workflows/visual/engine.ts) | `P/visual-workflows/runs` | 运行图审核、每步权限及副作用审批 | `project.workflows` | [visual-workflow-review](../tests/v2/visual-workflow-review.test.mjs) · [指南](visual-workflows.md) |
| 工作流经验、版本和模板提取 | B C | [`research/workflows/visual/store`](../server/research/workflows/visual/store.ts) | `P/workflow-memory` | 按项目与条目范围校验 | `project.memory` | [visual-workflow](../tests/v2/visual-workflow.test.mjs) · [指南](frontend/workflows.md) |

### 扩展、执行、编辑和产物

| 能力及合入结果 | 来源 | 实现 | 代表入口 | 访问条件 | SDK | 通过的用例与指南 |
| --- | --- | --- | --- | --- | --- | --- |
| 领域 SDK 清单、能力与安装 | D H A | [`domain-sdk`](../domain-sdk) | `/plugin-packages` | 包管理需管理者，工具另行授权 | `@ferae/client/reading` | [domain-sdk](../tests/v2/domain-sdk.test.ts) · [指南](domain-sdk.md) |
| 插件目录、检查、签名摘要与兼容报告 | D B C | [`plugins/catalog`](../server/plugins/catalog.ts) | `/plugin-catalog` | 工作区开关、安装策略与管理权 | `pluginAdmin` | [platform-marketplace-db](../tests/v2/platform-marketplace-db.test.ts) · [指南](frontend/extensions.md) |
| 插件准备与停用，撤销已绑定能力 | B C | [`plugins/store`](../server/plugins/store.ts) | `/plugins/{id}/disable` | 管理者，运行中持续核对授权修订 | `pluginAdmin` | [platform-marketplace-bindings](../tests/v2/platform-marketplace-bindings.test.ts) · [指南](plugins/README.md) |
| MCP 工具、按来源授权的密钥与输出上限 | B C | [`plugins/mcp`](../server/plugins/mcp.ts) | `/plugins/{id}/tools` | 工具和密钥授权分别检查 | `pluginAdmin` | [platform-mcp-output](../tests/v2/platform-mcp-output.test.ts) · [指南](plugin-mcp-output.md) |
| 扩展视图、隔离宿主与动作校验 | C S | [`platform/frontend`](../server/platform/frontend.ts) | `P/plugins/{id}/frontend/invoke` | 调用者和项目、包版本及操作授权 | `@ferae/extension-host` | [platform-frontend](../tests/v2/platform-frontend.test.ts) · [指南](frontend/extension-host.md) |
| 程序执行审核、输入版本与回执 | C | [`platform/programs`](../server/platform/programs.ts) | `/agent-runs/{id}/execution` | 私有运行和具体执行审批 | `project.agents / api` | [platform-program-review](../tests/v2/platform-program-review.test.ts) · [指南](plugin-frontend-program.md) |
| 外部 Agent、HTTP 和 MCP 接入 | B C | [`external/clients`](../server/external/clients.ts) | `/external/call` | 项目绑定、外部客户端令牌和能力范围 | `HTTP / MCP` | [external-agents](../tests/v2/external-agents.test.mjs) · [指南](external-agents.md) |
| 外部运行委托、过期与恢复保护 | B | [`external/delegate`](../server/external/delegate.ts) | `/external/call` | 委托、操作者、目标工具和授权期限 | `HTTP / MCP` | [external-commit-expiry](../tests/v2/external-commit-expiry.test.mjs) · [指南](frontend/extensions.md) |
| 外部工作流授权与非幂等调用保护 | B C | [`external/workflow-policy`](../server/external/workflow-policy.ts) | `/external/call` | 核对允许范围、审查与执行者 | `HTTP / MCP` | [delegated-workflows](../tests/v2/delegated-workflows.test.mjs) · [指南](frontend/workflows.md) |
| Linux 目录、环境和私有任务 | L H A B C | [`execution/routes`](../server/execution/routes.ts) | `/projects/{project}/execution` | 项目授权及环境所有权，发布另验 | `api` | [execution](../tests/v2/execution.test.ts) · [指南](agent-linux.md) |
| Linux 已执行任务对账与停止确认 | L B C | [`execution/client`](../server/execution/client.ts) | `/projects/{project}/execution/environments/{id}/tasks/{task}/cancel` | 执行身份、环境绑定及回执一致 | `api` | [linux-agent](../tests/v2/linux-agent.test.mjs) · [指南](agent-linux.md) |
| 研究工具、固定版本与执行环境 | D L B C | [`runs/bindings`](../server/runs/bindings.ts) | `/run-tools` | 项目、工具版本、授权及环境均匹配 | `project.catalog` | [executor-bindings](../tests/v2/executor-bindings.test.mjs) · [指南](frontend/extensions.md) |
| 科研计算、梁模型与求解结果 | D B | [`engineering/beam`](../server/engineering/beam.ts) | `/runs` | 项目写权、求解器绑定、输入及审批 | `@ferae/client/engineering` | [engineering](../tests/domain/engineering.test.ts) · [指南](engineering.md) |
| 编辑边界、提议与明确接受 | E H A C | [`edits/service`](../server/edits/service.ts) | `D/edit-proposals/{proposalId}/accept` | 目标写权、内容锚点、版本与约束 | `api` | [agent-edits](../tests/v2/agent-edits.test.ts) · [指南](agent-edit-boundaries.md) |
| 产物、源文件与外部修改审查 | E B C | [`external/edits`](../server/external/edits.ts) | `P/external-edits/{id}/review` | 按主体、输入、基线与审批意图校验 | `project.edits` | [external-edits](../tests/v2/external-edits.test.mjs) · [指南](agent-edit-boundaries.md) |
| 原生编辑器取数、保存和归还 | N H A | [`native-editor/store`](../server/native-editor/store.ts) | `/native-sources/{id}/handoffs/{session}/save` | 本人会话、依赖版本、基线和幂等键 | `api / CLI` | [native-roundtrip](../tests/v2/native-roundtrip.test.ts) · [指南](sdk/native-cli.md) |
| 产物分片及不可变版本下载 | P N B C | [`runs/versions`](../server/runs/versions.ts) | `/artifact-versions/{id}/content` | 项目可见，具体版本和来源再校验 | `project.version / request` | [work-runs](../tests/v2/work-runs.test.mjs) · [指南](native-editor.md) |
| 来源链、项目发布与私人标识过滤 | B C | [`provenance/service`](../server/provenance/service.ts) | `P/provenance/{id}` | 各上游对象仍可见 | `project.provenance` | [provenance-platform](../tests/v2/provenance-platform.test.mjs) · [指南](frontend/workflows.md) |

### 任务、性能和独立交付

| 能力及合入结果 | 来源 | 实现 | 代表入口 | 访问条件 | SDK | 通过的用例与指南 |
| --- | --- | --- | --- | --- | --- | --- |
| 普通队列、Agent 专用队列与空闲调度 | M P A C | [`research/worker`](../server/research/worker.ts) | `/jobs` | 发布和领取检查归属、租约及队列 | `api` | [idle-workers](../tests/v2/idle-workers.test.mjs) · [指南](architecture/idle-workers.md) |
| 任务租约、取消屏障与失败重试 | M P B C | [`research/jobs`](../server/research/jobs.ts) | `/jobs/{id}/retry` | 本人，原输入和授权仍有效 | `cancelJob / api` | [job-lease](../tests/v2/job-lease.test.ts) · [指南](frontend/events-and-streaming.md) |
| 外部运行调度、槽位及停止回执 | P L B C | [`scheduling/budget`](../server/scheduling/budget.ts) | `/runs/{id}` | 项目和运行仍可读，执行权限另验 | `project.task` | [queue-budget-peers](../tests/v2/queue-budget-peers.test.mjs) · [指南](architecture/performance.md) |
| 作业与运行 SSE、断线和会话失效 | P B C S | [`research/events`](../server/research/events.ts) | `/jobs/{id}/events` | 逐订阅核验，失权关闭 | `jobEvents / runEvents` | [verify-backend-events](../scripts/verify-backend-events.mjs) · [指南](frontend/events-and-streaming.md) |
| 插件工具恢复与过期任务 | D A B C | [`runs/executor`](../server/runs/executor.ts) | `/runs` | 仍具备固定绑定和发布权限 | `project.run` | [bound-tool-recovery](../tests/v2/bound-tool-recovery.test.mjs) · [指南](frontend/extensions.md) |
| TS/Rust 计划与旧任务保真 | W M P | [`crates`](../crates) | `/jobs/{id}` | 本人可见，选择仅影响新任务 | `api` | [processing-upgrade](../tests/v2/processing-upgrade.test.ts) · [指南](architecture/performance.md) |
| 2 GiB 上传、单槽解析、暂存与续建 | M W P | [`pdf/staging`](../server/pdf/staging.ts) | `D/pdf` | 可见修订，私网解析器另需服务令牌 | `uploads / api` | [test-large-upload](../scripts/test-large-upload.mjs) · [指南](architecture/large-files.md) |
| 离线 TeX 编译和 SyncTeX | M | [`research/latex`](../server/research/latex.ts) | `D/compile` | 可访问源稿，隔离编译后复查 | `api` | [test-compiler](../scripts/test-compiler.mjs) · [指南](deployment.md) |
| 数据库升级、双线旧库及授权兼容 | M H A B C S | [`db`](../server/db.ts) | `migrate()` | 维护者操作，备份后升级 | `运维命令` | [ferae-upgrade](../tests/v2/ferae-upgrade.test.mjs) · [指南](migration/database.md) |
| 部署、独立 Worker、备份及回读 | M S | [`deploy`](../deploy) | `docker compose` | 服务操作员，私有凭据文件 | `运维命令` | [test-backup-restore](../scripts/test-backup-restore.mjs) · [指南](migration/backup.md) |
| API 模式、独立 SDK 与历史契约 | A B C S | [`openapi`](../server/openapi.ts) | `/openapi.json` | 静态规范随包提供，线上需登录 | `api / request` | [api-compatibility](../tests/v2/api-compatibility.test.mjs) · [指南](api/README.md) |
| 跨源 CORS、SSE 与同源代理 | M S | [`client-origins`](../server/client-origins.ts) | `/auth/me` | 明确允许的同站来源，写入仍验 CSRF | `auth / events` | [test-client-proxy](../scripts/test-client-proxy.mjs) · [指南](frontend/architecture.md) |
| 独立客户端、真实 Passkey 和端到端交接 | S | [`examples/acceptance`](../examples/acceptance) | `npm run test:consumer` | 隔离沙箱，测试提供商和临时授权 | `@ferae/client` | [test-consumer](../scripts/test-consumer.mjs) · [指南](frontend/testing.md) |

## 共享逻辑的合并决定

### 工作和执行

- [主服务装配](../server/app.ts)、[启动](../server/index.ts)和[配置](../server/config.ts)只要求已启用组件的前提。主服务与独立 Workbench 的 OpenAPI、账户、授权和事件分别校验。`RUN_WORKER=false` 停止本进程的普通任务消费，运行已绑定的外部环境还需满足其专用配置。分进程示例见[部署](deployment.md)。
- 一般任务读取、事件、取消和重试都只处理 `interactive`、`batch`、`external`，校验请求者和原输入。私有 Agent 的组、角色与依赖由[专用调度器](../server/platform/orchestration/scheduler.ts)推进。组历史不能从普通作业列表绕路获取。项目公开产物保留可验证的版本链，隐藏私人运行标识和对话。
- [项目删除事务](../server/routes/library.ts)与新建、重试争用同一项目锁。仍有运行、租约、待停子任务或可继续执行的等待项时拒绝删除。对已失权、无租约且不再有活动子项的静止等待，只有管理者执行删除时才可在事务内收尾。锁冲突不跳过活动检查。见修正 `e7d0b79` 和[项目生命周期用例](../tests/v2/platform-project-lifecycle.test.ts)。
- 任务图审核、外部客户端能力范围、工具许可、环境约束和实际操作审批有独立对象和版本。每一层在分发前检查。程序、输入或工具变更后重新判断。外部副作用按幂等性和已持久化的回执恢复。无法确定非幂等程序是否已经执行时，等候对账或明确处理，不自动重发。
- `da79748` 将取消与撤销未封存产物放进同一事务。`d57385bc` 保留待停止的外部运行占用，直至收到停止确认。`abd8832d` 区分已中止的模型 HTTP 请求与 Linux 停止回执，使模型取消可以终结，同时防止仍在运行的 Linux 子项过早释放。恢复后要核对当前租约、执行环境和产物来源，过期工作进程不得再次提交。
- 处理程序、任务输入和提供商版本都在入队时固定。[按模块选型](architecture/performance.md#相同输入下的处理器选择)保留 `text`、`structure`、`epub`、`pdf_text`、`file` 的 `legacy` 默认。`FERAE_PROCESSING_POLICY=auto` 按大小和既定文件处理器选择组装策略。现有任务保留其方案。Rust 可按模块开启。运行独立 PDF 服务的镜像选择与此分开。

### 私人信息、版本和证据

- 用户权限由[账户](../server/auth.ts)、[资源范围](../server/access.ts)和业务模块联合判断。服务端不信任客户端的按钮状态。管理员只能管理其权限覆盖的资源。本人最近位置可以后退，记录与标注都基于具体修订，冲突后由调用者读回并决定如何处理。历史删除标记仍参与版本判断。
- 登录断言只能建立会话。PRF 和保险箱解密留在客户端，恢复身份不会解密旧保险箱。Strict 仅在客户端使用，Temporary 由持有该授权的进程保存在内存中，Full 在明确授权后保留可用的加密副本直至撤销。多进程部署中，Temporary 不能跨进程传递，需将任务交给持有授权的进程或使用明确授权的 Full。服务不为 Full 附加统一到期日或配额。
- `2f6685e` 与 `9e4b8bd` 串行化密钥轮换、共享信封、降权和撤销。`c6384e5` 使用带微秒精度的时间及 ID 游标找回第 500 条以前的授权。返回可撤销状态，其他用户的私有作业 ID 不随共享配置公开。`ad0b027` 在[研究执行](../server/research/model-grant.ts)中监控正在使用的授权，撤销后终止请求并阻止未验收的片段成为新结果。
- 文档原件和派生修订共存。结构与问题索引只针对固定来源指纹发布。旧任务不能覆盖新索引。搜索和问答逐项核对证据访问权，回答引用必须来自该次实际召回的块。缺失、越界、错误 JSON 和不可验证的模型引用都保留为失败。模型推理与协议夹具的结果分列在[真实模型记录](architecture/local-models.md)。
- 合并 [Workbench](../server/workbench/)、[领域工具](../domain-sdk/)、[编辑](../server/edits/)、[运行](../server/runs/)和[平台](../server/platform/)时，保留项目约束、源文本锚点和版本 CAS。即使工具执行成功，失效的基线、撤回的审批、停用的插件或已丢失的租约都不能直接封存结果。

### 验收边界

- 首次公开前已在原始工程中检查 [21 份历史契约](api/baselines.json)、[旧库升级](migration/database.md)、旧版处理器和实际消费者。协议检查不能证明权限逻辑，因此另有私有会话、多人分享、撤权中断、过期重试和输出发布竞争用例。
- [独立接入](frontend/testing.md)覆盖完整浏览器、独立依赖安装和真实会话。虚拟 WebAuthn 认证器、中断夹具和本地推理的适用范围各自列明。[旧客户端功能来源](architecture/client-handoff.md)、[平台验证](architecture/platform-validation.md)、[运维恢复](migration/backup.md)、[大文件](architecture/large-files.md)、[持续运行](architecture/soak.md)和[性能记录](architecture/performance.md)保留具体复验命令及边界。
- 新增入口或调整访问范围时，同时更新本表、[公开契约](api/README.md)、相应 SDK、指南和用例。公开 CI 对照首次公开版本与本次变更的基线。常规启动、构建、升级和部署均不依赖原分支名。
