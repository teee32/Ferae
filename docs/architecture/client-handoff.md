# 历史客户端交接与业务验收

接入当前服务请先读[客户端开发指南](../frontend/README.md)和[独立浏览器示例](../../examples/browser/README.md)。本页列出旧交互的原始位置、服务端保留的约束，以及新客户端需要补测的行为。历史路径只标识原型来源。M、A、B、C 代表[功能清单](../main-integration.md)中的原始开发线，H 表示产品页面拆出前的版本。公开仓库不包含旧页面与原始 Git 对象。

## 各项成果由谁接手

| 类别 | 现行责任与入口 |
| --- | --- |
| 服务端业务规则 | [服务端](../../server/)负责项目和资料 ACL、不可变修订、来源定位、任务租约、精确审批、撤权、幂等、版本冲突和发布前检查。可见按钮不能代替任何授权。按[公开操作目录](../api/operations.md)和[权限指南](../frontend/permissions.md)调用 |
| 客户端逻辑 | 应用负责路由、离开提示、编辑中的输入、焦点、IME、阅读器引擎、视口转换、布局、撤权后的显示清理和付费动作确认。优先阅读 M 的 `src/v2/workspace/`、`reader/`、`pages/` 和 H 的 `src/v2/workflows/visual/`。不把账号切换前的草稿、预览或凭据带入新会话 |
| 可复用 SDK | [主 SDK](../../sdk/client/src/index.ts)提供有会话边界的请求、认证、上传、事件和项目操作。[协议入口](../../sdk/client/src/protocol/index.ts)提供不依赖视图框架的状态机与定位、提取、复核算法。[可选扩展宿主](../frontend/extension-host.md)单独安装。主 SDK 提取提交为 `fa122af3afdb48116ac1902b4611d788d63e9663`，宿主提取提交为 `b1840af8fb68f6b4131e0bbf07977e628d621d2b` |
| 测试界面 | [独立浏览器](../../examples/browser/README.md)、[独立梁算例](../../examples/beam-study/web/README.md)、[平台验收](platform-validation.md)和[Workbench 测试页](../../tests/workbench/fixtures/client/)用于验证公开协议。Workbench 的三个 Web 文件在 `54ef2843d5fb8f490a1fa4935218dca54948c85a` 移到测试目录，内容与 H 相同，只有测试驱动挂载页面 |
| 产品原型 | M 提供主题、书架、阅读、检索和研究产品的参照。A、B、C 提供交接、审批、工作流图、插件、执行环境、团队调度和审查交互。重做前端时请用下文的业务断言和本客户端的可用性测试验收 |
| 历史或重复实现 | M 的 `src/features/`、`src/core/`、`src/ui/`、`src/integrations/`、`src/skills/` 和 `src/agents/` 是更早原型。可查思维树、代码关联、Anki、Zotero、技能与缓存。没有为这些原型承诺兼容服务。不要把旧模拟数据、模型替身或客户端储存格式接到正式任务上 |

旧的 `local/` 是带网页和本机服务的桌面**安装与启动**方案。M 与 H 的 22 个文件逐个相同。Windows 安装器和启动器见 `local/native/installer.nsi`、`local/native/launcher.c`，macOS 入口见 `local/native/launcher.m`、`local/create-dmg.mjs`。持久配置、端口、密钥、后台进程和 PDF 组件目录在 `local/runtime.mjs`、`local/supervisor.mjs`、`local/distribution.mjs`、`local/pdf-runtime.mjs`。历史 CI 是 `.github/workflows/local-packages.yml`。现行[本机模式](../../server/local-mode.ts)保留回环和来源约束。[临时开发服务](../../scripts/local-sandbox.mjs)用于接入验证。两者都不交付桌面安装器、本地离线同步或原生桌面界面。

当前 [构建入口](../../scripts/build-server.mjs)、[镜像定义](../../Dockerfile)与[构建上下文排除规则](../../.dockerignore)将产品源码、客户端 SDK、示例和测试页面排除在生产镜像之外。旧 `index.html`、`public/favicon.svg`、`vite.config.ts`、`playwright.config.ts`、`tsconfig.app.json` 和 `tsconfig.node.json` 随历史源码查阅。后端不需要客户端静态目录，健康探针使用 `/health`。

## 业务边界与迁移位置

以下路径相对于各自宿主的 `/api/v1`。项目服务的[完整契约](../openapi.json)和 Workbench 的[完整契约](../../workbench/openapi.json)分别发布。下表选出原界面中容易误放到服务端或丢失的部分。下一节逐项给出测试。没有专用 SDK 方法的操作可按公开类型使用 `client.api`，二进制或流式读写用对应请求接口。

| 领域与旧入口 | 仍由服务端保证 | 客户端接手点 |
| --- | --- | --- |
| M 身份、账号、项目。`src/v2/pages/Auth.tsx`、`Account.tsx`、`Admin.tsx`、`Project.tsx` | `server/auth.ts`、`server/access.ts` 检查登录、会话、邀请、项目角色与可见性。先读 `/system/capabilities`、`/auth/me`，操作 `/projects` 和 `/projects/{id}/members` 时再验权限。管理员不因此得到私人资料 | [认证](../frontend/authentication.md)与[项目协作](../frontend/projects.md)。`client.auth`、`client.capabilities`、`client.project`。账号切换后重建绑定，禁用旧订阅 |
| M 模型与保险箱。`src/v2/crypto/`、`src/v2/settings/` | `server/credentials/` 约束 `/vaults`、`/providers`、`/grants`，个人和工作区分开，执行权限固定修订。临时调用密钥仅在内存，Full 授权需明确授予并可撤销 | [保险箱](../frontend/vault-and-credentials.md)。`sdk/client/src/crypto/`、`client.credentials`。登录和解锁分开，PRF 留在设备，Strict 直连，锁定界面不表示已撤销执行授权 |
| M 资料、分片与批量导入。`src/v2/pages/Library.tsx`、`src/v2/uploads/` | `server/routes/library.ts`、`server/uploads/`、`server/imports/` 约束项目写入、修订、分片和内容校验。入口 `/documents`、`/uploads`、`/import-batches`，另有独立 `/artifact-uploads` | [传输指南](../frontend/uploads.md)。`client.uploads`、`client.imports` 和 `sdk/client/src/uploads/`。重选文件要核对内容，上传完成、解析完成和批次完成分别显示 |
| M 文件与阅读器。`src/v2/reader/` | `server/research/`、`server/pdf/`、`server/tools/` 按资料和修订授权 `/documents/{id}/file`、`/documents/{id}/blocks`、`/documents/{id}/structure`。PDF 页面产品、EPUB 章节、Markdown 原文及 Office 转换各自保留来源。可用 OCR、转换和编译能力取决于部署，先查 `/document-tools` | [阅读](../frontend/reading.md)。`protocol.pdfGeometry`、`client.fileHeaders` 与 `sdk/client/src/protocol/reader/`。客户端自行选择 PDF、EPUB、Markdown、Office 或 LaTeX 的显示引擎，保留源修订与派生显示修订的区别 |
| M 阅读位置、笔记与搜索。`src/v2/pages/Search.tsx`、`src/v2/components/ProjectNotes.tsx` | `server/reading/` 与 `server/research/search.ts` 复核 `/documents/{id}/position`、`/documents/{id}/annotations`、`/projects/{id}/notes` 和 `/search`。当前进度允许后退。全文、语义、问题增强和引用必须回到仍可读的原始块、修订和定位信息 | [检索与引用](../frontend/search.md)。`protocol.PositionController`、`protocol.searchDocument`。区分预览和手动翻页，保留冲突草稿，点击引用时重查原文 |
| M 对话、分析与事件。`src/v2/workspace/thread-store.ts`、`src/v2/components/use-job-events.ts` | `server/research/threads.ts`、`events.ts`、`jobs.ts` 保护个人历史、证据、幂等键和恢复。入口 `/conversations/stream`、`/threads/{id}/messages`、`/documents/{id}/analyze`、`/jobs/{id}/events` | [会话](../frontend/conversations.md)与[事件](../frontend/events-and-streaming.md)。`protocol.ThreadStore`、`client.conversation`。会话存储随绑定关闭，付费请求丢回执时先查询。只由用户决定是否重试，不能将断开订阅视为取消 |
| M 与 B 研究、知识和证据。`src/v2/science/`、`src/v2/knowledge/` | `server/research/science/`、`server/knowledge/` 在 `/projects/{projectId}/science`、`/projects/{projectId}/knowledge` 中区分私有草稿、待审版本和已确认知识。每个引用都需重验当前访问 | [研究](../frontend/research.md)。`protocol.evidence` 与 `examples/evidence-comparison/run.ts`。保留相反证据，只有明确选择的版本进入研究任务 |
| A 与 B 产物、原生编辑与交接。`src/v2/handoff/`、`src/v2/workspace/NativeSources.tsx`、`src/v2/provenance/` | `server/runs/`、`server/native-editor/`、`server/edits/`、`server/handoff/` 在 `/artifact-versions/{id}`、`/native-sources`、`/projects/{projectId}/handoff`、`/projects/{projectId}/provenance/{id}` 上校验版本、角色、编辑边界与发布条件 | [编辑与扩展](../frontend/extensions.md)。`client.project(id)`、`protocol.executionEditor`、`protocol.provenance`。原生应用负责本机文件操作、展示差异、保存未提交更改与人工确认 |
| A 与 B 工作流与执行。`src/v2/workflows/`、`src/v2/workspace/ExecutionPanel.tsx`、`src/v2/capabilities/` | `server/research/workflows/`、`server/constraints/`、`server/execution/`、`server/external/` 检查 `/projects/{projectId}/visual-workflows`、`/projects/{projectId}/run-approvals`、`/projects/{project}/execution` 和 `/external/call`。节点确认、项目执行许可和外部令牌各自生效 | [工作流](../frontend/workflows.md)。`client.project(id).workflows`、`protocol.review`、`examples/visual-workflow/run.ts`。客户端维护可视画布与未保存编辑，每次审批只覆盖已核对的输入和操作 |
| B 与 C 项目 Agent、插件与团队。`src/v2/platform/`、`src/v2/plugins/` | `server/platform/`、`server/plugins/`、`server/runs/` 保护 `/projects/{projectId}/agent-groups`、`/agent-groups/{id}/events`、`/plugins` 和 `/runs/{id}`。复核来源、角色、工具、预算和撤权，个人回执与共享产物分开 | [Agent 指南](../frontend/agents.md)。`client.project(id).agents`、`client.pluginAdmin()`、`protocol.agentDraft`、`protocol.agentTiming`。隔离渲染由单独的 [扩展宿主](../../sdk/extension-host/) 实现 |
| A 的独立 Workbench 及 B 的 Harness。`workbench/web/`、`examples/agent-harness/` | `server/workbench/` 独立处理 `/workspaces`、`/workspaces/{space}/sessions`、`/workspaces/{space}/versions`。使用专用 Bearer 凭证与工作区授权。不能复用项目会话 Cookie 或外部 Agent 的受限令牌 | [独立工程说明](../../examples/standalone.md)。使用 `@ferae/client/client`、`@ferae/client/harness`。运行可信扩展的宿主单独部署，导出的 HTTP 示例不会携带这个宿主 |
| M 与 A 后台处理、调度与发布 | `server/research/worker.ts`、`server/processing/`、`server/scheduling/`、`crates/` 和 `deploy/` 负责租约、任务恢复、固定处理计划、执行限额和服务构建。查询 `/jobs/{id}`、`/jobs/{id}/outcomes`，取消后核对最终状态 | [性能](performance.md)和[部署](../deployment.md)。`client.waitForJob` 等待任务，消费端不接管工作进程。旧 Web 启动性能、页面截图和后台处理吞吐分别评估 |

### 从旧源码定位迁入 SDK 的实现

下表用于代码审阅。应用导入请使用[包导出](../../sdk/client/package.json)和[公开类型](../../sdk/client/src/generated-api.d.ts)，不要依赖内部文件名。移植时重建了依赖和会话边界，保留同一路径尾部不代表字节相同。

| H 的起点 | 现行位置与改动 |
| --- | --- |
| `src/v2/api.ts`、`src/v2/crypto/`、`src/v2/components/use-job-events.ts` | `sdk/client/src/api.ts`、`sdk/client/src/crypto/`、`sdk/client/src/credentials.ts`、`sdk/client/src/events.ts`。原页面的 React 生命周期改由调用者控制，事件断开时以游标和快照恢复 |
| `src/v2/uploads/` | `sdk/client/src/uploads/` 负责队列、清单和分片。`sdk/client/src/hash-file.ts`、`sdk/client/src/hash-worker.ts` 提供浏览器后台哈希。旧队列组件仅供参考 |
| `src/v2/reader/`、`src/v2/components/citation.ts`、`src/v2/pages/recent-reading.ts` | `sdk/client/src/protocol/reader/`、`sdk/client/src/protocol/components/citation.ts` 和 `sdk/client/src/protocol/pages/recent-reading.ts`。例如 `reading-position.ts` 通过注入写请求和调度函数处理冲突。PDF 与 EPUB 渲染引擎留在应用 |
| `src/v2/workspace/thread-store.ts`、`src/v2/workspace/thread-types.ts`、`src/v2/workspace/conversation/` | `sdk/client/src/protocol/threads/`。传入 `client.bindSession(signal)`、项目和会话编号。保留草稿冲突、快照复用与人工重试，关闭后丢弃未确认请求和迟到回执。会话内容类型来自生成契约 |
| `src/v2/workflows/visual/`、`src/v2/provenance/`、`src/v2/science/compare-evidence.ts` | `sdk/client/src/protocol/workflows/visual/`、`sdk/client/src/protocol/provenance/`、`sdk/client/src/protocol/science/compare-evidence.ts`。保留复核、追溯、重放和证据比对，未迁入画布和弹窗 |
| `src/v2/platform/agents/`、`src/v2/plugins/`、`src/v2/platform/sandbox/` | `sdk/client/src/protocol/platform/agents/`、`sdk/client/src/protocol/plugins/` 保留草稿、时序与选择逻辑。`sdk/extension-host/src/` 单独承接框架、渲染器和工作线程。调用者必须绑定有效项目授权 |
| `domain-sdk/client.ts`、`domain-sdk/reading.ts`、`domain-sdk/agents.ts`、`domain-sdk/harness.ts` | `sdk/client/src/domain/` 中同名模块支持从已安装的包接入。受信服务端工具的宿主与本机执行能力仍单独运行 |

### 独立参考客户端

- 公开浏览器、原生 fetch 与 curl 从 [examples/browser](../../examples/browser/README.md) 获取。示例包引入于 `2dab648d164a5e6f7da590d82cee23e140e52da8`，真实客户端验收入口引入于 `80174c0d722259bd09adb27909e44b91da1b74e8`。完整的前端产品功能需由使用者实现。
- H 的 32 个 `examples/` 文件路径全部保留，其中 B 的 19 个文件覆盖终端、Harness、梁、证据、外部客户端与工作流，C 的 13 个文件是 [Vue 电路示例](../../examples/vue-rc/README.md)。终端示例在 `0fea2a0cc39d9c9ee50296543eec6900da88996a` 改成[独立导出](../../examples/standalone.md)。`examples/export.mjs` 只复制清单中的文件，用公开 SDK 包替换兼容导入。历史可信服务器示例在 `domain-sdk/examples/specimen-host/`。不要把宿主、运行数据或配置密钥发给客户端。
- A 的 `domain-sdk/examples/circuit/` 和 `domain-sdk/examples/writing/` 是可信本机开发工具的 HTML 示例。C 的 `domain-sdk/examples/isolated-csv/`、`isolated-writing/`、`isolated-statistics/`、`isolated-budget/` 和 `domain-sdk/adapters/scenario/` 走隔离渲染协议。工程边界和宿主职责见[插件开发](../plugins/README.md)与[平台验收](platform-validation.md)。不应将旧 HTML 直接挂到持有用户 Cookie 的 API 来源。
- H 的 `scripts/work-client.mjs` 保留了单文件 CLI 用法。旧领域客户端导出与新的完整公开包范围不同，兼容验证可查 `tests/v2/browser-sdk.test.mjs`。新工程以[正式 SDK 导出](../sdk/README.md)和生成类型为准。


## 历史页面测试逐项交接

H 中 58 个 `tests/v2/*.e2e.ts` 文件可按来源拆成 M 的 18 个、A 新增的 6 个、B 新增的 10 个及 C 的 24 个平台专项。下表左栏给出的都是 H 中的文件名。找最初一线的版本时，把 `git show` 的提交号换成表头代号对应的完整提交。右栏未写目录的测试均位于现行 `tests/v2/`。部分旧断言跨越服务端、SDK 和视图，测试名只说明该业务在何处复核。必须在新客户端重做的交互另列说明。

### M 的阅读、资料和研究

| 旧页面测试 | 现行检查与需要重做的部分 |
| --- | --- |
| `00-integration.e2e.ts` | `core.test.ts`、`credentials-api.test.ts`、`research.test.ts` 分别覆盖私有访问、授权和引用。`scripts/test-browser-examples.mjs` 通过独立站点串起通行密钥、资料、位置、检索与对话 |
| `conversation-ui.e2e.ts` | `threads.test.ts`、`sdk/client/tests/threads.test.ts` 验证私有历史、草稿、取消与手动重试。分享前确认、滚动跟随、输入法、手机遮罩和引用回跳焦点由新界面复测 |
| `enrichment.e2e.ts` | `enrichment.test.ts`、`structure.test.ts`、`migration-enrichment.test.ts` 检查增强结构和问题检索时的原始块、来源指纹与旧资料兼容性 |
| `frontend-library.e2e.ts` | `research.test.ts`、`reader-search.test.ts`、`recent-reading.test.ts` 覆盖筛选、过期响应和不同账号生命周期。候选请求次数、组合输入、分页后焦点、对话框回焦与列表状态需复测 |
| `frontend-polish.e2e.ts` | `reader-position.test.ts`、`book-summary.test.ts`、`recent-reading.test.ts` 校验位置、摘要和近期阅读。键盘导航、纯阅读、手机抽屉、编辑保留和视口切换按新产品验证 |
| `imports.e2e.ts` | `import-batches.test.ts`、`sdk/client/tests/import-batch-client.test.ts` 检查清单、分批调度、失败和恢复。目录选择、刷新与进度文案由客户端负责 |
| `pdf-viewer.e2e.ts` | `pdf-geometry.test.ts`、`citation-location.test.ts`、`large-pdf-reader.test.ts`、`large-pdf-api.test.ts` 复查坐标、页范围和引用定位。实际缩放、滚动、焦点、选区显示和旧版最多六个画布的限制仅在历史页面验证 |
| `plugins.e2e.ts` | `research-task.test.ts`、`plugin-choices.test.ts`、`plugin-secrets.test.ts`、`agent-edits.test.ts` 检查私有步骤、允许的工具、远程 MCP 授权及人工接受修改。新客户端需区分启用插件和同意发送秘密 |
| `reader.e2e.ts` | `research-parsers.test.ts`、`reader-annotations.test.ts`、`reading-selection.test.ts`、`core.test.ts` 覆盖来源、标注冲突、选择范围及修订。引擎加载和搜索后展开工具仍需实机验证 |
| `reading-history.e2e.ts` | `reading-history.test.ts`、`reader-position.test.ts` 和 `platform-reading-browser.mjs` 覆盖跨会话、后退、冲突和重载。最后一个由 `platform-live-browser.mjs` 调用 |
| `reading-surface.e2e.ts` | `research-parsers.test.ts`、`reading-selection.test.ts` 可查章节、CFI 和原文定位。字形、字体来源、宽表格、脚注焦点、外观切换与阅读高亮均留作界面参考 |
| `reading-workflows.e2e.ts` | `research.test.ts`、`book-summary.test.ts` 复核私有内容、检索和摘要证据。阅读工具的触发顺序、引用跳转与问题引导路径需要新产品串联 |
| `science.e2e.ts` | `science.test.ts`、`science-report.test.ts`、`migration-science.test.ts` 覆盖私人研究、证据复核、版本冲突、旧研究和可查证报告。面板位置与撤权后编辑中的素材重连需复测 |
| `uploads.e2e.ts` | `uploads.test.ts`、`sdk/client/tests/upload-client.test.ts` 和 `scripts/test-browser-examples.mjs` 覆盖分片续传、字节一致及修订。离开资料页后维持队列的生命周期由应用决定 |
| `vault-credentials.e2e.ts` | `credentials-api.test.ts`、`sdk/client/tests/credentials.test.ts`、`sdk/client/tests/credential-sharing.test.ts` 检查本机加密、执行授权、锁定和撤销。保留明确确认和锁定后的能力提示 |
| `visual-tour.e2e.ts` | 旧产品各页截图导览，仅供查阅 H 的用例和 `docs/frontend-polish/`。独立示例的浏览器验收没有覆盖旧画面 |
| `workspace-shell.e2e.ts`、`workspace.e2e.ts` | `threads.test.ts`、`reader-position.test.ts` 和 `research.test.ts` 涵盖会话、位置与原文。多栏布局、挂载、浏览历史、窄屏、预览链接、动效和偏好迁移均需复测 |

### A 的编辑、工作流和执行

| 旧页面测试 | 现行检查与需要重做的部分 |
| --- | --- |
| `domain-install.e2e.ts` | `domain-install.test.ts` 检查管理权限、ZIP 内容和明确批准。隔离界面启动另见 `platform-extension-browser.mjs` |
| `domain-sdk.e2e.ts` | `domain-sdk.test.ts`、`tests/domain/workbench.test.ts`、`tests/workbench/browser.ts` 覆盖领域宿主、版本与实际浏览器。双页面原型可从 `npm run domain -- dev domain-sdk/examples/writing domain-sdk/examples/circuit` 进入，需复测缺少模拟器时的编辑和重载 |
| `execution.e2e.ts` | `execution.test.ts`、`native-execution.test.ts` 复核工作区、清单、发布、回读和撤权。真实远端环境需另行验证 |
| `handoff.e2e.ts` | `handoff.test.mjs` 及 `tests/domain/handoff.test.ts` 覆盖跨领域只读版本、历史笔记和被移除输入的处理。新界面须允许重新核对固定版本 |
| `native-editor.e2e.ts` | `native-editor.test.ts`、`native-roundtrip.test.ts` 复核私人源码、修改回传和重开。操作系统文件选择、外部编辑器和离线提示由客户端负责 |
| `workflows.e2e.ts` | `workflows.test.ts` 检查跨项目重新绑定、精确的失败输入、保留成功上游产物和重试。新页面要让用户能打开原表与旧图表 |

### B 的能力、证据和工作流图

| 旧页面测试 | 现行检查与需要重做的部分 |
| --- | --- |
| `capabilities.e2e.ts` | `constraints.test.ts`、`external-edits.test.mjs`、`tests/domain/capabilities.test.ts` 和 `agent-integration.test.mjs` 检查规则、精确审批、文字建议和撤销。前端要展示准确操作和改动范围 |
| `capability-idle.e2e.ts` | `service-discovery.test.mjs` 检查公开发现无需私人目录、项目发现不执行任务。普通阅读与项目导航不请求可选客户端的约束仍需对新应用抓取网络记录 |
| `engineering.e2e.ts` | `tests/domain/engineering.test.ts`、`tests/domain/engineering-recovery.test.ts`、`tests/domain/beam-sweep.test.ts` 覆盖真实求解、固定输入、审批后续跑和比较。窄屏审阅与路由切换需复测 |
| `evidence-comparison.e2e.ts` | `evidence-comparison.test.mjs`、`tests/domain/example-apps.test.ts` 复核相反证据、私人研究与分享。完整原版论文的检查有独立材料要求 |
| `knowledge.e2e.ts` | `knowledge.test.mjs`、`tests/domain/knowledge-history.test.ts` 复核待审与已确认版本、历史与原始证据。长段落的差异显示仍由客户端处理 |
| `provenance.e2e.ts` | `provenance.test.mjs`、`workflow-provenance.test.mjs`、`provenance-platform.test.mjs` 检查选择修订、追溯和重放。恢复旧请求时必须保留原输入和回执 |
| `research-knowledge.e2e.ts` | `research-knowledge.test.mjs` 验证仅使用明确选择的知识版本，重开时保持原版 |
| `standalone-beam.e2e.ts` | `tests/domain/example-apps.test.ts` 验证求解及固定 CSV 回读。浏览器按[梁算例](../../examples/beam-study/web/README.md)独立部署后重开旧报告，普通领域测试不会驱动这个页面 |
| `visual-history.e2e.ts` | `tests/domain/workflow-catalog.test.ts`、`tests/domain/workflow-sdk.test.ts` 检查模板、历史、输入和过程编辑。客户端需复测翻页后的定位、拖动与边顺序 |
| `visual-workflow.e2e.ts` | `visual-workflow.test.mjs`、`visual-workflow-review.test.mjs`、`workflow-review-fences.test.mjs`、`tests/domain/workflow-execution.test.ts` 检查分支、重跑、人工审查和恢复。连线、未保存提示和 Escape 键仍需界面验收 |

### C 的平台、插件与协作

H 的 24 个 `tests/v2/platform-*.e2e.ts` 与 C 中同名文件的 Git 对象逐个相同。[平台专项逐文件对照](platform-validation.md)列出全部文件、业务行为、现行测试及执行条件。主要入口为 [Agent 与阅读](../../tests/v2/platform-live-browser.mjs)、[插件工作台](../../tests/v2/platform-extension-browser.mjs)和[跨来源隔离](../../tests/domain/platform-isolation.mjs)。此外，`tests/v2/agent-integration-plugin.test.mjs`、`tests/v2/approval-revocation.test.mjs` 和 `tests/v2/executor-revocation.test.mjs` 检查整合后跨插件、审批和执行环境的授权边界。不要以独立验收页推断旧插件商店、角色选择页、时间线与 Vue 应用的完整产品体验。

### 页面之外的关键业务验收

| 场景 | 现行检查 |
| --- | --- |
| 格式与证据 | `tests/v2/document-tools.test.ts`、`tests/v2/document-tools-api.test.ts` 检查 OCR 方框、Office 派生修订和图像访问。`tests/v2/index-publication.test.ts`、`tests/v2/processing-upgrade.test.ts` 验证旧 SourceBlock、Locator、引用和向量的保留条件。用例使用的样本与实际部署的转换器、语言包要分开验证 |
| 作业、事件、撤权与恢复 | `sdk/client/tests/events.test.ts` 验证多行事件、游标、断连和取消后的再查询。`tests/v2/work-runs.test.mjs`、`tests/v2/job-lease.test.ts`、`tests/v2/queue-budget-peers.test.mjs`、`tests/v2/processing-persistence.test.ts` 分别核验作业状态、过期租约、跨进程资源上限和原子发布 |
| 处理器与运维 | `tests/v2/processing-plan.test.ts`、`tests/v2/processing-worker.test.ts` 验证处理计划和原生处理器兼容。`tests/v2/deploy-config.test.mjs`、`tests/v2/backup-service.test.mjs`、`tests/v2/deploy-backup.test.mjs` 覆盖部署和备份规则。恢复演练与质量判断按实际[部署文档](../deployment.md)执行，使用空目标和脱敏备份 |

## 同步移出的其他测试和辅助文件

从 H 到固定对照点，`git diff --no-renames --diff-filter=D` 在 `tests/` 下得到 84 条旧路径。除 58 个页面文件外，还有 12 个 V2 测试、2 个交接测试文件、1 个旧入口、4 个早期测试和 7 个配套样本。以下按旧路径说明去向。路径消失可能是测试移入独立包后的结果。

| 旧路径 | 当前去向 |
| --- | --- |
| `tests/v2/import-batch-client.test.ts`、`tests/v2/upload-client.test.ts`、`tests/v2/vault-crypto.test.ts` | 对应 [SDK 测试目录](../../sdk/client/tests/)中的同名文件。覆盖有界调度、分片重试和客户端加解密 |
| `tests/v2/platform-session-fence.test.mjs` | [会话边界用例](../../sdk/client/tests/session.test.ts)保留特定文件请求才带证明、切换账号丢弃迟到字节，以及旧流过期不能使新会话退出等断言 |
| `tests/v2/workspace-thread-store.test.ts`、`tests/v2/conversation-ui.test.ts` | [会话控制器](../../sdk/client/src/protocol/threads/)和[17 项测试](../../sdk/client/tests/threads.test.ts)涵盖前一文件的 8 项业务、后一文件的相同快照复用和明确重试，以及会话更换、撤权和回执竞态。入场动画、滚动与 IME 仅供新界面参考 |
| `tests/v2/frontend-display-state.test.ts` | `tests/v2/credentials-api.test.ts`、`tests/v2/service-discovery.test.mjs`、`sdk/client/tests/credentials.test.ts` 检查当前授权和可见能力。新应用仍需区分历史授权、单次授权和当前完整授权，未知阶段应有可读提示 |
| `tests/v2/web-build.test.mjs` | `tests/v2/server-build.test.mjs` 复核 SQL 清理、构建身份及发行文件。原 HTML、前端入口签名和联包状态只针对历史发行版 |
| `tests/v2/epub-resize.test.ts`、`tests/v2/reading-appearance.test.ts`、`tests/v2/theme-contrast.test.ts`、`tests/v2/workspace-layout.test.ts` | 保留在历史树。章节缩放、防止过期回调、配色对比、字体和宽度预算需在实际引擎及主题中重测。新客户端还要验证预览网址和导航目标 |
| `tests/handoff/disabled.config.ts`、`tests/handoff/disabled.spec.ts` | `tests/v2/handoff.test.mjs` 与 `tests/v2/workflows.test.ts` 检查禁用工具后不可重跑、原有图表、笔记和 CSV 保持可读。旧页面按钮状态留作参考 |
| `tests/run-tests.mjs` 和 `tests/unit/` 下的 `anki-connect.test.ts`、`code-linkage-real-integration.test.ts`、`thought-tree-pipeline.test.ts`、`translation-cache.test.ts` | 在 M 的旧工程内运行 `npm test`。配套 `tests/fixtures/` 包含 `sample-entities.json`、`sample-flashcards.json`、`sample-symbols.json`、`sample-tree.json`、`sample-repo/train.py`、`sample-repo/model/attention.py` 与 `sample-repo/model/transformer.py`。均为早期客户端原型参考 |

还有三组位于 `tests/` 之外的检查。

- M 中 `local/tests/runtime.test.mjs` 和 `local/tests/distribution.test.mjs` 验证旧打包、端口、进程、密钥与 PDF 依赖，运行 `npm run test:local`。现行 `tests/v2/local-mode.test.ts` 和 `npm run test:sandbox` 只验证本机服务约束和临时接入环境。
- H 中 `src/v2/reader/__tests__/` 下的 `book-smoke.mjs`、`browser-smoke.mjs`、`large-pdf-smoke.mjs`、`server-smoke.mjs` 和 `harness.html` 保留原阅读引擎检查。`scripts/test-large-pdf-reader.mjs`、`scripts/measure-reading-start.mjs`、`scripts/frontend-polish-measure.mjs`、`scripts/measure-platform-browser.mjs` 保留当时的测量方式。现行 `scripts/test-large-pdf.mjs` 与 `tests/v2/large-pdf-fences.test.ts` 复核处理和访问边界。旧页面启动、实际渲染时延与内存数据不能沿用。
- H 中 `scripts/start-e2e.mjs` 和 `scripts/web-build.mjs` 分别启动历史服务和核验旧版联包。现行验收分别构建服务和消费端。`tests/workbench/browser.ts` 在测试进程内提供旧 Workbench 静态资源。

## 现行验收顺序

从仓库根目录开始。使用 Node.js 24、仓库指定的 Rust 工具链、Poppler 和隔离的 Linux 开发环境。基础检查包括接口、测试和构建边界。`api:verify` 会重建并比对生成文件，只在干净的待验收源码上执行。它包含 `npm run workbench:api`、`npm run api:generate` 和 `npm run api:check`，其中 `api:generate` 已调用 `node scripts/domain-types.mjs`。

```sh
npm ci
npm ci --prefix server/workbench
npm ci --prefix sdk/client
npm ci --prefix sdk/extension-host
npm ci --prefix examples/vue-rc
npm run api:verify
npm run check:boundaries
npm run typecheck
npm run typecheck:domain
npm run lint
npm test
npm run test:sdk
npm run check:rust
npm run test:rust
npm run build:rust
npm run build
npm run release:verify
```

`npm test` 已包含 `npm run test:v2`、`npm run test:domain`、`npm run test:workbench` 和 `npm run test:tooling`。`npm run test:sdk` 包含独立 SDK 测试、扩展宿主构建和文档示例类型检查。需要单独重跑会话控制器时执行 `npm --prefix sdk/client test`，这会一起运行主 SDK 的其他测试。默认模式会跳过要求真实数据库或额外工具的场景。

接着使用有权运行 Docker Compose、Bubblewrap 用户命名空间及 Chromium 的独立环境。安装 Playwright 对应 Chromium，或通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定可信本机浏览器。以下两次集成运行各自创建一个随机 Compose 项目、测试账号凭据和 PostgreSQL/pgvector 实例，退出时清理。`--db-port` 应指向空闲回环端口。测试环境不要带入生产数据库、密钥、登录状态或数据目录。

```sh
npx --no-install playwright install chromium
npm run test:browser --prefix sdk/client
npm run test:integration -- --db-port 55463
npm run test:integration -- --browser --db-port 55464
npm run client:build
npm run test:sandbox
npm run test:browser-examples
npm run test:consumer
node --import tsx tests/workbench/browser.ts
```

- [SDK 浏览器用例](../../sdk/client/tests/browser.test.mjs)用独立测试对端核验安装包、真实签名、PRF、后台哈希、SSE 和跨来源请求。
- [数据库与浏览器入口](../../scripts/test-integration.mjs)的普通模式运行 V2 和领域测试。浏览器模式单独覆盖四组平台场景、扩展宿主、隔离和后台事件。隔离客户端会在临时目录中安装刚打包的 SDK。它沿用 `npm_config_cache` 指向的缓存，缺少依赖或元数据时需要能访问 npm 仓库。父进程的注册表令牌和应用密钥不会作为环境变量传给它。真实远程 SSH、附加工具、上一版工作进程、发布论文及真实上游模型各有准备条件。检查日志里的跳过原因。
- [示例验收](../../scripts/test-browser-examples.mjs)与[独立消费工程](../../scripts/test-consumer.mjs)分别使用公开包和带摘要的交付物。后者在源码目录外安装锁定的依赖。摘要不符时检查 SDK 版本与包内容，避免在验收时重置锁文件。更多操作见[独立验收矩阵](../frontend/testing.md)。
- [Workbench 浏览器](../../tests/workbench/browser.ts)默认起内存实例，使用测试凭证和本机执行环境。检查控制台里模拟器是否可用。这里没有启用真实模型。对 API 服务核对健康探针和根路径时，应分别得到 200 和 404。

