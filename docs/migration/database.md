# Ferae 数据库迁移、升级与恢复

适用于 PostgreSQL 17、pgvector 和 pg_trgm。升级会增加持久化对象、约束和触发器。先停写，在隔离副本完整演练，再切换生产。**不要让旧版 HTTP 服务、通用 worker、Agent 调度器和外部执行器与新版并行写入。** 旧版通用取消接口不了解任务组，数据库即使拦截了不完整的事务，旧客户端也可能收到 500。

全新安装时，服务第一次启动会自动建表并登记迁移。维护者新增 SQL 请看[编写迁移](#编写迁移)。已有部署请先确认[备份与恢复](backup.md)范围，再执行以下步骤。

## 切换步骤

1. 保存正在使用的发布清单、镜像、提交、配置、Compose 项目名和卷映射。保留原有数据目录、数据库名、`PUBLIC_ORIGIN`、`WEBAUTHN_RP_ID` 和密钥，包括持久授权使用的主密钥。改域名可能使原 Passkey 无法使用。临时执行授权在重启后需要用户重新提供。
2. 摘除所有旧实例，等待请求结束，停止 API、调度器和 worker。单独设置 `RUN_WORKER=false` 不能保证所有外部工具已停止轮询。核对外部任务的原主机、运行 ID、投递回执、资源预留和取消状态。没有停止确认时保留原执行记录。
3. 按[部署说明](../deployment.md)离线备份数据库、原文件、配置和密钥。Compose 方案可在已停写的原部署使用 `node scripts/backup.mjs /private/ferae-before --archive`，并在独立目标运行 `node scripts/restore.mjs /private/ferae-before.tar --check`。备份须存放在仓库外的私有位置。仅校验归档不能证明恢复成功，应在隔离环境恢复并启动服务验证。实际执行 `--confirm-restore` 会替换所选目标的数据。
4. 在隔离副本使用与待发布版本相同的构建、配置和扩展。运行下方只迁移命令，核对账本和业务样本。再运行一次，原记录及时间应保持不变。升级前后存在未确认的旧 Linux 运行时，按[专用导入指南](../run-environment-upgrade.md)逐条处理。没有可信归档时保持原目标隔离。
5. 副本验证通过后，在已备份且保持停写的正式环境执行同样的迁移。先启动一个新实例，核对 `/health`、发布清单、私有资料、授权和回执。先检查未收尾任务，再恢复同一版本的其他实例、执行器和流量。

以下命令在已构建的 Ferae 根目录执行。需加载目标实例的正常配置，包括数据库连接、主密钥和对外来源。连接串及密钥不要放在命令行。普通服务启动也会自动运行迁移。

```bash
node --input-type=module -e '
  import { migrate, closeDb } from "./dist-server/db.js"
  try { await migrate() } finally { await closeDb() }
'
```

在目标库查询完整账本，与当前构建 `dist-server/migrations` 的顶层 SQL 文件逐项比较。历史记录应当全部保留。若出现未知名称、缺失文件或同名不同内容，先查清实际代码和数据库版本，禁止手工改账。

```sql
SELECT name, applied_at FROM schema_migrations ORDER BY name;
SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'pg_trgm');
```

用有权限的测试账号核对原始文件与修订、原文块 ID 和定位、全文检索与引用、阅读位置回退、批注删除标记、笔记版本冲突、历史会话和凭据元数据。再检查历史 Agent 任务和事件、审批上限和已用次数、工作流模板、产物校验和与来源。另一个没有项目权限的管理员仍应无法获取私有文件与个人保险箱。重启后复核同一批样本，不要重新投递缺少回执的非幂等程序。

## 编写迁移

数据库版本以完整文件名为准，独立于产品和 HTTP API 版本。使用 Node.js 24，在仓库根目录运行下列命令。以增加文档偏好为例，把 `document-preferences` 换成本次改动的英文短名。

```sh
npm run migrations:check
npm run migrations:new -- document-preferences
```

[生成工具](../../scripts/migrations.mjs)选择下一个三位序号并独占创建 `server/migrations/NNN-document-preferences.sql`。一次只保留一个待登记文件。用 UTF-8、LF 编写可在同一事务内运行的 SQL。由服务控制事务边界，迁移文件不自行提交或改写账本。评估现有数据、权限、表锁、超时和索引成本。大型回填应使用受控的可恢复作业。不要为了补齐编号添加空迁移。

```sh
npm run migrations:register
npm run migrations:check
node --test scripts/migrations.test.mjs
npm run test:integration
```

登记命令仅追加一个新文件的 SHA-256，不能用来重签已登记的修改。登记和检查不连接数据库。集成测试使用 Docker 的隔离数据库，按[独立复验](#独立复验)补充升级和恢复验证。将 SQL、[清单](../../server/migrations/registry.json)和相应回归测试一起提交。多人开发碰到同号时，先合入已发布的文件，再为尚未部署的草稿分配新号。任何已部署的文件都不能改名、删除、重新编号或重写，修复时追加新文件。

本地检查只需要当前源码。CI 另以 `FERAE_MIGRATION_BASE_SHA` 指定推送前或合并目标的完整提交号，核对先前已存在的 SQL，即使同时改写清单也会报错。提交对象必须在本地可用。发布前在干净检出中执行 `npm run build` 和 `npm run release:verify`。发布目录包含相同的 SQL、兼容片段和清单。

## 兼容规则

[迁移计划](../../server/migration-plan.ts)在事务之前校验清单、文件名顺序、普通文件类型和 SQL 字节。最初的 65 份顶层 SQL 与一个兼容片段有固定的整体摘要。下一份从 077 开始，每个序号只用一次，按顺序追加。文件损坏、漏打包、编号错误或有未登记 SQL 时应恢复正确的发行物。

[迁移器](../../server/db.ts)在一个事务内持有 `pg_advisory_xact_lock(7631001)`，一次读入账本，按顶层完整文件名字典序执行缺项。账本主键是 `schema_migrations.name`，只记录完整文件名和 `applied_at`。遇到未知账本项，或已登记 077 及其后续迁移但缺少前置项时，服务拒绝继续。先核对连接目标、运行版本与恢复来源，保留原库和账本，不要删行重跑。文件摘要无法证明现场从未手工改表。

早期部署允许部分模块独立安装。安装到 070 时共有 59 个顶层文件，个人记忆再追加 071 至 076。同名同内容的 `053-conversation-context.sql`、`054-conversation-project-retention.sql` 各执行一次。以下六份同号文件分别记账。最大编号、末尾文件名或总数均不足以判断升级状态。

| 前缀 | 先执行 | 后执行 |
| --- | --- | --- |
| 042 | `042-external-clients.sql` | `042-local-execution.sql` |
| 043 | `043-index-publisher.sql` | `043-project-constraints.sql` |
| 044 | `044-project-knowledge.sql` | `044-run-environment.sql` |

- 旧库若先安装 036 工作流，[兼容处理](../../server/migration-compatibility.ts)只在补装 022 时使用[兼容片段](../../server/migrations/compat/022-after-036.sql)合并任务类型条件。兼容片段没有单独账本行。外部运行仅进入 external 队列。050 新增私有 agent 队列，055 在提交时检查任务组取消与重试的一致性。
- 044 的 `bound_environment_id` 和 065 的 `environment_id` 保存相同的私有执行环境 UUID。069 只按已有非空快照同步两列。两列非空却互相冲突会触发 `executor_environment_consistent`，本轮迁移全部回滚。应核对原发布记录和归档证据后再处理。不会从别名、载荷或现行配置推算 UUID，也不会授予新权限或填充 `executor_bindings`。
- 两列为空时，`binding_recorded=true` 的公共运行继续保持公共身份，`false` 表示旧记录缺少快照。补录须由运维明确核准。已记录绑定不可改写。更换已注册的部署或命令应使用新的工具版本。
- 068 为未确认的外部停止请求保留重试期限。070 补齐已派发、尚未确认停止的失败任务，包括明确请求取消、仍有本地预留的工具停用、带插件调用凭据的插件停用。确认前保留预留和原绑定。普通结果校验失败本身不会触发取消。

## 升级到支持个人记忆的版本

从已装到 070 的实例升级时，沿用原账号、工作空间、项目、资料和提供商。个人记忆对所有人默认关闭。部署前检查 PostgreSQL 17 实例已具备 `vector` 和 `pg_trgm` 扩展。停止旧应用与 Worker，按上面的停写、备份和隔离副本流程升级。原有工作流记忆、线程检查点和私有阅读数据各自保留，迁移不读取旧对话做提取，也不创建模型调用或补发授权。

| 新增 SQL | 内容及升级行为 |
| --- | --- |
| [071](../../server/migrations/071-memory.sql) | 可选设置、用户所属的 Agent 身份、分域条目、版本、分享、向量、采用记录与频率。新增索引不要求客户重建已有原文 |
| [072](../../server/migrations/072-memory-maintenance.sql) | 增量终态回执、任务、来源去重和关联。设置改变和条目换版会撤销受影响的工作 |
| [073](../../server/migrations/073-memory-sharing.sql) | 分享修订独立于正文修订，防止旧确认覆盖新的撤回 |
| [074](../../server/migrations/074-memory-retrieval.sql) | 向量行绑定所有者、来源依赖、作用域及有效性，换版时清理投影 |
| [075](../../server/migrations/075-memory-changes.sql) | 中间快照若有待整理记忆，只迁移仍需处理的版本。后续维护不为推进游标回写正文 |
| [076](../../server/migrations/076-memory-deferred.sql) | 无法读取的来源可搁置，恢复后手动复查。新编辑与删除按新版本处理 |

验证时比较完整账本及原行的时间，检查 `pg_index.indisvalid`、`indisready`，并在隔离副本执行原账号、来源、撤权、分享、遗忘和受控队列验收。部署不要以固定的索引数量作为升级依据。在有 Git 历史和安装好依赖的非 root Linux 检出里可运行以下测试。将 PostgreSQL 工具目录换为实际路径。脚本仅在临时目录内创建私有 socket 集群，不接收部署连接。

```sh
export PATH="/usr/lib/postgresql/17/bin:$PATH"
node scripts/verify-memory-upgrade.mjs
```

[升级夹具](../../scripts/verify-memory-upgrade.mjs)从固定提交提取旧服务，核对历史 SQL 字节及依赖一致性，构建带数据的旧库。覆盖 49 张已有数据的表、重复升级、迁移后重启、备份恢复和旧版本整库回退。这组样本升级到 076 的历史观测为 65 项账本记录、42 个记忆索引。使用 5,000 个仅存在于可回滚事务内的临时样本复测 GIN 查询计划。协议夹具只允许显式调用，旧库场景有五次对话，用户选择索引后有一次嵌入。另用独立中间快照验证待整理版本的迁移。[恢复前后检查](backup.md)说明操作权限和备份时点的影响。

## 回退

单次迁移事务失败时保留停写，核实日志和原账本后再重试。升级已提交后优先采用新的前向修复。必须整体回退时，先停写并另存新增数据，在独立目标用升级前的完整备份、原配置、密钥与匹配的旧版本重建。核验原文件、授权和任务后再切换。备份之后的新增写入需要另行对账。不要删除迁移记录、逆向改表或让旧 worker 连接升级后的队列。

## 独立复验

使用 Node.js 24 和 Docker Compose。先按[贡献指南](../../CONTRIBUTING.md)安装根目录、Workbench、客户端 SDK、扩展宿主及示例依赖，再运行 `npm run test:integration`，该命令为本次运行创建临时 PostgreSQL/pgvector，结束后销毁。常规验证从[固定的 SQL 组合与摘要](../../tests/database/migration-history.mjs)构造历史库，无需额外仓库或旧分支。完整 Linux 测试还会运行 `pg_dump` 和 `pg_restore`，环境要求见[贡献指南](../../CONTRIBUTING.md)。

[升级矩阵](../../tests/database/ferae-upgrade.test.mjs)对照空库并发安装、六份旧账本、多种安装顺序、未知账本拒绝、冲突回滚、重复启动、权限、数据修改和恢复后重开。比较逻辑列、默认值、外键、约束、索引和触发器。不同安装顺序会改变后加列的物理位置，读写 SQL 应列出字段。另有[先装工作流](../../tests/database/migration-workflows.test.mjs)和 Linux 执行器回执检查。

要单独复验恢复及重复启动开销，使用带 PostgreSQL 17 客户端工具的干净终端。确保当前进程没有继承正式部署的数据库连接、数据目录、密钥或 Compose 环境变量。以下命令限定在一次性测试项目中，退出时销毁该项目的容器与卷。不要用于已有部署。

```bash
(
  set -eu
  FERAE_TEST_STATE_DIR="$(mktemp -d)"
  FERAE_TEST_PROJECT="ferae-test-ledger-$(node -p 'crypto.randomUUID()')"
  export FERAE_TEST_STATE_DIR FERAE_TEST_PROJECT
  printf '临时测试目录 %s\n' "$FERAE_TEST_STATE_DIR"
  export FERAE_INTEGRATION_TESTS=1 FERAE_PG_RESTORE_TESTS=1
  trap 'node scripts/test-database.mjs --down' EXIT
  node scripts/test-database.mjs
  node --env-file="$FERAE_TEST_STATE_DIR/.env" --import tsx --test --test-concurrency=1 \
    tests/database/ferae-upgrade.test.mjs tests/database/migration-workflows.test.mjs
  node --env-file="$FERAE_TEST_STATE_DIR/.env" --import tsx scripts/benchmark-migration-ledger.mjs
)
```

临时状态目录内有测试凭据，验证完毕后按本机策略清理该目录。

### 重复迁移检查的历史观测

以下数据来自引入清单前的测试。当前[对照脚本](../../scripts/benchmark-migration-ledger.mjs)包含新版迁移器的文件校验耗时，结果请按当前环境重新测量。

Linux x64，Node 24.22.1，PostgreSQL 17.12、pgvector 1.0.0，本机回环连接，单连接、59 个已应用文件。同一进程逐轮交换先后顺序，每种路径预热 2 次后各取 40 次，核对前后账本和时间。CPU 时间是 Node 进程 40 次合计，RSS 是每次结束时采样的进程最大值，均不含 PostgreSQL 服务进程。该测量仅覆盖已升级实例重复检查账本，不能推算整机冷启动或首次建库耗时。

| 账本读取方式 | 中位耗时 | P95 | Node CPU | 采样 RSS |
| --- | ---: | ---: | ---: | ---: |
| 原逐文件查询 | 45.88 ms | 75.54 ms | 621.86 ms | 62.24 MiB |
| 持锁一次读出 | 3.29 ms | 8.92 ms | 57.07 ms | 61.74 MiB |
