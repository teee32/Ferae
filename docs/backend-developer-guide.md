# Ferae 后端开发指南

从一个独立的 Linux 检出开始。日常开发只需要主服务、一个 PostgreSQL 17/pgvector 实例和文件目录。主程序不会寻找产品前端的构建目录。需要测试浏览器、原生程序或插件时再安装对应依赖。

[项目入口](../README.md) · [贡献和完整测试](../CONTRIBUTING.md) · [接口目录](api/README.md) · [部署](deployment.md) · [模块清单](features.md)

## 第一次跑通

使用当前 Node.js 24 LTS 和 npm。最快的方法是执行 `npm ci` 和 `npm run sandbox`，默认地址为 `http://localhost:4333`。沙盒使用 Docker Compose v2 创建临时数据库，Ctrl+C 时清理。希望调试多个进程、保留断点和重启状态时，按下面的步骤运行。请使用没有继承正式配置的独立终端。

```sh
npm ci
node scripts/test-database.mjs
node --env-file=work/database-tests/.env --watch --import tsx server/index.ts
```

脚本按测试状态目录生成独立的 Compose 项目，忽略继承的 `COMPOSE_PROJECT_NAME`。同机并行调试时，启动前另设 `FERAE_TEST_STATE_DIR`、`FERAE_TEST_DB_PORT`、`FERAE_TEST_APP_PORT`，把下文的环境文件和访问地址改成对应值。启动和清理应使用同一状态目录。此前手工创建的 `ferae-tests` 项目请先确认所有使用者已退出，再从原检出关闭。新脚本不会接管它。

这里的开发数据库端口为 `55432`，HTTP 端口为 `4317`。`work/database-tests/.env` 在首次创建时写入临时凭据和连接地址。已有文件会被复用。切勿粘贴其内容到日志、工单或版本库。另开终端检查下列响应。

```sh
api=http://localhost:4317
curl -fsS "$api/health"
curl -fsS "$api/api/v1/system/status"
curl -fsS "$api/api/v1/system/capabilities"
curl -fsS "$api/api/v1/auth/me"
curl -i -H 'Accept: text/html' "$api/"
```

第一条检查数据库并返回 `{"status":"ok"}`。状态接口说明是否完成首次注册。能力接口列出产品、版本、文件限制、可用模块和契约路径。未登录会话的 `user` 为空。最后一条得到 JSON 404。要创建账号和写入数据，请使用[独立浏览器示例](frontend/quick-start.md)。开发调试结束先停应用，再执行 `node scripts/test-database.mjs --down`。这个步骤销毁临时数据库，工作目录不是备份。

已有自己的开发库时设置 `DATABASE_URL`、`DATA_DIR`、`HOST=127.0.0.1`、`PORT`、`PUBLIC_ORIGIN` 和 `WEBAUTHN_RP_ID`，然后 `npm run dev:server`。开发入口显式启用开发默认值。开发主密钥生成后保存在该数据目录，再次启动要复用。`npm start` 运行编译后的主服务，未设置 `NODE_ENV` 时采用生产校验。不要用开发模式绕过生产配置检查。

## 一次请求怎样到达数据

1. [启动入口](../server/index.ts)先调用 [migrate](../server/db.ts)，然后装配工具目录与执行器。API 进程与 Worker 必须看到一致的版本绑定。主进程接收 SIGTERM 时依次结束研究轮询、HTTP 及其后台服务、原生处理器和数据库连接。
2. [Fastify 应用](../server/app.ts)注册日志脱敏、请求限额、Cookie、Origin、CSRF、隐私缓存策略、schema 与路由。`GET /health` 无需会话。`/api/v1/openapi.json` 需要会话，离线契约位于 [docs/openapi.json](openapi.json)。
3. [身份](../server/auth.ts)确认用户，业务层用 [access](../server/access.ts) 解析工作区、项目、成员与文档权限。客户端的能力快照是操作提示。真正读写、恢复、重试、发布都要检查当前权限。跨源来源由 [client-origins](../server/client-origins.ts) 精确匹配。
4. 写入事务由 [db.ts](../server/db.ts) 管理。持锁过程中复用同一 `PoolClient`。请勿在等待模型、用户确认、SSH 或大文件传输时保持事务。跨请求工作使用持久作业、租约、尝试记录和幂等键。
5. 普通 JSON 错误为 `{ error: { code, message } }`。流可能在发送完 HTTP 响应头后才失败，必须按[事件契约](frontend/events-and-streaming.md)处理终态、权限变化、重连与截断。

举例来说，提交 `POST /api/v1/jobs` 会由[研究路由](../server/routes/research.ts)校验范围，[enqueue](../server/research/enqueue.ts)固定输入、工具或模型修订与处理计划。新建和重试在相同项目锁下复核权限。[作业存储](../server/research/jobs.ts)领取可执行或租约超时的任务，[Worker](../server/research/worker.ts)运行并定期续租。分析结果落库前再次检查租约、原文指纹和实际执行授权。新建的个人分析可能仅对请求者可见。UI 可用作业详情与 SSE 获取结果。

## 找到正确的改动位置

| 任务 | 实现 | 需要保留的行为 |
| --- | --- | --- |
| 账号、邀请、会话、恢复 | [auth](../server/auth.ts)、[recovery](../server/recovery.ts)、[credentials](../server/credentials/) | 用户验证与保险箱解密分开，恢复账号不恢复密钥 |
| 项目、文件、阅读与上传 | [library](../server/routes/library.ts)、[reading](../server/reading/)、[uploads](../server/uploads/)、[imports](../server/imports/) | 文档和修订分开，权限、当前阅读位置、版本冲突及删除标记 |
| 解析和检索 | [research](../server/research/)、[PDF](../server/pdf/)、[processing](../server/processing/)、[Rust](../crates/) | 保留原文块、定位和指纹，暂存数据不进入检索 |
| 研究、会话、引文 | [对话](../server/research/conversations.ts)、[多轮历史](../server/research/threads.ts)、[输入权限](../server/research/input-access.ts)、[模型校验](../server/research/model-output.ts) | 历史引用回查真实输入，证据和模型建议分开 |
| 个人记忆、Agent 身份、经验 | [memory](../server/memory/)、[作用域和依赖](architecture/memory.md)、[实测](architecture/memory-performance.md) | 复核目标模型和执行授权，约束派生记录及后续转发，保留旧客户端流程 |
| 知识、约束、审批 | [knowledge](../server/knowledge/)、[constraints](../server/constraints/)、[编辑](../server/edits/) | 授权受项目、版本、具体请求与编辑区域约束 |
| 工作流、外部执行、数据版本 | [workflows](../server/research/workflows/)、[runs](../server/runs/)、[execution](../server/execution/)、[provenance](../server/provenance/) | 固定审批、输入、执行环境与输出，封存前复核版本 |
| 多 Agent 与插件 | [platform](../server/platform/)、[external](../server/external/)、[plugins](../server/plugins/)、[tools](../server/tools/) | 独立领取、最少委派、沙箱和停用撤权 |
| 科研与本地编辑 | [science](../server/research/science/)、[engineering](../server/engineering/)、[原生编辑](../server/native-editor/) | 不覆盖他人改动，按版本接收编辑和计算结果 |
| 本地 Workbench | [独立服务](../server/workbench/)、[调用方](../workbench/)、[启动说明](agent-workbench.md) | 本地目录与 SQLite，独立 Bearer、端口和 OpenAPI |

完整功能与回归对应关系见[功能索引](features.md)。[客户端边界](architecture/client-handoff.md)说明哪些状态由客户端保存和恢复。新客户端通过独立[开发包](sdk/README.md)获取框架无关的协议，不应读取数据库或导入 `server/`。

## 增加表或索引

先读[数据库迁移](migration/database.md)。用 `npm run migrations:new -- add-note-index` 分配下一个编号，编写事务内 SQL，按生成工具的提示登记摘要。执行 `npm run migrations:check`，按[贡献指南](../CONTRIBUTING.md)安装测试所需的客户端、Workbench 和示例依赖，再用 `npm run test:integration` 覆盖空库、原有账本和并发启动。不要修改已经发布的 SQL 或在应用启动时临时补表。

## 如何修改协议

先读[架构维护规范](architecture/maintenance.md)和[公共 API 设计规范](api/README.md)。以新增可选字段为例，先在对应领域定义响应语义、空值及权限范围。更新服务实现和该领域的契约，再检查 [api-schema](../server/api-schema.ts)、[core-contracts](../server/core-contracts.ts)、[openapi](../server/openapi.ts) 和 [能力发现](../server/capabilities.ts) 是否需要同步。留意 HEAD、文件流、分页、幂等冲突、SSE 和登录变更。禁止将未授权字段先序列化再依赖客户端隐藏。

```sh
npm run workbench:api
npm run api:generate
npm run api:check
npm run api:check:history
git diff -- docs/api docs/openapi.json workbench sdk/client/src
```

Workbench 契约属于独立宿主。修改主服务时也保留相邻宿主、SDK 和领域协议测试。若修改迁移或保存格式，追加真实旧库用例，断言用户权限、文件摘要、历史阅读位置和已固定的任务版本。[兼容规则](frontend/compatibility.md)解释各版本号及客户端降级路径。

## 发行与故障定位

正式构建需要 Rust 1.91.1、系统链接器及 Cargo。主服务构建只使用主仓依赖。Rust 工具链按[配置文件](../rust-toolchain.toml)安装。

```sh
npm run build
npm run release:verify
node --env-file=work/database-tests/.env dist-server/index.js
```

最后一条需保留上面的临时数据库，且先停监视进程。`npm run build:server` 可单独编译 TypeScript，正式交付使用 `npm run build`。各类发行物的位置如下。

- 编译的服务以及[资源复制脚本](../scripts/copy-server-assets.mjs)维护的 SQL、封面 Worker、`platform/execution/runner.py`、`engineering/beam.py` 和 OpenAPI。
- `native/` 的两个二进制及其许可证清单。`execution/worker.py` 由单独的 Linux [执行镜像](../execution/Dockerfile)携带。
- `release.json` 记录产品及版本、Git SHA、工作树状态、源摘要、构建标识、依赖锁、API 摘要、迁移和原生组件。Git 检出由自身确定版本。无 Git 归档构建提供 `FERAE_REVISION` 的完整 SHA，无法检查的工作树状态记录为空。请在原始干净检出中核验，不把源码状态未知的归档描述为已检查过的 Git 树。
- 客户端包、扩展宿主和 Workbench 契约由[独立交付流程](../CONTRIBUTING.md)生产。主服务没有对浏览器目录的读取要求。

诊断启动失败先检查数据库扩展、主密钥、精确 origin、RP ID、挂载和端口。检查任务时核对 `queue`、`kind`、`status`、`progress`、`attempts`、实际运行进程和授权修订。普通任务列表看不到 Agent 私有任务。`waiting_authorization` 可能需要重新授权，`unknown` 可能代表已发出的外部调用缺少回执。请先查询状态并核对产物，切勿把任务状态直接改回排队。更多见[部署排查](deployment.md)和[错误恢复](frontend/errors.md)。
