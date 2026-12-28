# 参与 Ferae 开发

[开发指南](docs/backend-developer-guide.md) · [公开接口](docs/api/README.md) · [前端接入](docs/frontend/README.md) · [模块与测试](docs/features.md) · [CI](.github/workflows/ci.yml)

## 选择工作范围

- 改主服务时，先找到对应路由、权限函数、事务和契约。改行为之前编写一条能失败的测试。需要权限的场景至少加入一个不可见用户或撤权反例。
- 改 SDK 时，独立安装构建并用压缩包在空目录复验。外部调用方看不到服务源码、测试夹具、开发数据库或产品页面。
- 改文档时，跟随真实 HTTP 请求走一遍。公开域名、凭据和路径用示例值。说明收到拒绝、冲突、超时或流中断后如何恢复。
- 涉及持久数据时新增编号迁移和升级样本。在旧状态、迁移中断后重启、迁移完成后二次启动与备份还原四个阶段核对数据。禁止修改已发布的迁移文件。

## 准备检出

自托管主验证环境为 Linux x64。`npm run build` 的原生构建脚本识别 Linux x64、macOS ARM64 与 Windows x64，后两者的 CI 覆盖原生组件。Dockerfile 独立编译 Rust 阶段。Linux ARM64 尚未做发行验证。

使用 Node.js 24 LTS、npm、Git、Python 3、Cargo 和 [rust-toolchain.toml](rust-toolchain.toml) 指定的工具链。完整历史验证使用源提交对象。浅克隆可先执行 `git fetch --unshallow --tags`。独立应用不需要 Git 历史。

```sh
npm ci
npm ci --prefix server/workbench
npm ci --prefix sdk/client
npm ci --prefix sdk/extension-host
npm ci --prefix examples/vue-rc
```

只调试主服务执行第一行即可。`npm run sandbox` 开启临时 API。`npm run dev:server` 用自己的开发配置启动带监视的进程，见[本地调试](docs/backend-developer-guide.md)。不要在配置过正式库的 shell 中运行测试。`work/`、`data/`、日志、令牌、测试会话和备份都留在 Git 之外。

## 提交前

```sh
npm run versions:check
npm run migrations:check
npm run check:boundaries
npm run typecheck
npm run typecheck:domain
npm run lint
npm test
npm run test:sdk
npm run docs:check
npm run check:rust
npm run test:rust
npm run build:rust
npm run build
npm run release:verify
git diff --check
```

Linux 完整构建后运行 `bash scripts/test-runtime-package.sh "$(mktemp -d)/ferae-linux-x64.tar.gz"`。该命令核对不同 umask 下的归档摘要，检查拒绝覆盖旧文件、独立生产依赖安装、匿名能力与缺失路径。它只验证无数据库的发现入口，完整服务仍须在隔离库验证。

`npm test` 串行执行 `test:server`、`test:domain`、`test:workbench` 和 `test:tooling`。默认测试中的可选场景按资源条件跳过。请记录实际运行数量与跳过原因。主服务构建不需要 SDK、示例、Playwright。发行校验使用[清单逻辑](scripts/release.mjs)比对实际产物。

### 修改 API 或客户端

先按[架构维护规范](docs/architecture/maintenance.md)确定是否需要调整公共行为，再依照[公共 API 设计规范](docs/api/README.md)核对既有客户端、能力发现和迁移路径。版本决策与构建摘要分开记录。

1. 同时更新实现、权限检查、请求与响应 schema。事件还需更新事件定义、游标和断线恢复说明。新增路径要明确宿主、登录要求、失败返回、重试规则和请求标识。
2. 执行 `npm run workbench:api` 和 `npm run api:generate`。主服务生成命令包含 `node scripts/domain-types.mjs` 和接口参考。核对 `docs/openapi.json`、`docs/api/`、`workbench/`、SDK 的生成类型。只改生成文件会在下一次生成时丢失。
3. 执行 `npm run api:check` 和 `npm run api:check:history`。后者从[固定提交清单](docs/api/baselines.json)读取主服务与 Workbench 历史契约。可通过 `FERAE_API_BASE_SHA` 补验当前变更的基线。已有客户端可观察的破坏性变化必须给出迁移路径与版本策略，禁止任意更新历史基准来消除报错。
4. 执行 `npm run client:build`。发布包内容发生变化时，用 `npm run consumer:lock` 更新独立客户端的锁文件，核对 `examples/acceptance/package-lock.json` 和 `examples/memory-notebook/package-lock.json` 的变化，并重跑下面的独立消费验证。提交实现、生成物和测试后，`npm run api:verify` 会重新生成并对照 HEAD。
5. 执行 `npm run client:kit -- ../ferae-client-kit`，目标应为不存在的新目录。用 `(cd ../ferae-client-kit && sha256sum -c SHA256SUMS)` 核对，再从里面取 SDK、契约和示例。纯脚本示例也可单独执行 `node examples/export.mjs ../ferae-examples`。

`client:kit`、`consumer:lock` 和仓内示例共用[打包脚本](scripts/pack-client.mjs)。它将 npm 选择的公开文件复制到私有暂存目录，统一可执行文件与普通文件权限后再打包。这样 `umask 0077` 与 `0022` 的检出可以共享同一 tarball 摘要。保留 `npm ci` 的完整性检查。

### 真实数据库和浏览器

`npm run test:integration` 为每次运行创建独立的 Compose 项目、随机凭据、数据目录和临时 PostgreSQL/pgvector，默认绑定 `127.0.0.1:55463`。需要 Docker Compose v2。端口冲突时附加 `-- --db-port 55464`。浏览器组另开一轮。Node 和容器基础镜像请查看 [CI 环境准备](.github/actions/prepare/action.yml)。

```sh
npm run test:integration
npx --no-install playwright install chromium
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$(node -p "require('playwright').chromium.executablePath()")"
npm run client:build
npm run test:sandbox -- --release
npm run test:browser-examples -- --release
npm run test:consumer -- --release
npm run test:consumer:previous -- --release
npm run test:consumer:memory -- --release
npm run test:integration -- --browser
```

先完成 `npm run build` 才能验证 `--release`。Linux 新机器需要浏览器系统库，CI 使用 `playwright install --with-deps chromium`。`--browser` 还会跑插件页面、真实 SSE 恢复和平台隔离。`--browser --editors` 增加外部 Vim 和 JupyterLab 浏览器往返，按[原生编辑器要求](docs/native-editor.md)准备。浏览器自动化使用一次性虚拟认证器。协议夹具的回答只能说明传输、权限与校验路径工作，真实推理另见[本机模型](docs/architecture/local-models.md)。

在 Linux 的临时测试库中运行 `npm run test:integration -- --document-tools`，可检查真实 DOCX 派生 PDF、原件不变、纯图片 OCR、词框和跨用户权限。需要可运行的 bubblewrap、LibreOffice Writer、Tesseract 英语包、Poppler 和拉丁字体。可与 `--full` 同时启用，见[文档工具复验](docs/document-tools.md#用真实文件复验)。

### 长期记忆和调用上下文

涉及记忆、研究线程、Agent 传递、模型目的地或后台回执时，参考[依赖和撤权规则](docs/architecture/memory.md)。在有本机 PostgreSQL 17 工具、pgvector 与 pg_trgm 的非 root 环境，`npm run test:memory` 创建临时集群并实际升级旧库、重启和恢复。`npm run build` 后可执行 `npm run test:memory -- --release` 验收编译产物。测试期间不要并行重建输出目录。数据库集成套件还覆盖 `tests/memory/memory-*.test.*`，协议夹具与[真实模型效果](docs/architecture/memory-models.md)分开记录。

### 执行、升级与发行

完整 Linux 组需要 PostgreSQL 17 客户端、Poppler、util-linux、bubblewrap、可用的非特权用户命名空间、ngspice、完整 Vim、OpenSSH、本地 Python 虚拟环境支持和 Docker。可以在测试机设置 `FERAE_DOMAIN_NGSPICE_ROOT` 指向自有安装前缀。下列命令在仓库根目录执行，先准备上文的发行构建。

```sh
docker build -t ferae-linux:local execution
bash scripts/test-release-upgrade.sh
```

上面的脚本从本仓已发布基线构建原版处理器，并用 `--full --document-tools` 验证实际升级。完整组加上实际 pg_dump/pg_restore、平台迁移、Linux 执行、SSH、领域程序、原生处理器和沙箱测试。可另加 `--published-pdfs` 指向已检查的[公开样本](docs/provenance.md)，或按[外部 Agent 说明](docs/external-agents.md)配置对应客户端后加 `--codex`。测试只使用专属本地环境。不要在没有验证隔离条件时替换成未受限执行。

```sh
node scripts/check-compose.mjs
docker build --build-arg FERAE_REVISION="$(git rev-parse HEAD)" -t ferae:local .
docker build -t ferae-compiler:local deploy/compiler
docker build -t ferae-backup:local deploy/backup
node scripts/test-compiler.mjs
node scripts/test-backup-restore.mjs --worker
```

备份验证自行创建临时项目，启动真实服务、任务 Worker、离线编译器和自动备份服务。生产升级、回退与密钥管理请按[专门的恢复手册](docs/migration/backup.md)操作。需要完整交接复验时可用 `bash scripts/verify-handoff.sh`，前提为上述工具已安装且生成契约与 HEAD 一致。

### 代理与独立站点

修改反向代理、Cookie、静态文件或事件时，先执行 `node scripts/check-compose.mjs`，再用 `CADDY=/path/to/caddy node scripts/test-client-proxy.mjs` 校验三种配置。脚本运行真实 Caddy 与本机回环测试上游，覆盖来源、请求头、文件、缓存、SSE 断连和错误处理。仅代理路由参与 HTTP 往返，真实证书和 TLS 仍需在部署主机验收。

## 版本和发行内容

产品版本、协议兼容、独立发布核对见[发行指南](docs/release.md)。添加服务测试时选用对应业务目录和 `*.test.ts` 或 `*.test.mjs` 文件名。通过 `node scripts/test-suite.mjs server --list` 核对发现结果。Domain 和 Workbench 使用各自的同名套件。数据库迁移走[新建和登记流程](docs/migration/database.md)。

先暂存经过审查的改动。新增、删除、移动文件后执行 `npm run release:files`，检查生成的 `release/files.txt` 并暂存它，再执行 `npm run release:check`。单纯修改已有文件无需更新路径清单。

## 提交范围

提交说明写清可见行为、数据与权限影响、验证环境、结果及剩余限制。变更处理器还应给出同样本、同资源、同并发下的 TypeScript 与 Rust 实测，并核对 SourceBlock、Locator、源指纹和旧任务计划。请将大样本放在工作区外或忽略目录，只提交生成方式、摘要和适量数据。外部报告只保留脱敏的可复现步骤。
