# Ferae 新装与现有实例升级

现有实例可以先升级程序，再逐项改配置名。升级程序时保留原来的站点地址、凭据文件、数据库、数据目录与 Compose 项目名。先按[备份手册](backup.md)在独立目标验证可恢复性，再按[数据库升级步骤](database.md)迁移。第一次启动看到“需要创建首位所有者”而旧实例已有账号时，请停止写入，检查实际连接的库、项目名和卷。

## 新装与原有实例

- 全新初始化生成 `COMPOSE_PROJECT_NAME=ferae`、`FERAE_POSTGRES_DB=ferae`、`FERAE_EXECUTION_DIR=/run/ferae-execution`。库和角色同名。仅初始化缺少的密钥。配置已存在或找到原部署的数据库口令、主密钥时，不主动切换身份。
- 原部署升级先保存并复核有效的项目名、卷、目录、数据库和角色。保留原 `.env` 与命令行 `-p` 覆盖。旧配置缺少这些值时，Compose 继续使用旧缺省。直接运行 Node 时明确指定原 `DATABASE_URL` 或 `DATABASE_NAME` 与 `DATABASE_USER`。若找不到原始配置，先恢复它再启动。
- 不要因更换名称改域名或 RP ID。部署地址若确实迁移，先在原站点检查恢复入口，安排用户在新 RP 下重新注册。恢复登录不会自动解锁保险箱。

## 哪个值生效

- [主服务](../../server/environment.ts)、[原生 CLI](../../scripts/work-client.mjs)和[独立 Node 示例](../../examples/lib/settings.mjs)按后缀读取。先找 `FERAE_`，只有新名未定义时才读取 `VIBE_`。新值显式为空会遮盖旧值。空列表可以清除旧配置，但枚举和数值仍须通过对应校验。比如想保留旧的 Rust 文本处理器就设置 `FERAE_TEXT_PROCESSOR=rust`，不要写一个空定义。
- 支持文件的双名前缀设置按下列顺序读取，以 `EXTERNAL_TOKEN` 为例。优先读取非空的 `FERAE_EXTERNAL_TOKEN_FILE` 指向的文件，其次是 `FERAE_EXTERNAL_TOKEN`，随后是 `VIBE_EXTERNAL_TOKEN_FILE` 和 `VIBE_EXTERNAL_TOKEN`。文件无法读取会报错，文件内容去除首尾空白。此规则也用于 `LOCAL_MODE`、终端 `SESSION` 和示例的 `WORKBENCH_TOKEN`、`WORKBENCH_MODEL_KEY`。浏览器使用正常 Passkey 和 HttpOnly 会话，不能把这些值打入客户端。
- `EXECUTION_TOOLS_FILE`、`TOOL_MANIFEST_FILE` 和 `PLUGIN_CATALOG_FILE` 自身是路径项，按普通设置读取。挂载应为只读。`PROJECT` 和 `PROJECT_ID` 是独立示例支持的两种拼法，二者各自分辨新旧前缀后，若指向不同项目会拒绝执行。
- [Compose](../../compose.yaml) 只会传递明确列出的设置。任务和处理器选项的新名为空时也会遮盖旧名。容器内的处理器路径和数据路径已固定。可选[执行目录和 GID](../../deploy/compose.execution.yaml)、[目录挂载](../../deploy/compose.plugin-catalog.yaml)以及秘密目录按**非空**的新值、旧值、缺省值查找。备份工具对非空冲突会提示变量名，详见[部署选择](backup.md)。新旧值都存在时应对齐后再移除旧配置，特别要检查启动终端对 `.env` 的覆盖。
- [发行身份](../../scripts/release.mjs)使用当前检出根目录的实际提交。无 Git 的构建归档按非空的 `FERAE_REVISION`、`VIBE_REVISION`、`GITHUB_SHA` 取完整提交号，无法证明检出干净时记录 `dirty: null`。Docker 构建时显式传入完整修订号。独立 [Rust 构建](../../scripts/build-rust.mjs)的输出目录使用非空的新值、旧值、平台缺省值。`BEAM_ENABLED` 涉及镜像内依赖，构建和运行都要一致。

## 配置对照

下表按消费者分组。先找实际运行的进程，不要整表复制到一个 `.env`。后缀含 `_FILE` 的凭据别名遵循上面的顺序。

| 读取场景 | 旧名 | 当前名 |
| --- | --- | --- |
| 任务与预算 | `VIBE_AGENT_CONCURRENCY` | `FERAE_AGENT_CONCURRENCY` |
| 任务与预算 | `VIBE_BATCH_SLOTS` | `FERAE_BATCH_SLOTS` |
| 任务与预算 | `VIBE_BATCH_MAX_SLOTS` | `FERAE_BATCH_MAX_SLOTS` |
| 任务与预算 | `VIBE_PROCESSING_SLOTS` | `FERAE_PROCESSING_SLOTS` |
| 任务与预算 | `VIBE_LOCAL_RESULT_CACHE_MB` | `FERAE_LOCAL_RESULT_CACHE_MB` |
| 处理计划 | `VIBE_PROCESSING_POLICY` | `FERAE_PROCESSING_POLICY` |
| 处理计划 | `VIBE_TEXT_PROCESSOR` | `FERAE_TEXT_PROCESSOR` |
| 处理计划 | `VIBE_STRUCTURE_PROCESSOR` | `FERAE_STRUCTURE_PROCESSOR` |
| 处理计划 | `VIBE_FILE_PROCESSOR` | `FERAE_FILE_PROCESSOR` |
| 处理计划 | `VIBE_EPUB_PROCESSOR` | `FERAE_EPUB_PROCESSOR` |
| 处理计划 | `VIBE_PDF_TEXT_PROCESSOR` | `FERAE_PDF_TEXT_PROCESSOR` |
| 能力开关 | `VIBE_BEAM_ENABLED` | `FERAE_BEAM_ENABLED` |
| 能力开关 | `VIBE_DISABLED_DOMAIN_PACKAGES` | `FERAE_DISABLED_DOMAIN_PACKAGES` |
| 能力开关 | `VIBE_DISABLED_WORKFLOW_TOOLS` | `FERAE_DISABLED_WORKFLOW_TOOLS` |
| 直接运行服务时的资源限制 | `VIBE_LOCAL_CPU_CORES` | `FERAE_LOCAL_CPU_CORES` |
| 直接运行服务时的资源限制 | `VIBE_LOCAL_MEMORY_MB` | `FERAE_LOCAL_MEMORY_MB` |
| 直接运行服务时的资源限制 | `VIBE_LOCAL_IO_SLOTS` | `FERAE_LOCAL_IO_SLOTS` |
| 直接运行服务时的资源限制 | `VIBE_LOCAL_CHILD_SLOTS` | `FERAE_LOCAL_CHILD_SLOTS` |
| 直接运行服务时的资源限制 | `VIBE_LOCAL_GPU_MEMORY_MB` | `FERAE_LOCAL_GPU_MEMORY_MB` |
| 处理器路径和文件根目录 | `VIBE_PROCESSING_WORKER` | `FERAE_PROCESSING_WORKER` |
| 处理器路径和文件根目录 | `VIBE_PROCESSING_ROOT` | `FERAE_PROCESSING_ROOT` |
| 文档工具 | `VIBE_TOOL_MANIFEST_FILE` | `FERAE_TOOL_MANIFEST_FILE` |
| 文档工具 | `VIBE_TOOLS_DIR` | `FERAE_TOOLS_DIR` |
| 文档工具 | `VIBE_OCR_LANGUAGES` | `FERAE_OCR_LANGUAGES` |
| 文档工具 | `VIBE_PDF_PROFILE` | `FERAE_PDF_PROFILE` |
| 文档工具 | `VIBE_WINDOWS_SANDBOX_HELPER` | `FERAE_WINDOWS_SANDBOX_HELPER` |
| 扩展目录和执行环境 | `VIBE_PLUGIN_CATALOG_FILE` | `FERAE_PLUGIN_CATALOG_FILE` |
| 扩展目录和执行环境 | `VIBE_PLUGIN_REMOTE_MODES` | `FERAE_PLUGIN_REMOTE_MODES` |
| 扩展目录和执行环境 | `VIBE_PLUGIN_SANDBOX` | `FERAE_PLUGIN_SANDBOX` |
| 扩展目录和执行环境 | `VIBE_EXECUTION_SOCKET` | `FERAE_EXECUTION_SOCKET` |
| 扩展目录和执行环境 | `VIBE_EXECUTION_TOOLS_FILE` | `FERAE_EXECUTION_TOOLS_FILE` |
| 客户端或本地兼容模式 | `VIBE_ORIGIN` | `FERAE_ORIGIN` |
| 客户端或本地兼容模式 | `VIBE_LOCAL_MODE` | `FERAE_LOCAL_MODE` |
| 客户端或本地兼容模式 | `VIBE_EXTERNAL_TOKEN` | `FERAE_EXTERNAL_TOKEN` |
| 客户端或本地兼容模式 | `VIBE_SESSION` | `FERAE_SESSION` |
| 客户端或本地兼容模式 | `VIBE_PUBLIC_ORIGIN` | `FERAE_PUBLIC_ORIGIN` |
| 客户端或本地兼容模式 | `VIBE_PROJECT_ID` | `FERAE_PROJECT_ID` |
| 客户端或本地兼容模式 | `VIBE_PROJECT` | `FERAE_PROJECT` |
| 客户端或本地兼容模式 | `VIBE_REQUEST_KEY` | `FERAE_REQUEST_KEY` |
| 领域和工作流示例 | `VIBE_APPROVAL_ID` | `FERAE_APPROVAL_ID` |
| 领域和工作流示例 | `VIBE_ENVIRONMENT` | `FERAE_ENVIRONMENT` |
| 领域和工作流示例 | `VIBE_INPUT_VERSION` | `FERAE_INPUT_VERSION` |
| 领域和工作流示例 | `VIBE_MODEL_VERSION` | `FERAE_MODEL_VERSION` |
| 领域和工作流示例 | `VIBE_REPORT` | `FERAE_REPORT` |
| 领域和工作流示例 | `VIBE_REQUIRE_APPROVAL` | `FERAE_REQUIRE_APPROVAL` |
| 领域和工作流示例 | `VIBE_TOOL_VERSION` | `FERAE_TOOL_VERSION` |
| 领域和工作流示例 | `VIBE_WIDTH_MM` | `FERAE_WIDTH_MM` |
| 领域和工作流示例 | `VIBE_WORKFLOW_RUN` | `FERAE_WORKFLOW_RUN` |
| 独立 Workbench 客户端示例 | `VIBE_WORKBENCH_ORIGIN` | `FERAE_WORKBENCH_ORIGIN` |
| 独立 Workbench 客户端示例 | `VIBE_WORKBENCH_SPACE` | `FERAE_WORKBENCH_SPACE` |
| 独立 Workbench 客户端示例 | `VIBE_WORKBENCH_TOKEN` | `FERAE_WORKBENCH_TOKEN` |
| 独立 Workbench 客户端示例 | `VIBE_WORKBENCH_MODEL` | `FERAE_WORKBENCH_MODEL` |
| 独立 Workbench 客户端示例 | `VIBE_WORKBENCH_MODEL_URL` | `FERAE_WORKBENCH_MODEL_URL` |
| 独立 Workbench 客户端示例 | `VIBE_WORKBENCH_MODEL_KEY` | `FERAE_WORKBENCH_MODEL_KEY` |
| 构建 | `VIBE_REVISION` | `FERAE_REVISION` |
| 构建 | `VIBE_RUST_OUTPUT` | `FERAE_RUST_OUTPUT` |
| Compose 挂载与运维脚本 | `VIBE_SECRETS_DIR` | `FERAE_SECRETS_DIR` |
| Compose 挂载与运维脚本 | `VIBE_EXECUTION_DIR` | `FERAE_EXECUTION_DIR` |
| Compose 挂载与运维脚本 | `VIBE_EXECUTION_GID` | `FERAE_EXECUTION_GID` |
| Compose 挂载与运维脚本 | `VIBE_PLUGIN_CATALOG_DIR` | `FERAE_PLUGIN_CATALOG_DIR` |
| Compose 挂载与运维脚本 | `VIBE_ENV_FILE` | `FERAE_ENV_FILE` |
| Compose 挂载与运维脚本 | `VIBE_COMPOSE_FILE` | `FERAE_COMPOSE_FILE` |
| Compose 挂载与运维脚本 | `VIBE_COMPOSE_OVERRIDE_FILE` | `FERAE_COMPOSE_OVERRIDE_FILE` |
| Compose 挂载与运维脚本 | `VIBE_BACKUP_DIR` | `FERAE_BACKUP_DIR` |

`PUBLIC_ORIGIN`、`WEBAUTHN_RP_ID`、`DATABASE_URL`、`DATABASE_POOL_SIZE`、`DATA_DIR`、`MASTER_KEY_FILE`、`RUN_WORKER`、`MODEL_ALLOWED_ORIGINS` 等原有无前缀设置保持原样。终端的 `FERAE_PUBLIC_ORIGIN` 只告诉 CLI 该提交哪个 Origin。`FERAE_CLIENT_ORIGINS`、`FERAE_DEFAULT_CLIENT_ORIGIN` 和 `FERAE_CLIENT_ROOT` 属于新增的[前后端独立部署](../deployment.md)选项。`FERAE_EXAMPLE_ORIGIN`、`FERAE_BEAM_ORIGIN` 供相应的独立示例使用。不要凭前缀猜测不存在的兼容变量。

## 兼容名称与退出条件

| 范围 | 当前行为 | 何时能移除旧名 |
| --- | --- | --- |
| 会话与挑战 | 新登录写 `ferae_session`、`ferae_challenge`，新名存在时不会回退到另一个账号或挑战。缺失时才读 `vibe_session`、`vibe_challenge`。登录和退出在相应边界清除旧值 | 所有旧会话和挑战失效、原生客户端更新后。仍须保留 RP ID、来源、主密钥和 CSRF 绑定 |
| 插件与主题 | 新扩展名 `ferae-domain`、`ferae-execution`。已安装的 `vibe-domain`、`vibe-execution` 继续读。同种扩展不能重复声明。隔离环境的 `Vibe` 是 `Ferae` 的同对象别名，`--ferae-*` 优先于 `--vr-*` | 原 ZIP 固定到安装、审批和摘要，不可原地修改。等旧包、审批和回滚窗口全部结束后再考虑结束兼容 |
| 本地宿主 | 新启动器使用 `ferae:ready` 和 `ferae:shutdown`。原 `VIBE_LOCAL_MODE` 启动路径仍收到 `vibe:ready`，服务接受原关闭消息 | 确认已安装的调用方全部支持新消息后 |
| 可执行文件 | 发行目录改为 `ferae-processing-worker`、`ferae-pdf-service`。新版 Compose 使用新路径。自行指定 `FERAE_PROCESSING_WORKER` 或原有同义配置的用户，升级时核对实际路径 | 有意固定外部旧二进制时保留可执行文件和路径，先验证原协议再切换。命令名变化不修改排队任务 |
| 数据和执行环境 | 未配置的新字段沿用项目 `vibe-reading`、库与角色 `vibe`、旧 socket 和原卷。已有 `vibe-` 执行资源及持久目录按原身份查找 | 仅能在单独停写、验证恢复和完成显式移交后切换。不要通过改名创建空卷 |
| 密文和口令 | `vibe-reading:…:v1`、`vibe-execution-grant:v1` 和 `vibe-csrf:` 是已使用的绑定上下文 | 需要单独的版本化格式、旧密文读取与可回退迁移。改显示名不触发重新加密 |
| 证据、任务和缓存 | `vibe-native-1`、`vibe-processing-1`、`vibe` 任务种类、PDF 临时源所属标记、原 SQL 和账本按原值读取。资料 ID、SourceBlock、定位器、来源指纹与固定计划保持不变 | 只有协议或数据本身改变时才引入新格式。兼容既存作业、历史结果与原文引用，不能批量替换字符串 |
| 回放、导出和令牌 | `vibe:replay:1:` 参与回放幂等键，`urn:vibe-reading:` 是已有 JSON-LD 词汇表。外部客户端令牌使用 `vrc_` 格式 | 变更前需要固定旧回放标识、兼容已导出的图，并确保所有旧令牌都能正常使用和撤销 |
| 离线依赖与编译 | 新模板读取 `~/.cache/ferae-gl`，缺失时才找 `~/.cache/vibe-gl`。编译器用 `.ferae-output`，两代保留路径均禁止上传 | 缓存可在用户迁移后结束兼容。编译保留路径在仍需支持旧编译器时继续限制 |

## 上线检查

1. 保存原部署的项目名、服务版本、配置来源、卷名、备份摘要和回退目标。停止新的写入，先在恢复副本中检查登录、解锁、项目权限、旧文档下载、引用回跳、长期授权撤销和历史作业。
2. 保留旧配置升级。运行 `docker compose config --quiet`，按原 profiles 重建。核对 `/health`、`/api/v1/system/capabilities`、`dist-server/release.json` 和迁移账本。多进程要核对 API 与 Worker 的镜像、数据卷和配置。
3. 每次迁移一组名字并重建相应服务。保留既有的值和单位。逐步清理旧变量，检查新建任务的处理器与旧任务的固定计划。发生数据不一致时保留故障副本，按[回退指引](database.md)恢复旧版本和配套数据。
4. 维护者可以运行 `node scripts/check-compose.mjs` 在不读取本机 `.env` 的情况下核验默认值、旧名、双名、独立 Worker 和只读挂载。主服务和 CLI 的直接读取规则分别由[设置测试](../../tests/deployment/ferae-settings.test.ts)与[客户端测试](../../scripts/native-client.test.mjs)验证。
