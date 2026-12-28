# Ferae 数据库升级与恢复

适用于 PostgreSQL 17、pgvector 和 pg_trgm。升级会增加持久化对象、约束和触发器。先停写，在隔离副本完整演练，再切换生产。**不要让旧版 HTTP 服务、通用 worker、Agent 调度器和外部执行器与新版并行写入。** 旧版通用取消接口不了解任务组，数据库即使拦截了不完整的事务，旧客户端也可能收到 500。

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

## 兼容规则

[迁移器](../../server/db.ts)在一个事务内持有 `pg_advisory_xact_lock(7631001)`，一次读入账本，按顶层完整文件名字典序执行缺项。账本主键是 `schema_migrations.name`，仅记录完整文件名和 `applied_at`。最大编号、最后一个文件名和总数都不足以判断混合历史。历史 SQL 的字节校验由[固定测试清单](../../tests/v2/migration-history.mjs)完成，不能用它证明现场从未手工改过表。

| 历史来源 | 已核对提交 | 顶层 SQL 数 |
| --- | --- | ---: |
| split/backend-api | `3821362f7fea38ab05162e01d4478753781f3cce` | 19 |
| main | `c1a9360752fca8a096d10a9dcf28b7240635b0e2` | 21 |
| Backend Performance Foundation | `408a5f5103b77d07ec03244b0632b891d75af01a` | 24 |
| Agent Workbench V1 | `31833182a68e2ae5123aac5ef394507264eea9f7` | 34 |
| Agent Capabilities V2 | `39d1c0478cd164578dd2791bb186ba55ded8218f` | 50 |
| Agent Platform V2 | `079661574794a3fff9b2910374d75deadf1de40f` | 32 |

已按原始 Git 对象核对 14 条分支的 SQL。Agent Framework、Domain SDK 和 work 沿用 main 的 21 份文件。编辑边界、原生编辑、Linux 执行、工作流分支分别在这 21 份上新增 028、032、034 或 036。交接分支的 34 份文件与 Workbench V1 一致。全部历史共 57 个不同的顶层文件。整合版本新增 069 和 070，共 59 个。相同名称和字节的 `053-conversation-context.sql`、`054-conversation-project-retention.sql` 各执行一次。下表六个文件分别记账，全部保留原始名称与内容。

| 前缀 | 先执行 | 后执行 |
| --- | --- | --- |
| 042 | `042-external-clients.sql` | `042-local-execution.sql` |
| 043 | `043-index-publisher.sql` | `043-project-constraints.sql` |
| 044 | `044-project-knowledge.sql` | `044-run-environment.sql` |

- 旧库若先安装 036 工作流，补装 022 时使用 `compat/022-after-036.sql` 合并任务类型条件。兼容片段没有单独账本行。外部运行仅进入 external 队列。050 新增私有 agent 队列，055 在提交时检查任务组取消与重试的一致性。
- 044 的 `bound_environment_id` 和 065 的 `environment_id` 保存相同的私有执行环境 UUID。069 只按已有非空快照同步两列。两列非空却互相冲突会触发 `executor_environment_consistent`，本轮迁移全部回滚。应核对原发布记录和归档证据后再处理。不会从别名、载荷或现行配置推算 UUID，也不会授予新权限或填充 `executor_bindings`。
- 两列为空时，`binding_recorded=true` 的公共运行继续保持公共身份，`false` 表示旧记录缺少快照。补录须由运维明确核准。已记录绑定不可改写。更换已注册的部署或命令应使用新的工具版本。
- 068 为未确认的外部停止请求保留重试期限。070 补齐已派发、尚未确认停止的失败任务，包括明确请求取消、仍有本地预留的工具停用、带插件调用凭据的插件停用。确认前保留预留和原绑定。普通结果校验失败本身不会触发取消。

## 回退

单次迁移事务失败时保留停写，核实日志和原账本后再重试。升级已提交后优先采用新的前向修复。必须整体回退时，先停写并另存新增数据，在独立目标用升级前的完整备份、原配置、密钥与匹配的旧版本重建。核验原文件、授权和任务后再切换。备份之后的新增写入需要另行对账。不要删除迁移记录、逆向改表或让旧 worker 连接升级后的队列。

## 独立复验

以下命令只用于本机一次性 `*_test` 数据库。使用 Node 24、`npm ci`、Docker 和与 PostgreSQL 17 相容的 `pg_dump`、`pg_restore`。确保终端没有其他数据库、数据目录或密钥配置覆盖测试环境文件。下方常规测试从固定 SQL 文件建立旧库，不依赖 Git 历史。省略 `VIBE_PG_RESTORE_TESTS=1` 将跳过需要客户端工具的恢复检查。

```bash
node scripts/test-v2-db.mjs
export VIBE_INTEGRATION_TESTS=1 VIBE_PG_RESTORE_TESTS=1
node --env-file=work/v2-tests/.env --import tsx --test --test-concurrency=1 \
  tests/v2/*migration*.test.* tests/v2/*upgrade*.test.* tests/v2/provenance-platform.test.mjs
node --env-file=work/v2-tests/.env --import tsx scripts/benchmark-migration-ledger.mjs
```

[升级矩阵](../../tests/v2/ferae-upgrade.test.mjs)对照空库并发安装、六份旧账本、跨分支多种顺序、冲突回滚、重复启动、权限、数据修改和恢复后重开。比较逻辑列、默认值、外键、约束、索引和触发器。不同安装顺序会改变后加列的物理位置，读写 SQL 应列出字段。另有独立的 036 先装检查、双向 Platform/Capabilities 带数据升级和 Linux 执行器回执检查。

完整 Git 历史另可复验真实旧主机。准备三个独立、干净、执行过 `npm ci` 和 `npm run build` 的旧检出。下方 `OLD_MAIN`、`OLD_WORKBENCH` 对应表中 main、Workbench，`OLD_V1` 指向 `f2b715de54ef38e04163fe37f5ead8b7c1896f77`。Ferae 也须使用干净且已构建的提交。旧依赖仅用于旧主机。平台发行联调用隔离的回环模型目录和随机测试标记，核对旧版持续授权的解密与撤销、临时授权重启失效，全程不连接模型服务。三版本脚本需要普通 Linux 账号和可创建私有集群的 PostgreSQL 17 工具及扩展，不接受数据库地址。

```bash
FERAE_LEGACY_MODULES="$OLD_V1/node_modules" FERAE_UPGRADE_CHECK_MIXED=1 \
  node --env-file=work/v2-tests/.env --import tsx --test tests/v2/platform-integration-upgrade.mjs
FERAE_V1_CHECKOUT="$OLD_V1" node --env-file=work/v2-tests/.env --import tsx \
  --test tests/v2/platform-release-upgrade.mjs
node scripts/verify-backend-upgrade.mjs "$OLD_MAIN" "$OLD_WORKBENCH" "$PWD"
```

### 重复迁移检查的实测范围

Linux x64，Node 24.22.1，PostgreSQL 17.12、pgvector 1.0.0，本机回环连接，单连接、59 个已应用文件。同一进程逐轮交换先后顺序，每种路径预热 2 次后各取 40 次，核对前后账本和时间。CPU 时间是 Node 进程 40 次合计，RSS 是每次结束时采样的进程最大值，均不含 PostgreSQL 服务进程。该测量仅覆盖已升级实例重复检查账本，不能推算整机冷启动或首次建库耗时。

| 账本读取方式 | 中位耗时 | P95 | Node CPU | 采样 RSS |
| --- | ---: | ---: | ---: | ---: |
| 原逐文件查询 | 45.88 ms | 75.54 ms | 621.86 ms | 62.24 MiB |
| 持锁一次读出 | 3.29 ms | 8.92 ms | 57.07 ms | 61.74 MiB |
