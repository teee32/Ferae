# Ferae 项目约定

本仓交付可自托管的 Ferae 后端、独立 HTTP 契约、客户端 SDK、示例及部署工具。主要入口为 [README](README.md)、[后端开发指南](docs/backend-developer-guide.md)、[客户端指南](docs/frontend/README.md)和[功能整合清单](docs/main-integration.md)。产品前端、桌面打包、DNS 和公共软件包发布独立于本仓。需要研究旧 UI 时按[交接索引](docs/architecture/client-handoff.md)读取指定提交，当前构建不得依赖历史分支、私有目录或额外前端仓库。

## 模块边界

- `server/` 为 Node.js 24、TypeScript ESM、Fastify 和 PostgreSQL/pgvector。`app.ts` 注册路由，`index.ts` 负责迁移、运行时与关闭。`server/workbench/` 是独立的本地 HTTP 服务，单独维护依赖和契约。
- `server/auth.ts`、`access.ts`、`client-origins.ts` 管理 WebAuthn、会话和访问范围。`credentials/` 处理加密保险箱、提供商修订与执行授权。
- `server/research/` 管理源文件解析、结构、检索、对话、持久作业和工作流。`server/knowledge/`、`constraints/`、`runs/`、`platform/`、`execution/`、`external/`、`plugins/` 和 `tools/` 分别负责项目知识、约束、运行与版本、Agent 协作、隔离执行、外部委派和扩展。
- `sdk/client/` 与 `sdk/extension-host/` 可独立构建，应用只能依赖公开协议。`domain-sdk/`、`workbench/` 和 `examples/` 提供适配器、工具和演示。不要把服务内部文件编进客户端包，或从客户端源码反向导入后端。
- `crates/` 提供可替换的原生处理器。`deploy/` 管理隔离服务与部署配置，`execution/` 提供 Linux 工作负载代码。应用和任务 Worker 都不得访问 Docker socket。

## 不变量

1. 主业务入口位于 `/api/v1`。能力发现只提供可公开或当前主体可见的信息。权限必须由具体操作再次检查。同步更新实现、请求与响应 schema、事件、SDK、示例和中英文标识说明。保留已有路径、错误码与数据语义。生成文件由脚本写入。
2. 浏览器客户端执行显式 Origin、CSRF、会话变更和 WebAuthn 校验。不要放宽跨域或添加测试认证路由。管理员无权自动读取个人资料、解锁保险箱。账号恢复不能推导原保险箱密钥，PRF 结果仅留在客户端。
3. Strict 仅客户端，Temporary 仅授权进程内存，Full 是明确授权的加密可用副本，可撤销且不强制过期或配额。密钥不得出现在普通 API、日志、任务载荷、示例、前端配置或 localStorage。保留现有加密上下文、Cookie、RP ID、卷、数据库与旧环境变量兼容。
4. 每次读取、索引检索、模型发送、中间结果持久化和对外发布都核对主体、项目、文件及相关授权。文档修订不可变。保留 SourceBlock ID、Locator、源指纹和原始证据。增强索引仅发布至仍匹配的源，生成内容与原文分开，逐条核验引用。不得虚构模型返回。
5. 位置记录最新位置，保留旧版数据、乐观并发、删除标记和幂等请求语义。新建编号 SQL 迁移，禁止改写已发布迁移。不要重建已有库来绕过迁移。对原始部署升级和二次启动做真实验证。
6. 普通任务、Agent 任务和外部执行有各自的领取、权限和结算流程。固定输入、处理计划、工具、环境与提供商修订。图审核不授予程序执行权。锁等待后按数据库时钟检查租约和授权，撤权或取消时阻止迟到结果。对未知非幂等结果保留回执并禁止盲目重发。停止请求与真正停止分开确认。
7. 修改处理路径要对相同数据、并发和资源预算下的 TypeScript 与 Rust 实现做正确性及性能对照。已入队作业继续使用原方案。记录环境、样本量、原始结构一致性和决策依据，见[性能说明](docs/architecture/performance.md)。

## 开发与验证

使用当前 Node.js 24 LTS、npm、锁定的 Rust 1.91.1 工具链。分别在根、`server/workbench`、`sdk/client`、`sdk/extension-host` 执行 `npm ci`，插件示例另有锁文件。只运行基本后端无需安装客户端。

- 类型、边界和单元测试使用 `npm run typecheck`、`npm run typecheck:domain`、`npm run lint`、`npm run check:boundaries`、`npm test`。
- 主契约或 Workbench 有改动时，执行 `npm run workbench:api` 与 `npm run api:generate`，核对并提交所有相关变更。`npm run api:verify` 与 HEAD 比对，`npm run api:check:history` 使用完整的公开历史和首次公开提交，`npm run docs:check` 检查指南。SDK 包有变化时同步消费锁，见[贡献指南](CONTRIBUTING.md)。
- 发行使用 `npm run build` 和 `npm run release:verify`。`npm run build:server` 仅做 TypeScript 开发构建。Rust 运行 `npm run check:rust`、`npm run test:rust`、`npm run build:rust`。
- 用 `npm run test:integration` 创建一次性 PostgreSQL/pgvector 实例。按改动补跑完整、浏览器、消费者、插件、编译器和恢复测试。真实外部环境、协议夹具、条件跳过与失败分开记录。禁止把测试、压测或恢复命令指向正式数据。
- 先读[部署](docs/deployment.md)与[备份](docs/migration/backup.md)再操作实例。`.env`、数据、临时工作、浏览器状态、凭据与备份不得入库。保护用户未提交的改动，保持发行身份与实际检出一致。
