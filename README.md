# Ferae

Ferae 是可自托管的知识管理、阅读研究和 AI 协作后端。团队可以在一套服务上构建阅读器、研究应用、管理控制台、科研工具和外部 Agent。部署在自己的 Linux 主机即可使用，无需官方账号、指定域名或云端模型。

这个仓库交付 HTTP API、持久任务与执行服务、数据迁移、公共 SDK、扩展协议、示例和部署工具。主服务只提供 API。`/` 不托管产品页面，管理操作也使用公开接口。阅读器、管理页和其他应用可以独立选择框架、仓库和发行周期。[客户端与服务的分工](docs/architecture/client-handoff.md)说明哪些数据可以缓存、何时复核权限和怎样处理版本冲突。

## 选一条开始路径

| 你的目标 | 第一站 | 下一步 |
| --- | --- | --- |
| 写一个客户端 | [从注册到第一份报告](docs/frontend/quick-start.md) | [前端指南](docs/frontend/README.md) · [给 AI 开发者的交接说明](docs/frontend/AI-INTEGRATION.md) |
| 找某项接口 | [按业务查操作](docs/api/operations.md) | [字段](docs/api/fields.md) · [请求](docs/api/requests.md) · [错误码](docs/api/error-codes.md) · [OpenAPI](docs/openapi.json) |
| 接入长期记忆 | [偏好、任务经验和临时会话](docs/frontend/memory.md) · [现有应用的变化](docs/frontend/memory-changes.md) | [架构与权限](docs/architecture/memory.md) · [容量实测](docs/architecture/memory-performance.md) · [本地模型](docs/architecture/memory-models.md) · [验收复现](docs/architecture/memory-verification.md) |
| 修改后端 | [开发与调试](docs/backend-developer-guide.md) | [模块和验证清单](docs/features.md) · [贡献指南](CONTRIBUTING.md) |
| 接入工具或 Agent | [插件开发](docs/plugins/README.md) · [外部 Agent](docs/external-agents.md) | [Domain SDK](docs/domain-sdk.md) · [多 Agent](docs/multi-agent-orchestration.md) · [Workflow](docs/frontend/workflows.md) |
| 部署或升级 | [Linux 部署](docs/deployment.md) | [旧库升级](docs/migration/database.md) · [配置改名](docs/migration/branding.md) · [备份和恢复](docs/migration/backup.md) |
| 升级或发布 | [前端 1.0.1 升级说明](docs/frontend/upgrade-1.0.1.md) | [版本与发行](docs/release.md) · [兼容规则](docs/frontend/compatibility.md) · [性能对照](docs/architecture/performance.md) |

## 本地试用

在 Linux 上准备当前 Node.js 24 LTS、npm 和支持 Compose v2 的 Docker。只跑后端时，在仓库根目录执行以下命令。

```sh
npm ci
npm run sandbox
```

第二个终端可直接检查数据库连通性、实例初始化状态和接口版本。

```sh
curl -fsS http://localhost:4333/health
curl -fsS http://localhost:4333/api/v1/system/status
curl -fsS http://localhost:4333/api/v1/system/capabilities
```

健康时第一条返回 `{"status":"ok"}`。沙盒创建独立临时数据库，终端显示首位所有者注册凭据的文件位置。按 Ctrl+C 停止会丢弃这套试用数据。请勿在其中存放正式资料。

想在浏览器走完整条路径，先停止上一实例，再运行以下命令。

```sh
npm ci --prefix sdk/client
npm run build --prefix sdk/client
npm run sandbox -- --example --fixture
```

用支持 Passkey 的浏览器打开 [localhost:4334](http://localhost:4334)。示例在单独进程运行，使用打包后的 SDK。`--fixture` 仅为本地演练提供确定性的模型协议响应。去掉它可单独验证登录、文件和研究流程。[真实本地模型记录](docs/architecture/local-models.md)列出了实际推理结果和失败案例。

## 从独立应用连接

取得[客户端开发包](docs/sdk/README.md)，在应用目录执行 `npm install /path/to/ferae-client-1.0.1.tgz`。浏览器可以用下面的代码检测同源实例。其他语言可直接使用 [HTTP 契约](docs/api/README.md)。

```ts
import { createFeraeClient } from '@ferae/client'

const client = createFeraeClient()
const info = await client.capabilities()
const { user } = await client.auth.me()
console.log(info.product, info.version, user ? '已登录' : '访客')
```

联调时若应用在 `http://localhost:4334`，沙盒在 `http://localhost:4333`，构造参数使用 `{ baseUrl: 'http://localhost:4333', credentials: 'include' }`。正式站点优先通过同一入口代理 `/api/v1`。其他来源需在服务端明确允许并满足 WebAuthn、Cookie 和同站要求。登录、账号切换、CSRF 和断线处理见[认证](docs/frontend/authentication.md)与[事件](docs/frontend/events-and-streaming.md)。

SDK 压缩包由检出构建，项目没有向公共注册表发布包。维护者可以用以下命令生成包含契约、指南、示例和两份 SDK 的新目录，供另一团队直接消费。

```sh
npm ci --prefix sdk/client
npm ci --prefix sdk/extension-host
npm run client:build
npm run client:kit -- ../ferae-client-kit
```

## 可以构建什么

- **共享知识库**支持工作区、项目、角色、资料修订、多文件分片续传、笔记与协作。个人阅读位置、标注和对话保留各自的可见范围。
- **阅读研究**从 PDF、EPUB、Markdown 等输入生成带定位的原文块，提供结构、全文与语义检索、分析和引用。模型结果与原始证据分开保存。见[上传能力](docs/frontend/uploads.md)、[定位](docs/frontend/reading.md)与[研究](docs/frontend/research.md)。
- **模型与对话**支持个人和工作区配置、客户端保险箱、显式临时或长期执行授权。Passkey 登录与解锁保险箱相互独立。见[凭据边界](docs/frontend/vault-and-credentials.md)。
- **Agent、工作流与计算**支持受控工具调用、图审核、具体运行审批、外部执行、编辑保护、不可变产物与溯源。可接入[独立 Linux 执行环境](docs/agent-linux.md)、[原生编辑器](docs/sdk/native-cli.md)和[科研应用](docs/science.md)。单独运行的 [Workbench](docs/agent-workbench.md) 有自己的[契约](workbench/openapi.json)。

**长期记忆默认关闭。** 用户开启后，已有问答、研究线程和适用的单节点 Agent 会在授权范围内使用已确认的偏好。高级客户端可增加候选审核、临时模式、经验复用与逐项遗忘。跨项目、后台整理、与团队分享、允许哪些模型接收各自有明确的开关或操作。识别可选能力请看 [SDK 接入与降级](docs/frontend/memory-changes.md)。

## 部署与升级

新建本机持久实例可使用下面的命令。需要干净的 Git 检出、Docker Compose v2 和 Node.js 24，容器构建已包含后端工具链。

```sh
node scripts/init-deploy.mjs --origin http://localhost:3000
export FERAE_REVISION="$(git rev-parse HEAD)"
docker compose up -d --build --wait
curl -fsS http://localhost:3000/health
```

初次注册使用私有文件 `deploy/secrets/bootstrap_token`。生产部署先确定稳定的 HTTPS 地址与 RP ID。旧实例保留原 Compose 项目、卷、密钥、RP ID 和数据目录。先[备份并试恢复](docs/migration/backup.md)，按[升级检查表](docs/migration/database.md)切换版本。不要在生产库运行测试。

## 开发与验证

正式自托管构建在 Linux x64 验证，使用 [Rust 工具链](rust-toolchain.toml)和 Node.js 24。无需安装浏览器、产品前端或桌面运行时。只调试 TypeScript 时可用 `npm run dev:server` 配合[开发环境](docs/backend-developer-guide.md)。

```sh
npm ci
npm ci --prefix server/workbench
npm ci --prefix sdk/client
npm ci --prefix sdk/extension-host
npm ci --prefix examples/vue-rc
npm run typecheck
npm run typecheck:domain
npm run lint
npm test
npm run api:verify
npm run build
npm run release:verify
```

无 Docker 的 Linux 环境可使用 [独立运行包](deploy/runtime.md)。完成构建后用 `node scripts/pack-runtime.mjs ../ferae-linux.tar.gz` 生成新归档，或从同平台 CI 的 `ferae-linux-x64` 产物取得。运行主服务不需要完整检出。

`npm run test:integration` 使用隔离的 PostgreSQL/pgvector。浏览器、原生工具链、备份、可选模型和完整 CI 的要求见[贡献指南](CONTRIBUTING.md)。

排错时先检查 `/health`、`/api/v1/system/capabilities` 和 `docker compose ps`。`/` 返回 404 是预期行为。登录失败优先核对浏览器地址、转发的协议与 RP ID。任务等待授权时核对所选的提供商修订和实际执行进程。[客户端错误处理](docs/frontend/errors.md) · [部署排查](docs/deployment.md) · [全部文档](docs/README.md)
