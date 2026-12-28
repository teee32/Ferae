# 功能、实现和测试

在[主服务](../server/app.ts)查找功能时，从路由进入业务模块，再沿表中测试找到一组真实输入和访问条件。客户端调用签名见[操作目录](api/operations.md)。表中 HTTP 路径相对于 `/api/v1`，`api` 表示类型化 HTTP 客户端，`project` 表示 `client.project(id)`。标注 Workbench 的入口运行在[独立宿主](../server/workbench/)，需要它自己的身份和空间。

主服务负责鉴权、不可变修订、证据检查和任务发布。独立应用负责交互、渲染、本地文件选择和敏感凭据解密。实现新客户端请参照[接入边界](architecture/client-handoff.md)。验证每项变更前按[贡献指南](../CONTRIBUTING.md)确定所需的数据库、浏览器和外部工具。

### 身份、资料、阅读和证据

| 能力 | 实现 | 代表入口 | 访问条件 | SDK | 测试与指南 |
| --- | --- | --- | --- | --- | --- |
| Passkey 引导注册、邀请、恢复与账户状态 | [`auth`](../server/auth.ts) | `/auth/register/options` | 一次性引导或邀请，验证绑定具体来源 | `auth` | [浏览器](../scripts/test-browser-examples.mjs) · [指南](frontend/authentication.md) |
| 工作区成员停用与管理边界 | [`access`](../server/access.ts) | `/members/{id}` | 工作区管理，不能因此读取私人资料 | `api` | [core](../tests/server/core.test.ts) · [指南](frontend/permissions.md) |
| 退出、设备与会话失效 | [`auth`](../server/auth.ts) | `/auth/sessions` | 已登录本人，写入需 CSRF | `auth / api` | [client-origins](../tests/authentication/client-origins.test.ts) · [指南](frontend/authentication.md) |
| 发现服务、可选模块与项目权限，按调用者裁剪 | [`capabilities`](../server/capabilities.ts) | `/system/capabilities` | 公开基础能力，项目视图另核读权 | `capabilities` | [service-discovery](../tests/contracts/service-discovery.test.mjs) · [指南](frontend/concepts.md) |
| 项目树、共享与成员管理 | [`routes/library`](../server/routes/library.ts) | `/projects/{id}/members` | 读项目，变更需管理权 | `api` | [core](../tests/server/core.test.ts) · [指南](frontend/projects.md) |
| 删除项目，预约、租约和子运行互斥 | [`routes/library`](../server/routes/library.ts) | `/projects/{id}` | 管理项目且无活动作业和子项目 | `api` | [project-job-lifecycle](../tests/jobs/project-job-lifecycle.test.mjs) · [指南](frontend/projects.md) |
| 资料入库、挂接项目与隔离 | [`routes/library`](../server/routes/library.ts) | `/documents` | 上传权限和目标项目写权 | `upload / api` | [core](../tests/server/core.test.ts) · [指南](frontend/uploads.md) |
| 修订追加，保留旧稿及并发基线 | [`uploads/revision-transaction`](../server/uploads/revision-transaction.ts) | `/documents/{id}/revisions` | 文档写权，校验基准修订 | `upload` | [uploads](../tests/uploads/uploads.test.ts) · [指南](frontend/uploads.md) |
| 取文件、区间与缓存验证 | [`routes/library`](../server/routes/library.ts) | `/documents/{id}/file` | 读指定文档和修订 | `request` | [http-cache](../tests/contracts/http-cache.test.ts) · [指南](frontend/reading.md) |
| 断点、校验、取消及幂等合并 | [`uploads/store`](../server/uploads/store.ts) | `/uploads/{id}/complete` | 本人上传会话，完成前复查写权 | `uploads` | [uploads](../tests/uploads/uploads.test.ts) · [指南](frontend/uploads.md) |
| 多文件批次、逐项进度与恢复 | [`imports/store`](../server/imports/store.ts) | `/import-batches` | 本人批次及目标写权 | `imports` | [import-batches](../tests/processing/import-batches.test.ts) · [指南](frontend/uploads.md) |
| PDF 分页、文本、图像与本地坐标 | [`pdf/routes`](../server/pdf/routes.ts) | `/documents/{id}/pdf/pages/{page}/text` | 读指定修订 | `api / request` | [pdf-geometry](../tests/processing/pdf-geometry.test.ts) · [指南](frontend/reading.md) |
| EPUB 章节、片段、正文定位 | [`research/epub-parser`](../server/research/epub-parser.ts) | `/documents/{id}/blocks` | 原件和修订可见 | `api` | [research-parsers](../tests/research/research-parsers.test.ts) · [指南](frontend/reading.md) |
| Markdown、正文及标题解析 | [`research/parsers`](../server/research/parsers.ts) | `/documents/{id}/blocks` | 原件和修订可见 | `api` | [research-parsers](../tests/research/research-parsers.test.ts) · [指南](frontend/reading.md) |
| Office 原件与独立 PDF 派生版本 | [`tools/documents`](../server/tools/documents.ts) | `/documents/{id}/derived` | 读资料，处理需工具和沙箱 | `api` | [native-document-tools](../tests/reading/native-document-tools.test.ts) · [指南](document-tools.md) |
| 扫描件 OCR 与词框回查 | [`tools/documents`](../server/tools/documents.ts) | `/jobs` | 对可处理修订提交解析，需语言包 | `api` | [native-document-tools](../tests/reading/native-document-tools.test.ts) · [指南](document-tools.md) |
| 文档转换能力与工具状态 | [`tools/routes`](../server/tools/routes.ts) | `/document-tools` | 登录查询，管理者安装 | `api` | [document-tools-api](../tests/processing/document-tools-api.test.ts) · [指南](document-tools.md) |
| 文档解析、暂存、按指纹发布 | [`research/indexer`](../server/research/indexer.ts) | `/documents/{id}/blocks` | 索引作业及来源须仍有效 | `api` | [index-publication](../tests/processing/index-publication.test.ts) · [指南](index-enrichment.md) |
| 结构树和提问检索，保留原块 | [`research/structure`](../server/research/structure.ts) | `/documents/{id}/structure` | 查看固定修订，核对来源指纹 | `api` | [paragraph-structure](../tests/processing/paragraph-structure.test.ts) · [指南](index-enrichment.md) |
| SourceBlock 标识、原文与 Locator | [`research/source-page`](../server/research/source-page.ts) | `/documents/{id}/blocks` | 可读资料，禁止跨修订拼接 | `api` | [source-publication](../tests/processing/source-publication.test.mjs) · [指南](frontend/research.md) |
| 全文与私有笔记检索 | [`research/search`](../server/research/search.ts) | `/search` | 逐项可见性过滤 | `api` | [reader-search](../tests/reading/reader-search.test.ts) · [指南](frontend/search.md) |
| 语义召回与模型版本 | [`research/search`](../server/research/search.ts) | `/search` | 可见证据和可用嵌入配置 | `api` | [research](../tests/research/research.test.ts) · [指南](frontend/search.md) |
| 当前位置、乐观版本及回退阅读 | [`reading/routes`](../server/reading/routes.ts) | `/documents/{id}/position` | 本人及可读修订 | `api / protocol` | [reader-position](../tests/reading/reader-position.test.ts) · [服务集成](../tests/reading/reading-history.test.ts) · [指南](frontend/reading.md) |
| 活动时长与最近阅读列表 | [`reading/routes`](../server/reading/routes.ts) | `/reading/recent` | 本人可见资料 | `api` | [recent-reading](../tests/reading/recent-reading.test.ts) · [服务集成](../tests/reading/reading-history.test.ts) · [指南](frontend/reading.md) |
| 标注、个人笔记、冲突和删除标记 | [`routes/library`](../server/routes/library.ts) | `/documents/{id}/annotations` | 可读资料，个人记录按所有者写入 | `api / protocol` | [reader-annotations](../tests/reading/reader-annotations.test.ts) · [指南](frontend/reading.md) |
| 协作笔记、版本与可见范围 | [`routes/library`](../server/routes/library.ts) | `/projects/{id}/notes` | 项目读写分别校验 | `api` | [core](../tests/server/core.test.ts) · [指南](frontend/projects.md) |
| 选区与引用回到原文 | [`research/selection`](../server/research/selection.ts) | `/documents/{id}/selections/resolve` | 读实际检索块和修订 | `api` | [citation-location](../tests/reading/citation-location.test.ts) · [指南](frontend/research.md) |
| 图谱和阅读路径 | [`research/graphs`](../server/research/graphs.ts) | `/graph` | 按来源读权过滤，路径归本人 | `api` | [research](../tests/research/research.test.ts) · [指南](frontend/research.md) |

### 模型、知识、Agent 和工作流

| 能力 | 实现 | 代表入口 | 访问条件 | SDK | 测试与指南 |
| --- | --- | --- | --- | --- | --- |
| 保险箱、PRF 解锁与工作区密钥信封 | [`credentials/routes`](../server/credentials/routes.ts) | `/vaults/{id}/envelopes` | 按保险箱成员和钥匙授权，登录不解密 | `credentials` | [credential-sharing](../sdk/client/tests/credential-sharing.test.ts) · [指南](frontend/vault-and-credentials.md) |
| 提供商版本、探测与默认值 | [`credentials/store`](../server/credentials/store.ts) | `/providers` | 个人或工作区；项目默认值复查访问 | `credentials / api` | [credentials-api](../tests/credentials/credentials-api.test.ts) · [指南](frontend/vault-and-credentials.md) |
| Strict、Temporary、Full，分页发现与撤销 | [`credentials/store`](../server/credentials/store.ts) | `/grants` | 本人或共享配置可见，撤销按金库权限 | `credentials.grants` | [credentials-api](../tests/credentials/credentials-api.test.ts) · [指南](frontend/vault-and-credentials.md) |
| 长调用撤权、停止发送和结果保护 | [`research/model-grant`](../server/research/model-grant.ts) | `/jobs/{id}/cancel` | 任务所有者，运行和发布复查精确授权 | `api` | [research-task](../tests/research/research-task.test.ts) · [指南](architecture/local-models.md) |
| 证据问答与流式进度，失败保留真实原因 | [`research/conversations`](../server/research/conversations.ts) | `/conversations/stream` | 本人上下文和来源可见，需可用授权 | `conversation` | [research](../tests/research/research.test.ts) · [指南](frontend/conversations.md) |
| 线程草稿、连续消息、压缩与交接 | [`research/threads`](../server/research/threads.ts) | `/threads/{id}/messages` | 线程归属与当前项目、输入读权 | `project.sendMessage` | [threads](../tests/research/threads.test.ts) · [指南](frontend/conversations.md) |
| 文档分析缓存与封存 | [`research/analysis`](../server/research/analysis.ts) | `/documents/{id}/analyze` | 作者、修订、来源及精确授权 | `api` | [analysis-publication](../tests/research/analysis-publication.test.ts) · [指南](frontend/research.md) |
| 页面视觉读取与证据范围 | [`tools/vision`](../server/tools/vision.ts) | `/documents/{id}/visual-readings` | 读修订，需已确认视觉能力和授权 | `api` | [document-tools-api](../tests/processing/document-tools-api.test.ts) · [指南](document-tools.md) |
| 科研问题、来源核验、报告与导出 | [`research/science/report`](../server/research/science/report.ts) | `/projects/{projectId}/science/{id}/export` | 项目及引用输入可见 | `api` | [science-report](../tests/research/science-report.test.ts) · [指南](science.md) |
| 知识条目、审查、历史与向量检索 | [`knowledge/service`](../server/knowledge/service.ts) | `/projects/{projectId}/knowledge/search` | 项目读写、审查、引用逐层检查 | `project.knowledge` | [knowledge](../tests/research/knowledge.test.mjs) · [指南](agent-capabilities.md) |
| Agent Framework 独立空间、任务、审查与续跑 | [`workbench/engine`](../server/workbench/engine.ts) | `Workbench /workspaces/{space}/tasks` | 独立账户令牌与空间权限 | `workbench/api.d.ts` | [workbench](../tests/domain/workbench.test.ts) · [指南](agent-workbench.md) |
| 主服务研究任务、工具预算与证据账本 | [`research/task`](../server/research/task.ts) | `/jobs/{id}/steps` | 任务所有者，工具独立许可 | `project.research` | [research-task](../tests/research/research-task.test.ts) · [指南](frontend/research.md) |
| 领域能力、目录、会话和交接 | [`handoff/routes`](../server/handoff/routes.ts) | `/projects/{projectId}/handoff` | 本人项目交接，逐项核对来源 | `project.handoff` | [handoff](../tests/domain/handoff.test.ts) · [指南](domain-sdk.md) |
| Agent Platform 私有组与动作 | [`platform/reading`](../server/platform/reading.ts) | `/projects/{projectId}/agent-groups` | 组归属、项目权限及动作许可 | `project.agents` | [platform-acceptance](../tests/agents/platform-acceptance.test.ts) · [指南](frontend/agents.md) |
| 多 Agent 图调度、依赖与预算 | [`platform/orchestration/scheduler`](../server/platform/orchestration/scheduler.ts) | `/agent-groups/{id}/actions` | 专用领取，审核限定图和版本 | `project.agents` | [platform-orchestration-db](../tests/agents/platform-orchestration-db.test.ts) · [指南](multi-agent-orchestration.md) |
| 消息、子运行回执与中断恢复 | [`platform/orchestration/reconciliation`](../server/platform/orchestration/reconciliation.ts) | `/agent-groups/{id}/history` | 本人，链接按当前权限返回 | `project.agents` | [platform-orchestration-receipts](../tests/agents/platform-orchestration-receipts.test.ts) · [指南](frontend/agents.md) |
| 任务图审核与操作批准分别验证 | [`platform/orchestration/policy`](../server/platform/orchestration/policy.ts) | `/agent-groups/{id}/actions` | 审核主体和操作授权分别检查 | `project.agents` | [platform-orchestration-review](../tests/agents/platform-orchestration-review.test.ts) · [指南](frontend/agents.md) |
| 运行审批、批量与撤销 | [`constraints/approvals`](../server/constraints/approvals.ts) | `/projects/{projectId}/run-approvals` | 按审批类型、对象和版本匹配 | `project.approvals` | [approval-revocation](../tests/workflow/approval-revocation.test.mjs) · [指南](frontend/workflows.md) |
| 约束版本、执行前阻止过期操作 | [`constraints/enforce`](../server/constraints/enforce.ts) | `/projects/{projectId}/constraints` | 项目写及规则审查权 | `project.constraints` | [constraint-project](../tests/research/constraint-project.test.mjs) · [指南](frontend/workflows.md) |
| 工作流模板版本、预览和复制 | [`research/workflows/store`](../server/research/workflows/store.ts) | `/projects/{projectId}/workflows/templates` | 项目可见，复制和修改需写权 | `project.workflows` | [workflow-catalog](../tests/domain/workflow-catalog.test.ts) · [指南](workflow-templates.md) |
| 工作流执行、局部重试与封存 | [`research/workflows/execute`](../server/research/workflows/execute.ts) | `/projects/{projectId}/workflows/runs` | 校验输入、所有者、审批和租约 | `project.workflows` | [workflows](../tests/workflow/workflows.test.ts) · [指南](frontend/workflows.md) |
| 可视图定义、审核、运行与控制 | [`research/workflows/visual/engine`](../server/research/workflows/visual/engine.ts) | `/projects/{projectId}/visual-workflows/runs` | 运行图审核、每步权限及副作用审批 | `project.workflows` | [visual-workflow-review](../tests/workflow/visual-workflow-review.test.mjs) · [指南](visual-workflows.md) |
| 工作流经验、版本和模板提取 | [`research/workflows/visual/store`](../server/research/workflows/visual/store.ts) | `/projects/{projectId}/workflow-memory` | 按项目与条目范围校验 | `project.memory` | [visual-workflow](../tests/workflow/visual-workflow.test.mjs) · [指南](frontend/workflows.md) |

### 个人长期记忆

| 能力 | 实现 | 代表入口 | 访问条件 | SDK | 测试与指南 |
| --- | --- | --- | --- | --- | --- |
| 设置、跨项目开关和模型发送范围 | [routes](../server/memory/routes.ts) | `/memory/settings` | 本人明确选择，版本匹配 | `memory.settings / configure` | [授权](../tests/memory/memory-core.test.mjs) · [接入](frontend/memory.md) |
| 个人、项目、Agent 和联合范围 | [access](../server/memory/access.ts) | `/memory/agents` | 当前身份和项目访问权均有效 | `memory.agents` | [节点](../tests/memory/memory-platform.test.ts) · [边界](architecture/memory.md) |
| 来源、冲突确认、版本与遗忘 | [write](../server/memory/write.ts) | `/memory/items/{id}/review` | 按当前条目版本复核，来源仍有效 | `memory.confirm / reject / forget` | [并发](../tests/memory/memory-fences.test.mjs) · [接入](frontend/memory.md) |
| 全文、语义和混合检索 | [query](../server/memory/query.ts) | `/memory/recall` | 仅本人可用条目，向量空间与模型授权单独校验 | `memory.recall` | [召回](../tests/memory/memory-core.test.mjs) · [设置](frontend/memory.md) |
| 项目分享和撤回 | [read](../server/memory/read.ts) | `/memory/items/{id}/share` | 再检查项目权限、来源与分享版本 | `memory.share / withdraw` | [可见性](../tests/memory/memory-core.test.mjs) · [升级](frontend/memory-changes.md) |
| 自动建议、成功或失败经验 | [experience](../server/memory/experience.ts) | `/memory/experience` | 区分个人选择、执行授权和用户确认 | `memory.experience` | [任务](../tests/memory/memory-jobs.test.mjs) · [运行](architecture/memory.md) |
| 后台整理、索引、事件和取消 | [worker](../server/memory/worker.ts) | `/memory/jobs/{id}/events` | 私人任务，租约和授权在提交时仍有效 | `memory.organize / jobEvents` | [撤权](../tests/memory/memory-dispatch.test.mjs) · [事件](frontend/memory.md) |
| 使用记录与研究证据分离 | [bridge](../server/memory/bridge.ts) | `/memory/uses/{kind}/{targetId}` | 需要目标与来源权限 | `memory.uses` | [引用](../tests/memory/memory-evidence.test.ts) · [透明度](frontend/memory.md) |
| 个人导入导出与工具确认 | [portable](../server/memory/portable.ts) | `/memory/export` | 本人操作，重新校验作用域 | `memory.export / import` | [交换](../tests/memory/memory-portable.test.mjs) · [管理](frontend/memory.md) |

### 扩展、执行、编辑和产物

| 能力 | 实现 | 代表入口 | 访问条件 | SDK | 测试与指南 |
| --- | --- | --- | --- | --- | --- |
| 领域 SDK 清单、能力与安装 | [`domain-sdk`](../domain-sdk) | `/plugin-packages` | 包管理需管理者，工具另行授权 | `@ferae/client/reading` | [domain-sdk](../tests/plugins/domain-sdk.test.ts) · [指南](domain-sdk.md) |
| 插件目录、检查、签名摘要与兼容报告 | [`plugins/catalog`](../server/plugins/catalog.ts) | `/plugin-catalog` | 工作区开关、安装策略与管理权 | `pluginAdmin` | [platform-marketplace-db](../tests/plugins/platform-marketplace-db.test.ts) · [指南](frontend/extensions.md) |
| 插件准备与停用，撤销已绑定能力 | [`plugins/store`](../server/plugins/store.ts) | `/plugins/{id}/disable` | 管理者，运行中持续核对授权修订 | `pluginAdmin` | [platform-marketplace-bindings](../tests/plugins/platform-marketplace-bindings.test.ts) · [指南](plugins/README.md) |
| MCP 工具、按来源授权的密钥与输出上限 | [`plugins/mcp`](../server/plugins/mcp.ts) | `/plugins/{id}/tools` | 工具和密钥授权分别检查 | `pluginAdmin` | [platform-mcp-output](../tests/plugins/platform-mcp-output.test.ts) · [指南](plugin-mcp-output.md) |
| 扩展视图、隔离宿主与动作校验 | [`platform/frontend`](../server/platform/frontend.ts) | `/projects/{projectId}/plugins/{id}/frontend/invoke` | 调用者和项目、包版本及操作授权 | `@ferae/extension-host` | [platform-frontend](../tests/plugins/platform-frontend.test.ts) · [指南](frontend/extension-host.md) |
| 程序执行审核、输入版本与回执 | [`platform/programs`](../server/platform/programs.ts) | `/agent-runs/{id}/execution` | 私有运行和具体执行审批 | `project.agents / api` | [platform-program-review](../tests/plugins/platform-program-review.test.ts) · [指南](plugin-frontend-program.md) |
| 外部 Agent、HTTP 和 MCP 接入 | [`external/clients`](../server/external/clients.ts) | `/external/call` | 项目绑定、外部客户端令牌和能力范围 | `HTTP / MCP` | [external-agents](../tests/execution/external-agents.test.mjs) · [指南](external-agents.md) |
| 外部运行委托、过期与恢复保护 | [`external/delegate`](../server/external/delegate.ts) | `/external/call` | 委托、操作者、目标工具和授权期限 | `HTTP / MCP` | [external-commit-expiry](../tests/execution/external-commit-expiry.test.mjs) · [指南](frontend/extensions.md) |
| 外部工作流授权与非幂等调用保护 | [`external/workflow-policy`](../server/external/workflow-policy.ts) | `/external/call` | 核对允许范围、审查与执行者 | `HTTP / MCP` | [delegated-workflows](../tests/workflow/delegated-workflows.test.mjs) · [指南](frontend/workflows.md) |
| Linux 目录、环境和私有任务 | [`execution/routes`](../server/execution/routes.ts) | `/projects/{project}/execution` | 项目授权及环境所有权，发布另验 | `api` | [execution](../tests/execution/execution.test.ts) · [指南](agent-linux.md) |
| Linux 已执行任务对账与停止确认 | [`execution/client`](../server/execution/client.ts) | `/projects/{project}/execution/environments/{id}/tasks/{task}/cancel` | 执行身份、环境绑定及回执一致 | `api` | [linux-agent](../tests/execution/linux-agent.test.mjs) · [指南](agent-linux.md) |
| 研究工具、固定版本与执行环境 | [`runs/bindings`](../server/runs/bindings.ts) | `/run-tools` | 项目、工具版本、授权及环境均匹配 | `project.catalog` | [executor-bindings](../tests/execution/executor-bindings.test.mjs) · [指南](frontend/extensions.md) |
| 科研计算、梁模型与求解结果 | [`engineering/beam`](../server/engineering/beam.ts) | `/runs` | 项目写权、求解器绑定、输入及审批 | `@ferae/client/engineering` | [engineering](../tests/domain/engineering.test.ts) · [指南](engineering.md) |
| 编辑边界、提议与明确接受 | [`edits/service`](../server/edits/service.ts) | `/documents/{id}/edit-proposals/{proposalId}/accept` | 目标写权、内容锚点、版本与约束 | `api` | [agent-edits](../tests/agents/agent-edits.test.ts) · [指南](agent-edit-boundaries.md) |
| 产物、源文件与外部修改审查 | [`external/edits`](../server/external/edits.ts) | `/projects/{projectId}/external-edits/{id}/review` | 按主体、输入、基线与审批意图校验 | `project.edits` | [external-edits](../tests/execution/external-edits.test.mjs) · [指南](agent-edit-boundaries.md) |
| 原生编辑器取数、保存和归还 | [`native-editor/store`](../server/native-editor/store.ts) | `/native-sources/{id}/handoffs/{session}/save` | 本人会话、依赖版本、基线和幂等键 | `api / CLI` | [native-roundtrip](../tests/reading/native-roundtrip.test.ts) · [指南](sdk/native-cli.md) |
| 产物分片及不可变版本下载 | [`runs/versions`](../server/runs/versions.ts) | `/artifact-versions/{id}/content` | 项目可见，具体版本和来源再校验 | `project.version / request` | [work-runs](../tests/jobs/work-runs.test.mjs) · [指南](native-editor.md) |
| 来源链、项目发布与私人标识过滤 | [`provenance/service`](../server/provenance/service.ts) | `/projects/{projectId}/provenance/{id}` | 各上游对象仍可见 | `project.provenance` | [provenance-platform](../tests/research/provenance-platform.test.mjs) · [指南](frontend/workflows.md) |

### 任务、性能和独立交付

| 能力 | 实现 | 代表入口 | 访问条件 | SDK | 测试与指南 |
| --- | --- | --- | --- | --- | --- |
| 普通队列、Agent 专用队列与空闲调度 | [`research/worker`](../server/research/worker.ts) | `/jobs` | 发布和领取检查归属、租约及队列 | `api` | [idle-workers](../tests/jobs/idle-workers.test.mjs) · [指南](architecture/idle-workers.md) |
| 任务租约、取消屏障与失败重试 | [`research/jobs`](../server/research/jobs.ts) | `/jobs/{id}/retry` | 本人，原输入和授权仍有效 | `cancelJob / api` | [job-lease](../tests/jobs/job-lease.test.ts) · [指南](frontend/events-and-streaming.md) |
| 外部运行调度、槽位及停止回执 | [`scheduling/budget`](../server/scheduling/budget.ts) | `/runs/{id}` | 项目和运行仍可读，执行权限另验 | `project.task` | [queue-budget-peers](../tests/jobs/queue-budget-peers.test.mjs) · [指南](architecture/performance.md) |
| 作业与运行 SSE、断线和会话失效 | [`research/events`](../server/research/events.ts) | `/jobs/{id}/events` | 逐订阅核验，失权关闭 | `jobEvents / runEvents` | [verify-backend-events](../scripts/verify-backend-events.mjs) · [指南](frontend/events-and-streaming.md) |
| 插件工具恢复与过期任务 | [`runs/executor`](../server/runs/executor.ts) | `/runs` | 仍具备固定绑定和发布权限 | `project.run` | [bound-tool-recovery](../tests/execution/bound-tool-recovery.test.mjs) · [指南](frontend/extensions.md) |
| TS/Rust 计划与旧任务保真 | [`crates`](../crates) | `/jobs/{id}` | 本人可见，选择仅影响新任务 | `api` | [processing-upgrade](../tests/database/processing-upgrade.test.ts) · [指南](architecture/performance.md) |
| 2 GiB 上传、单槽解析、暂存与续建 | [`pdf/staging`](../server/pdf/staging.ts) | `/documents/{id}/pdf` | 可见修订，私网解析器另需服务令牌 | `uploads / api` | [test-large-upload](../scripts/test-large-upload.mjs) · [指南](architecture/large-files.md) |
| 离线 TeX 编译和 SyncTeX | [`research/latex`](../server/research/latex.ts) | `/documents/{id}/compile` | 可访问源稿，隔离编译后复查 | `api` | [test-compiler](../scripts/test-compiler.mjs) · [指南](deployment.md) |
| 数据库升级、多种原有账本及授权兼容 | [`db`](../server/db.ts) | `migrate()` | 维护者操作，备份后升级 | `运维命令` | [ferae-upgrade](../tests/database/ferae-upgrade.test.mjs) · [指南](migration/database.md) |
| 部署、独立 Worker、备份及回读 | [`deploy`](../deploy) | `docker compose` | 服务操作员，私有凭据文件 | `运维命令` | [test-backup-restore](../scripts/test-backup-restore.mjs) · [指南](migration/backup.md) |
| API 模式、独立 SDK 与历史契约 | [`openapi`](../server/openapi.ts) | `/openapi.json` | 静态规范随包提供，线上需登录 | `api / request` | [api-compatibility](../tests/contracts/api-compatibility.test.mjs) · [指南](api/README.md) |
| 跨源 CORS、SSE 与同源代理 | [`client-origins`](../server/client-origins.ts) | `/auth/me` | 明确允许的同站来源，写入仍验 CSRF | `auth / events` | [test-client-proxy](../scripts/test-client-proxy.mjs) · [指南](frontend/architecture.md) |
| 独立客户端、WebAuthn 和端到端交接 | [`examples/acceptance`](../examples/acceptance) | `npm run test:consumer` | 隔离沙箱，测试提供商和临时授权 | `@ferae/client` | [test-consumer](../scripts/test-consumer.mjs) · [指南](frontend/testing.md) |


## 访问与执行边界

### 工作和执行

- [主服务装配](../server/app.ts)、[启动](../server/index.ts)和[配置](../server/config.ts)只要求已启用组件的前提。主服务与独立 Workbench 的 OpenAPI、账户、授权和事件分别校验。`RUN_WORKER=false` 停止本进程的普通任务消费，运行已绑定的外部环境还需满足其专用配置。分进程示例见[部署](deployment.md)。
- 一般任务读取、事件、取消和重试都只处理 `interactive`、`batch`、`external`，校验请求者和原输入。私有 Agent 的组、角色与依赖由[专用调度器](../server/platform/orchestration/scheduler.ts)推进。组历史不能从普通作业列表绕路获取。项目公开产物保留可验证的版本链，隐藏私人运行标识和对话。
- [项目删除事务](../server/routes/library.ts)与新建、重试争用同一项目锁。仍有运行、租约、待停子任务或可继续执行的等待项时拒绝删除。对已失权、无租约且不再有活动子项的静止等待，只有管理者执行删除时才可在事务内收尾。锁冲突不跳过活动检查。见[项目生命周期用例](../tests/agents/platform-project-lifecycle.test.ts)。
- 任务图审核、外部客户端能力范围、工具许可、环境约束和实际操作审批有独立对象和版本。每一层在分发前检查。程序、输入或工具变更后重新判断。外部副作用按幂等性和已持久化的回执恢复。无法确定非幂等程序是否已经执行时，等候对账或明确处理，不自动重发。
- 服务将取消与撤销未封存产物放进同一事务。调度器保留待停止的外部运行占用，直至收到停止确认。区分已中止的模型 HTTP 请求与 Linux 停止回执，使模型取消可以终结，同时防止仍在运行的 Linux 子项过早释放。恢复后要核对当前租约、执行环境和产物来源，过期工作进程不得再次提交。
- 处理程序、任务输入和提供商版本都在入队时固定。[按模块选型](architecture/performance.md#相同输入下的处理器选择)保留 `text`、`structure`、`epub`、`pdf_text`、`file` 的 `legacy` 默认。`FERAE_PROCESSING_POLICY=auto` 按大小和既定文件处理器选择组装策略。现有任务保留其方案。Rust 可按模块开启。运行独立 PDF 服务的镜像选择与此分开。

### 私人信息、版本和证据

- 用户权限由[账户](../server/auth.ts)、[资源范围](../server/access.ts)和业务模块联合判断。服务端不信任客户端的按钮状态。管理员只能管理其权限覆盖的资源。本人最近位置可以后退，记录与标注都基于具体修订，冲突后由调用者读回并决定如何处理。历史删除标记仍参与版本判断。
- 登录断言只能建立会话。PRF 和保险箱解密留在客户端，恢复身份不会解密旧保险箱。Strict 仅在客户端使用，Temporary 由持有该授权的进程保存在内存中，Full 在明确授权后保留可用的加密副本直至撤销。多进程部署中，Temporary 不能跨进程传递，需将任务交给持有授权的进程或使用明确授权的 Full。服务不为 Full 附加统一到期日或配额。
- 凭据服务串行化密钥轮换、共享信封、降权和撤销。使用带微秒精度的时间及 ID 游标找回第 500 条以前的授权。返回可撤销状态，其他用户的私有作业 ID 不随共享配置公开。在[研究执行](../server/research/model-grant.ts)中监控正在使用的授权，撤销后终止请求并阻止未验收的片段成为新结果。
- 文档原件和派生修订共存。结构与问题索引只针对固定来源指纹发布。旧任务不能覆盖新索引。搜索和问答逐项核对证据访问权，回答引用必须来自该次实际召回的块。缺失、越界、错误 JSON 和不可验证的模型引用都保留为失败。模型推理与协议夹具的结果分列在[真实模型记录](architecture/local-models.md)。
- [Workbench](../server/workbench/)、[领域工具](../domain-sdk/)、[编辑](../server/edits/)、[运行](../server/runs/)和[平台](../server/platform/)共同保留项目约束、源文本锚点和版本 CAS。即使工具执行成功，失效的基线、撤回的审批、停用的插件或已丢失的租约都不能直接封存结果。

### 如何复验

[契约兼容](api/README.md)覆盖本仓可取得的历史基线。用[数据库迁移](migration/database.md)检查升级前后的账本、结构和内容，用[独立客户端](frontend/testing.md)复验用户可见行为。权限变更还应运行相应的失权、并发、取消和结果发布测试。参照[平台验证](architecture/platform-validation.md)、[备份恢复](migration/backup.md)、[大文件](architecture/large-files.md)和[持续运行](architecture/soak.md)选择压力与恢复场景。
