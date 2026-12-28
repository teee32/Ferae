# Ferae 平台专项验收

这套验收面向独立客户端开发者和维护者。入口分别是[浏览器与 Agent](../../tests/v2/platform-live-browser.mjs)、[插件工作台](../../tests/v2/platform-extension-browser.mjs)和[公开契约核对](../../scripts/check-historical-api.mjs)。业务调用参考[协作](../frontend/agents.md)、[插件审批](../frontend/extensions.md)、[隔离宿主](../frontend/extension-host.md)和[插件开发](../plugins/README.md)。

## 在本机复现

使用 Node.js 24、Docker Compose、PostgreSQL/pgvector 和 Chromium。以下在仓库根目录运行。测试数据库必须是独占的一次性实例。请在没有生产配置的环境中执行，尤其不要让外部的 `DATABASE_URL` 覆盖测试文件。若已有项目占用测试端口，请用 `VIBE_TEST_DB_PORT` 指定空闲端口，并使用新的测试状态目录。

```sh
npm ci
npm ci --prefix server/workbench
npm ci --prefix sdk/client
npm run build --prefix sdk/client
node scripts/test-v2-db.mjs
```

可通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定已安装的 Chromium 完整路径，或先用 `npx playwright install chromium` 安装 Playwright 对应版本。下面的命令使用默认测试状态目录。若设置了 `VIBE_TEST_STATE_DIR`，请把 `--env-file` 指向该目录下的 `.env`。测试入口检查 `NODE_ENV=test`、`VIBE_INTEGRATION_TESTS=1`、回环数据库地址及以 `_test` 或 `_e2e` 结尾的库名，拒绝附加连接参数。每次执行用随机 PostgreSQL schema 和临时资料目录，结束后清理二者。独立 SDK 客户端和 API 分别监听本机不同端口。

```sh
set -e
export VIBE_INTEGRATION_TESTS=1
for scene in graph roles correct append
do
  FERAE_TEST_BROWSER_FIXTURE="$scene" node --env-file=work/v2-tests/.env --import tsx --test tests/v2/platform-live-browser.mjs
done
```

| 模式 | 特有断言 |
| --- | --- |
| `graph` | 审阅整张任务图。禁用插件时目录返回 409 且没有写请求。上传合成 PDF 和 EPUB，按检索结果重查原始块、修订、页码或 CFI，重新下载原文件，处理跨会话位置冲突和向前翻回 |
| `roles` | 选择末端角色，验证先决任务自动补齐和无关角色排除 |
| `correct` | 人工取消多选的无关角色，再添加缺失的核对角色。检查原始角色选择记录、执行结果和部分完成状态 |
| `append` | 只补缺失的核对角色，验证成功状态和保留的任务标识 |

四轮都用真实 API、数据库、任务执行器、通行密钥注册与登录、保险箱加密和临时授权。唯一的模型提供方是本机的确定性协议夹具。每轮只允许一次规划请求，核对请求范围、用量账本及执行记录。夹具的回复、计数和耗时不能作为真实推理结果或性能数据。服务根路径应返回 404。测试页面只托管受信的客户端模块，通行密钥由 Chromium 虚拟认证器生成，两个会话分别完成认证。无须导入会话文件、模型密钥或生产账号。

[公开示例模块](../../tests/v2/platform-quickstart-browser.mjs)直接在浏览器中加载。已登录的测试页把 `createFeraeClient({ baseUrl, credentials: 'include' })` 的实例放在 `window.ferae`。业务应用可用自身的客户端实例传递 `baseUrl`。模块中的 `firstRun` 用 HTTP 与原生 EventSource，`reading` 和 `marketplace` 用 `@ferae/client`。核对逻辑见[示例回归](../../tests/v2/platform-quickstart-checks.mjs)，包括完整事件与历史逐项比较、相同操作重放、过时审批、CSV 更新后仍引用原版、换会话后旧请求失效、预览技能不会自动安装，以及成员被移出项目后的访问变化。

可设置 `VIBE_TEST_STUDY_SCREENSHOTS=1`，通过后在 `work/study-*` 写入七张测试视图及摘要。默认技能包由测试本地构建。若要复核原上游技能，可将 `FERAE_TEST_BRAND_ARCHIVE` 指向已审阅的本地归档，源提交为 `719bc4d770751e89b8937629f83a2f87bcdef070`，SHA-256 为 `c1e62c21caa10bc8fdc78b136cb9af9eb08aadc6451955f3cdc2b646fb905cd0`。测试会核对摘要，不自动下载归档。

### 插件工作台

下列命令复用一次性数据库和已构建的客户端。先安装可选宿主及 Vue 示例的锁定依赖。Vue 只用于独立示例。生成的测试页在单独来源加载宿主，插件由沙箱 iframe 中的 Worker 运行。

```sh
npm ci --prefix sdk/extension-host
npm run build --prefix sdk/extension-host
npm ci --prefix examples/vue-rc
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx --test tests/v2/platform-extension-browser.mjs
node --test tests/domain/platform-isolation.mjs
node --import tsx scripts/platform-ui-kit/build.mjs --verify
```

第一项浏览器验收通过正式上传、暂存、授权、启用和撤权接口驱动五个流程，检查真实的 Worker、HTTP 回执和文件版本。第二项用临时工程安装两个 SDK 包，在 Chromium 里独立检查宿主隔离与协议限制，HTTP 使用合成响应。第三项按[示例包说明](../../scripts/platform-ui-kit/README.md)再次打包 CSV 与写作示例、导入目录并核对归档。正式生成 `ferae-ui-kit.zip` 还要求干净的检出和新的输出目录。

在支持非 root 用户命名空间、Bubblewrap 和 seccomp 的隔离 Linux 测试机上，可另行运行实际离线程序。设置强制标志后，缺少必要隔离能力应当导致失败。不得用普通本机进程替代沙箱。

```sh
VIBE_INTEGRATION_TESTS=1 VIBE_PLUGIN_REQUIRE_SANDBOX=1 node --env-file=work/v2-tests/.env --import tsx --test --test-concurrency=1 tests/v2/platform-plugin.test.ts tests/v2/platform-program-ui.test.ts
```

全部测试结束后，若数据库由本次 `scripts/test-v2-db.mjs` 创建且没有其他任务在用，可在同样的测试配置下运行 `node scripts/test-v2-db.mjs --down`。这会删除该测试实例及其卷。自备隔离库按自身生命周期回收。

### 可选的本机模型

保留了核对真实本机推理的独立路径。清除 `FERAE_TEST_BROWSER_FIXTURE` 后，入口要求与当前干净提交匹配的 `npm run build` 服务产物，以及 Linux x86-64 上受信的本地 llama.cpp 发布包和权重。见[运行时校验](../../tests/v2/platform-acceptance-local-runtime.mjs)中固定的大小和 SHA-256。提供 `VIBE_TEST_LLAMA_TAR` 和 `VIBE_TEST_QWEN_GGUF` 或 `VIBE_TEST_QWEN_15_GGUF` 之一。权重文件需属于当前用户、模式为 0400、与临时目录在同一文件系统。使用互不冲突的本地高端口 `VIBE_TEST_READING_PORT` 和 `VIBE_TEST_QWEN_PORT`。不满足条件时不会改用模拟回复。

```sh
unset FERAE_TEST_BROWSER_FIXTURE
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx --test tests/v2/platform-live-browser.mjs
```

## 旧浏览器测试的追溯表

历史基准为提交 `079661574794a3fff9b2910374d75deadf1de40f` 的 `tests/v2/`。第一列列出该目录下全部 24 个平台页面测试。可用下列命令读取原文件，无需保留旧开发分支。表内路径以仓库根为起点，列出业务语义的现行验证入口。有些测试另需专用执行环境、上游归档或可选程序，不会随默认浏览器场景自动运行。

```sh
git show 079661574794a3fff9b2910374d75deadf1de40f:tests/v2/platform-quickstart.e2e.ts
```

| 历史文件 | 保留的业务语义 | 当前验证入口 |
| --- | --- | --- |
| `platform-acceptance-history.e2e.ts` | 另一会话读取项目新内容、笔记变化与最近记录刷新 | `tests/v2/platform-reading-browser.mjs`、`tests/v2/recent-reading.test.ts` |
| `platform-agents.e2e.ts` | 原文与模型范围、工具与技能、并发任务、保护区、提议、审批及恢复 | `tests/v2/platform-live-browser.mjs`、`tests/v2/platform-model-tools.test.ts`、`tests/v2/platform-skill.test.ts`、`tests/v2/platform-review.test.ts`、`tests/v2/platform-orchestration-db.test.ts`、`tests/v2/platform-draft.test.mjs` |
| `platform-catalog-rollback.e2e.ts` | 目录升级差异、旧授权、回滚和已封存版本 | `tests/v2/platform-marketplace-db.test.ts`、`tests/v2/platform-plugin-cli.test.ts`、`tests/v2/platform-catalog-restore.mjs` |
| `platform-catalog.e2e.ts` | 配置与可见性、获准 Python 和 npm 程序的隔离执行 | `tests/v2/platform-quickstart-checks.mjs`、`tests/v2/platform-plugin.test.ts`、`tests/v2/platform-execution-memory.mjs` |
| `platform-cli-studio.e2e.ts` | CLI 初始化、检查、打包，编辑后重开早期版本，移除后保留历史 | `tests/v2/platform-extension-browser.mjs`、`tests/v2/domain-cli.test.ts` |
| `platform-frontend.e2e.ts` | CSV、写作、引用草稿、版本选择、只读权限和待批准时撤权 | `tests/v2/platform-extension-browser.mjs`、`tests/v2/platform-frontend.test.ts`、`tests/domain/platform-isolation.mjs` |
| `platform-goal-draft.e2e.ts` | 并发修改必须核对新的目标和修订 | `tests/v2/platform-quickstart-checks.mjs`、`tests/v2/platform-orchestration-review.test.ts` |
| `platform-marketplace-budget.e2e.ts` | 预算比例、分币舍入、拒绝写入、重开与撤权 | `tests/v2/platform-extension-browser.mjs`、`tests/v2/platform-marketplace-budget.test.ts` |
| `platform-marketplace-identity.e2e.ts` | 精确包路径、同归档内的多个入口、HTTPS 和 Worker 绑定 | `tests/v2/platform-quickstart-checks.mjs`、`tests/v2/platform-marketplace-audit-db.test.ts`、`tests/v2/platform-marketplace-bindings.test.ts` |
| `platform-notes.e2e.ts` | 并发笔记冲突、搜索更新、删除和权限收回 | `tests/v2/platform-reading-browser.mjs`、`tests/v2/research.test.ts` |
| `platform-plan-review.e2e.ts` | 审阅完整计划、取消角色、剩余节点单独批准 | `tests/v2/platform-planner-correction.mjs`、`tests/v2/platform-orchestration-review.test.ts` |
| `platform-program-ui.e2e.ts` | Worker 仅可提交获准程序和固定文件，停用后保留产物 | `tests/v2/platform-program-ui.test.ts`、`tests/v2/platform-program-review.test.ts` |
| `platform-proposal-history.e2e.ts` | 取消后仍可查看已完成提议和精确接受记录 | `tests/v2/platform-proposal-history.test.ts`、`tests/v2/platform-review.test.ts` |
| `platform-quick.e2e.ts` | 无模型的固定 CSV、重复提交、提供方变更 | `tests/v2/platform-quickstart-checks.mjs`、`tests/v2/platform-orchestration-receipts.test.ts`、`tests/v2/platform-provider-revision.test.ts` |
| `platform-quickstart.e2e.ts` | 双会话、EventSource、SDK 游标、报告审批、技能预览和禁用目录 | `tests/v2/platform-quickstart-browser.mjs`、`tests/v2/platform-quickstart-checks.mjs` |
| `platform-reading-books.e2e.ts` | PDF 页码与 EPUB CFI、原件、搜索命中、保存并重读 | `tests/v2/platform-reading-browser.mjs`、`tests/v2/research-parsers.test.ts`、`tests/v2/reading-history.test.ts` |
| `platform-report-review.e2e.ts` | 保留冲突草稿、编辑时保留证据、旧版与运行历史 | `tests/v2/platform-planner-interaction.mjs`、`tests/v2/platform-live-browser.mjs` |
| `platform-scenario.e2e.ts` | 情景计算、仅从已保存假设导出、停用后显式选版制图 | `tests/v2/platform-extension-browser.mjs` |
| `platform-select-roles.e2e.ts` | 强制审查、角色范围、错误计划不得静默执行 | `tests/v2/platform-planner-correction.mjs`、`tests/v2/platform-orchestration.test.ts`、`tests/v2/platform-orchestration-review.test.ts` |
| `platform-session.e2e.ts` | 账号变化废止在途读取、操作和流 | `tests/v2/platform-quickstart-checks.mjs`、`sdk/client/tests/session.test.ts`、`tests/domain/platform-session.test.ts` |
| `platform-settings-session.e2e.ts` | 解密时撤权、凭据锁定、共享和会话切换 | `sdk/client/tests/credentials.test.ts`、`sdk/client/tests/credential-sharing.test.ts`、`sdk/client/tests/browser.test.mjs` |
| `platform-shared-catalog.e2e.ts` | 两个工作台组合制图与报告、授权变化、停用后原版可读 | `tests/v2/platform-extension-browser.mjs`、`tests/domain/platform-writing.test.ts`、`tests/domain/platform-csv.test.ts` |
| `platform-timing.e2e.ts` | 真实调度区间、并发重叠、等待先决任务 | `tests/v2/platform-live-browser.mjs`、`tests/v2/platform-timing.test.ts` |
| `platform-vue.e2e.ts` | Vue 隔离渲染、版本追溯、独立计算 401 个频点并检查全部 SVG 标签 | `tests/v2/platform-extension-browser.mjs`、`examples/vue-rc/filter.test.ts`、`examples/vue-rc/renderer.test.ts` |

旧产品的路由、浏览器前进后退、懒加载重试、布局与键盘交互、输入法处理、PDF 文本层和 EPUB 页面渲染属于原产品客户端。原断言保存在上述提交。当前验收只声明实际覆盖的 API、协议、独立浏览器和插件行为。阅读验收使用仓库合成文档。研究报告示例的固定摘录来自同一提交的 `docs/agent-platform-local-model.md`，见 `tests/v2/platform-study-source.txt`。导入前验证 SHA-256 `f3afabf81af49ec214315f0609c3ec0ed1e810646b6cc8366317193a69cd4ad0`，不依赖历史文档仍在当前工作树。

## 公开版本的核验

原开发线合并记录在发布前核对。公开仓库请运行 `npm run api:check:history` 并按照[贡献指南](../../CONTRIBUTING.md)验证独立客户端。
