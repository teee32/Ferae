# Ferae 平台专项验收

这套验收面向独立客户端开发者和维护者。入口包括[浏览器与 Agent](../../tests/browser/platform-live-browser.mjs)和[插件工作台](../../tests/browser/platform-extension-browser.mjs)。业务调用参考[协作](../frontend/agents.md)、[插件审批](../frontend/extensions.md)、[隔离宿主](../frontend/extension-host.md)和[插件开发](../plugins/README.md)。

## 在本机复现

整套验收使用已编译的后端、客户端、扩展宿主、Vue 示例和 Chromium。根目录、`server/workbench`、`sdk/client`、`sdk/extension-host` 和 `examples/vue-rc` 均按各自的锁文件安装依赖后，执行 `npm run build:server` 和 `npm run client:build`。运行 `npm run test:integration -- --browser` 可一次验证四种 Agent 场景、插件工作台、独立宿主隔离和后端事件命令行。该命令管理自己的临时数据库，结束后自动清理。若默认端口 55463 被占用，可在命令末尾增加 `--db-port 55464` 等空闲端口。

以下步骤用于单独运行和定位问题。使用 Node.js 24、Docker Compose、PostgreSQL/pgvector 和 Chromium，在仓库根目录运行。测试数据库必须是独占的一次性实例。请在没有生产配置的环境中执行，尤其不要让外部的 `DATABASE_URL` 覆盖测试文件。手动管理的测试库默认使用端口 55432。若端口被占用，请用 `FERAE_TEST_DB_PORT` 指定空闲端口，并使用新的测试状态目录。

```sh
npm ci
npm ci --prefix server/workbench
npm ci --prefix sdk/client
npm run build --prefix sdk/client
export FERAE_TEST_PROJECT="ferae-test-platform-$$"
node scripts/test-database.mjs
```

可通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定已安装的 Chromium 完整路径，或先用 `npx playwright install chromium` 安装 Playwright 对应版本。下面的命令使用默认测试状态目录。若设置了 `FERAE_TEST_STATE_DIR`，请把 `--env-file` 指向该目录下的 `.env`。测试入口检查 `NODE_ENV=test`、`FERAE_INTEGRATION_TESTS=1`、回环数据库地址及以 `_test` 或 `_e2e` 结尾的库名，拒绝附加连接参数。每次执行用随机 PostgreSQL schema 和临时资料目录，结束后清理二者。独立 SDK 客户端和 API 分别监听本机不同端口。

```sh
set -e
export FERAE_INTEGRATION_TESTS=1
for scene in graph roles correct append
do
  FERAE_TEST_BROWSER_FIXTURE="$scene" node --env-file=work/database-tests/.env --import tsx --test tests/browser/platform-live-browser.mjs
done
```

| 模式 | 特有断言 |
| --- | --- |
| `graph` | 审阅整张任务图。禁用插件时目录返回 409 且没有写请求。上传合成 PDF 和 EPUB，按检索结果重查原始块、修订、页码或 CFI，重新下载原文件，处理跨会话位置冲突和向前翻回 |
| `roles` | 选择末端角色，验证先决任务自动补齐和无关角色排除 |
| `correct` | 人工取消多选的无关角色，再添加缺失的核对角色。检查原始角色选择记录、执行结果和部分完成状态 |
| `append` | 只补缺失的核对角色，验证成功状态和保留的任务标识 |

四轮都用真实 API、数据库、任务执行器、通行密钥注册与登录、保险箱加密和临时授权。唯一的模型提供方是本机的确定性协议夹具。每轮只允许一次规划请求，核对请求范围、用量账本及执行记录。夹具的回复、计数和耗时不能作为真实推理结果或性能数据。服务根路径应返回 404。测试页面只托管受信的客户端模块，通行密钥由 Chromium 虚拟认证器生成，两个会话分别完成认证。无须导入会话文件、模型密钥或生产账号。

[公开示例模块](../../tests/browser/platform-quickstart-browser.mjs)直接在浏览器中加载。已登录的测试页把 `createFeraeClient({ baseUrl, credentials: 'include' })` 的实例放在 `window.ferae`。业务应用可用自身的客户端实例传递 `baseUrl`。模块中的 `firstRun` 用 HTTP 与原生 EventSource，`reading` 和 `marketplace` 用 `@ferae/client`。核对逻辑见[示例回归](../../tests/browser/platform-quickstart-checks.mjs)，包括完整事件与历史逐项比较、相同操作重放、过时审批、CSV 更新后仍引用原版、换会话后旧请求失效、预览技能不会自动安装，以及成员被移出项目后的访问变化。

可设置 `FERAE_TEST_STUDY_SCREENSHOTS=1`，通过后在 `work/study-*` 写入七张测试视图及摘要。默认技能包由测试本地构建。若要复核原上游技能，可将 `FERAE_TEST_BRAND_ARCHIVE` 指向已审阅的 [Anthropic 技能仓库固定版本](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/brand-guidelines)的本地 ZIP 归档，SHA-256 为 `c1e62c21caa10bc8fdc78b136cb9af9eb08aadc6451955f3cdc2b646fb905cd0`。测试会核对摘要，不自动下载归档。

### 插件工作台

下列命令复用一次性数据库和已构建的客户端。先安装可选宿主及 Vue 示例的锁定依赖。Vue 只用于独立示例。生成的测试页在单独来源加载宿主，插件由沙箱 iframe 中的 Worker 运行。

```sh
npm ci --prefix sdk/extension-host
npm run build --prefix sdk/extension-host
npm ci --prefix examples/vue-rc
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test tests/browser/platform-extension-browser.mjs
node --test tests/domain/platform-isolation.mjs
node --import tsx scripts/platform-ui-kit/build.mjs --verify
```

第一项浏览器验收通过正式上传、暂存、授权、启用和撤权接口驱动五个流程，检查真实的 Worker、HTTP 回执和文件版本。第二项用临时工程安装两个 SDK 包，在 Chromium 里独立检查宿主隔离与协议限制，HTTP 使用合成响应。第三项按[示例包说明](../../scripts/platform-ui-kit/README.md)再次打包 CSV 与写作示例、导入目录并核对归档。正式生成 `ferae-ui-kit.zip` 还要求干净的检出和新的输出目录。

在支持非 root 用户命名空间、Bubblewrap 和 seccomp 的隔离 Linux 测试机上，可另行运行实际离线程序。设置强制标志后，缺少必要隔离能力应当导致失败。不得用普通本机进程替代沙箱。

```sh
FERAE_INTEGRATION_TESTS=1 FERAE_PLUGIN_REQUIRE_SANDBOX=1 node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 tests/plugins/platform-plugin.test.ts tests/plugins/platform-program-ui.test.ts
```

全部测试结束后，若数据库由本次 `scripts/test-database.mjs` 创建且没有其他任务在用，可在同样的测试配置下运行 `node scripts/test-database.mjs --down`。这会删除该测试实例及其卷。自备隔离库按自身生命周期回收。

### 可选的本机模型

真实推理的输入与限制见[本机模型验收](local-models.md)。清除 `FERAE_TEST_BROWSER_FIXTURE` 后，入口要求与当前干净提交匹配的 `npm run build` 服务产物，以及 Linux x86-64 上受信的本地 llama.cpp 发布包和权重。见[运行时校验](../../tests/agents/platform-acceptance-local-runtime.mjs)中固定的大小和 SHA-256。提供 `FERAE_TEST_LLAMA_TAR` 和 `FERAE_TEST_QWEN_GGUF` 或 `FERAE_TEST_QWEN_15_GGUF` 之一。权重文件需属于当前用户、模式为 0400、与临时目录在同一文件系统。使用互不冲突的本地高端口 `FERAE_TEST_READING_PORT` 和 `FERAE_TEST_QWEN_PORT`。不满足条件时不会改用模拟回复。

请按[真实模型浏览器实验](../agent-platform-live-planner.md#运行浏览器实验)配置隔离环境并运行。该命令会分别指定模型端口、权重、临时目录和用于验证的 Chromium。

## 按功能定位测试

下表列出不同层级的验证入口。辅助模块由对应的浏览器场景调用。需要专用执行环境、上游归档或本机模型的验收应另行运行。

| 验证内容 | 测试与辅助模块 |
| --- | --- |
| 另一会话读取项目新内容、笔记变化与最近记录刷新 | `tests/browser/platform-reading-browser.mjs`、`tests/reading/recent-reading.test.ts` |
| 原文与模型范围、工具与技能、并发任务、保护区、提议、审批及恢复 | `tests/browser/platform-live-browser.mjs`、`tests/agents/platform-model-tools.test.ts`、`tests/plugins/platform-skill.test.ts`、`tests/plugins/platform-review.test.ts`、`tests/agents/platform-orchestration-db.test.ts`、`tests/agents/platform-draft.test.mjs` |
| 目录升级差异、旧授权、回滚和已封存版本 | `tests/plugins/platform-marketplace-db.test.ts`、`tests/plugins/platform-plugin-cli.test.ts`、`tests/plugins/platform-catalog-restore.mjs` |
| 配置与可见性、获准 Python 和 npm 程序的隔离执行 | `tests/browser/platform-quickstart-checks.mjs`、`tests/plugins/platform-plugin.test.ts`、`tests/execution/platform-execution-memory.mjs` |
| CLI 初始化、检查、打包，编辑后重开早期版本，移除后保留历史 | `tests/browser/platform-extension-browser.mjs`、`tests/plugins/domain-cli.test.ts` |
| CSV、写作、引用草稿、版本选择、只读权限和待批准时撤权 | `tests/browser/platform-extension-browser.mjs`、`tests/plugins/platform-frontend.test.ts`、`tests/domain/platform-isolation.mjs` |
| 并发修改必须核对新的目标和修订 | `tests/browser/platform-quickstart-checks.mjs`、`tests/agents/platform-orchestration-review.test.ts` |
| 预算比例、分币舍入、拒绝写入、重开与撤权 | `tests/browser/platform-extension-browser.mjs`、`tests/plugins/platform-marketplace-budget.test.ts` |
| 精确包路径、同归档内的多个入口、HTTPS 和 Worker 绑定 | `tests/browser/platform-quickstart-checks.mjs`、`tests/plugins/platform-marketplace-audit-db.test.ts`、`tests/plugins/platform-marketplace-bindings.test.ts` |
| 并发笔记冲突、搜索更新、删除和权限收回 | `tests/browser/platform-reading-browser.mjs`、`tests/research/research.test.ts` |
| 审阅完整计划、取消角色、剩余节点单独批准 | `tests/agents/platform-planner-correction.mjs`、`tests/agents/platform-orchestration-review.test.ts` |
| Worker 仅可提交获准程序和固定文件，停用后保留产物 | `tests/plugins/platform-program-ui.test.ts`、`tests/plugins/platform-program-review.test.ts` |
| 取消后仍可查看已完成提议和精确接受记录 | `tests/agents/platform-proposal-history.test.ts`、`tests/plugins/platform-review.test.ts` |
| 无模型的固定 CSV、重复提交、提供方变更 | `tests/browser/platform-quickstart-checks.mjs`、`tests/agents/platform-orchestration-receipts.test.ts`、`tests/agents/platform-provider-revision.test.ts` |
| 双会话、EventSource、SDK 游标、报告审批、技能预览和禁用目录 | `tests/browser/platform-quickstart-browser.mjs`、`tests/browser/platform-quickstart-checks.mjs` |
| PDF 页码与 EPUB CFI、原件、搜索命中、保存并重读 | `tests/browser/platform-reading-browser.mjs`、`tests/research/research-parsers.test.ts`、`tests/reading/reading-history.test.ts` |
| 保留冲突草稿、编辑时保留证据、旧版与运行历史 | `tests/agents/platform-planner-interaction.mjs`、`tests/browser/platform-live-browser.mjs` |
| 情景计算、仅从已保存假设导出、停用后显式选版制图 | `tests/browser/platform-extension-browser.mjs` |
| 强制审查、角色范围、错误计划不得静默执行 | `tests/agents/platform-planner-correction.mjs`、`tests/agents/platform-orchestration.test.ts`、`tests/agents/platform-orchestration-review.test.ts` |
| 账号变化废止在途读取、操作和流 | `tests/browser/platform-quickstart-checks.mjs`、`sdk/client/tests/session.test.ts`、`tests/domain/platform-session.test.ts` |
| 解密时撤权、凭据锁定、共享和会话切换 | `sdk/client/tests/credentials.test.ts`、`sdk/client/tests/credential-sharing.test.ts`、`sdk/client/tests/browser.test.mjs` |
| 两个工作台组合制图与报告、授权变化、停用后原版可读 | `tests/browser/platform-extension-browser.mjs`、`tests/domain/platform-writing.test.ts`、`tests/domain/platform-csv.test.ts` |
| 真实调度区间、并发重叠、等待先决任务 | `tests/browser/platform-live-browser.mjs`、`tests/agents/platform-timing.test.ts` |
| Vue 隔离渲染、版本追溯、独立计算 401 个频点并检查全部 SVG 标签 | `tests/browser/platform-extension-browser.mjs`、`examples/vue-rc/filter.test.ts`、`examples/vue-rc/renderer.test.ts` |

阅读场景使用仓库内合成的 PDF 和 EPUB。研究报告示例使用[冻结的模型实验摘录](../../tests/browser/platform-study-source.txt)。[导入器](../../tests/browser/platform-study-data.mjs)会补齐章节末的空行，校验摘录摘要，并从表格提取四次调用的耗时。测试不依赖外部文档或仓库历史。

浏览器场景覆盖接口、协议、独立测试页与隔离插件。应用自己的路由、前进后退、输入法、键盘焦点、布局、PDF 文本层和 EPUB 渲染需在实际客户端验证。

## 测量当前服务启动时间

复用上述独立测试库，在同一终端运行[启动测量脚本](../../scripts/measure-agent-platform.mjs)。先用 `npm run build:server` 生成服务端产物，验证含原生处理器的正式构建时使用 `npm run build`。脚本校验构建身份，并为每种插件状态各预热一次，之后交替顺序取样。环境变量 `FERAE_AGENT_SAMPLES` 可设为 1 至 100。记录构建、机器配置、失败次数和原始样本。

```sh
FERAE_AGENT_SAMPLES=20 node --env-file=work/database-tests/.env --import tsx scripts/measure-agent-platform.mjs --startup-only
```

输出中的 `startup_off` 和 `startup_on` 分别对应关闭和开启插件。`ready_ms` 只描述服务进程就绪时间，浏览器导航需由客户端另行测量。

## 如何理解历史计时

2026-12-27 的一组观测使用 Node.js 24.22.1、PostgreSQL 17.12、pgvector 0.8.0 和 Chromium 158.0.8127.18。测试机为 Xeon Platinum 8573C，浏览器视口为 1440 × 960，文档为 18,913 字节。每种开关状态分别测 20 次，浏览器操作另有两次预热。表内为同一构建的 P50 / P95，单位为毫秒。

| 指标 | 关闭插件 | 开启插件 |
| --- | ---: | ---: |
| 服务启动至就绪 | 1,790.442 / 2,177.353 | 1,814.883 / 2,621.289 |
| 阅读页导航 | 1,270.45 / 1,408.16 | 1,580.98 / 1,909.48 |
| 单任务搜索 | 179.03 / 297.45 | 219.20 / 373.80 |

较早的独立构建也各采样 20 次，阅读页导航分别为 1,369.38 / 1,531.68 和 1,274.31 / 1,548.26 ms。两轮的 P50 变化方向不同。另一次入口资源对比中，初始脚本从 35 个降至 30 个，gzip 级别 6 下的合计从 333,032 字节降至 302,269 字节，入口加载的 Agent 客户端脚本从 1 个降至 0 个。

这些数字反映当时的整页加载、执行环境和构建方式。不能从两次观测推断插件开关的固定成本，也不能拿独立测试页的通过结果代替应用性能测量。接入时应分别测量服务启动、初次阅读和首次打开插件，并确认普通阅读是否提前加载了可选功能。
