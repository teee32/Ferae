# 从 Vibe Reading 备份恢复 Ferae

本指南适用于仓库自带的 Linux Compose 部署。原部署沿用 `vibe-reading` 项目名、`postgres_data` 与 `app_data` 卷、PostgreSQL 库和角色 `vibe`。如果原来用过 `-p`，运行脚本前要将 `COMPOSE_PROJECT_NAME` 设为同一个名称。**迁移产品名不需要改卷名、重建密钥或清空数据库。** 先核对现有卷与挂载路径，再选择原地升级或在新主机恢复。原地升级见[数据库迁移](database.md)。

## 确认要操作的部署

脚本从运行终端选择部署，同一选项优先使用非空的 `FERAE_*` 值。旧变量仍可使用。若新旧两项的非空值不同，会提示冲突的变量名。秘密目录遵循 Compose 规则，同一名称先读取终端覆盖，再读取目标配置文件，最后在新旧名称之间选择。

| 当前名称 | 旧名称 | 缺省行为 |
| --- | --- | --- |
| `FERAE_ENV_FILE` | `VIBE_ENV_FILE` | 使用仓库根目录的 `.env` |
| `FERAE_COMPOSE_FILE` | `VIBE_COMPOSE_FILE` | 使用根目录的 `compose.yaml` |
| `FERAE_COMPOSE_OVERRIDE_FILE` | `VIBE_COMPOSE_OVERRIDE_FILE` | 不加载附加文件。使用只读插件目录时显式指定原附加文件 |
| `FERAE_SECRETS_DIR` | `VIBE_SECRETS_DIR` | 读取所选目标 `.env` 中的同名设置，缺省为 `deploy/secrets` |
| `FERAE_BACKUP_DIR` | `VIBE_BACKUP_DIR` | 初始化自动备份目录时使用。缺省读取 `BACKUP_DIR`，再回退至 `deploy/backups/auto` |

建议使用绝对路径。直接调用 `docker compose` 时沿用相同的 `--env-file`、`-f`、项目名、profiles、秘密目录和 `BACKUP_DIR`。`FERAE_BACKUP_DIR` 不改变手工导出的目标路径。直接操作 Compose 的自动备份服务仍使用 `BACKUP_DIR`。脚本不会从归档中的 `deployment.env` 获取目标路径、项目名或挂载。

## 建立可恢复的快照

先暂停请求、独立 worker、调度器与外部执行器，保存原镜像、配置和任务回执。等待正在运行的在线备份结束。手工备份会暂停本项目原本运行的 `app` 和 `worker`，完成后只请求启动这次停止的服务。需要持续停写时应预先停止 `app` 和独立 `worker`，保持 `db` 运行。仅使用可信的本地归档，离站前加密整个备份。

```bash
node scripts/backup.mjs /private/ferae-before --archive
```

备份为一个私有目录，指定 `--archive` 时改为同名 `.tar` 文件。离线与在线备份继续使用 `format: 1`。其中包含 PostgreSQL 自定义格式 `database.dump`、`files.tar.gz`、部署参数、服务器密钥和 SHA-256 清单。清单用于检查文件完整性，来源可信性需另行核实。新清单增加产品名、Passkey RP ID、可信客户端来源和默认客户端来源。自动服务只记录容器接收到的配置白名单。旧清单缺少这些附加项仍然可恢复。

- 原主密钥是恢复持久执行授权的必要条件。单独复制数据库或仅保存文件卷都不够。用户保险箱仍需用户自己的解锁信息，临时执行授权在重启后失效。
- 自动备份运行期间仍可写入。检查清单 `warnings`，存在缺失原文时应另取完整快照。自动备份排除未完成的分片上传、工具暂存目录与 PDF 页面缓存。迁移前使用手工离线备份。
- Caddy 证书、内部 CA、外部插件目录、独立服务与外部执行器状态应分开归档。插件启用和授权结果还要在新主机核对。范围与定时参数见[部署说明](../deployment.md#备份与恢复)。

## 切换到独立目标

在独立主机或验证环境初始化目标，构建同版或更新的应用镜像，先使数据库就绪。目标应具备 PostgreSQL 17、pgvector 和 pg_trgm。预留同时存放原库、暂存库、原文卷、解压后原文以及归档临时副本的空间。将生产备份恢复到隔离环境时，应提前隔离外部服务、执行器与流量，防止恢复后自动处理真实任务。日常集成测试只使用测试脚本自行生成的数据。

```bash
node scripts/init-deploy.mjs --origin https://reading.example.org
docker compose up -d --wait db
node scripts/restore.mjs /private/ferae-before.tar --check
```

核对输出中的目标文件和路径。`--check` 验证受管文件摘要、主密钥长度及归档可读性，从 dump 本身读取 `schema_migrations` 并逐个比对目标镜像内的完整 SQL 文件名，包括相同编号下不同文件。旧清单缺少账本时仍执行核对。校验可启动临时工具容器，不替换目标数据，也不执行迁移。

若 `PUBLIC_ORIGIN` 或 `WEBAUTHN_RP_ID` 改变，先确认 Passkey 和账号恢复安排。只有明确接受变更时才加 `--allow-origin-change`。仅客户端来源不同会提示复核 `FERAE_CLIENT_ORIGINS` 和 `FERAE_DEFAULT_CLIENT_ORIGIN`。脚本保留目标的 `.env`、可信客户端配置和 PostgreSQL 密码。恢复原主密钥、注册令牌、编译令牌及已有的 PDF 服务令牌。缺少 PDF 令牌的早期归档沿用目标令牌，必要时生成新值。

**以下命令会替换选定部署的数据库、文档卷内容和受管密钥。** 先独立备份目标原有数据并关闭其他写入路径。

```bash
node scripts/restore.mjs /private/ferae-before.tar --confirm-restore
```

1. 在本次随机生成的 `ferae_restore_*` 库加载 dump，确认实际连接库名，运行目标发行物的前向数据库迁移。此时不启动新应用或 worker。脚本保留已有的 `vibe_restore` 等其他数据库。
2. 预写目标密钥，停止应用和原本运行的编译、PDF 与备份服务，将原文完整解压到数据卷内的随机暂存目录。加载或迁移失败时不切换。若解压失败，原文件与原库保留，先核查再启动。
3. 在一个 PostgreSQL 事务内将原库改为 `ferae_previous_*` 并把已升级的暂存库改为 `vibe`。随后切换文件与主机密钥，重建应用及原本在运行的配套服务。服务就绪后清理本次保留的旧库。
4. 数据库、文件、密钥无法组成同一事务。若切换后文件、密钥或服务重建失败，脚本会尝试停止应用和配套服务。保持外部写入暂停，检查实际服务状态，记录提示的旧库名。该旧库不包含旧文件或旧密钥。排除原因后用已核验的完整备份重试。若仅清理旧库失败，应用仍在运行，核实后单独清理提示中的旧库。整体回退时在独立目标用原发布物和原备份重建，核对后再切流。

恢复后核实登录、用户权限、原文哈希、修订与定位、私有批注、当前阅读位置、任务回执和既有授权。按[数据库升级清单](database.md)复核迁移与运行环境绑定，再恢复其他服务。

## 使用一次性项目演练

先构建所需的本地镜像。脚本使用本机 Docker、随机项目名、独立密钥与卷、动态回环端口和合成数据。启动前验证目标卷与路径。成功后清理本次项目，失败时私有试验目录可能保留测试密钥，排查后清理。

```bash
node scripts/test-backup-restore.mjs --core-only
node scripts/test-backup-restore.mjs --no-compiler
node scripts/test-backup-restore.mjs
```

基础模式检查旧版格式兼容、手工归档校验和恢复，并通过原会话读取私有批注、当前位置与原文。`--no-compiler` 增加在线服务、保留策略与自动备份恢复。默认模式还检查真实 XeLaTeX 编译、编译服务网络隔离与已发布 PDF 恢复。基础模式使用当前数据库制作早期格式样本。历史发行物升级和 PostgreSQL 恢复联调另见[数据库独立复验](database.md#独立复验)。
