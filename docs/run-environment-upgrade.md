# 核实并恢复 Linux 运行的原环境绑定

新提交的个人 Linux 运行由服务器直接保存环境 UUID。新安装和没有待处理旧运行的部署无需执行本步骤。[迁移 044-run-environment.sql](../server/migrations/044-run-environment.sql) 保留旧行的空绑定。本文的 044 专指这项迁移，数据库中还有同号的项目知识迁移。公共工具也可使用空绑定，不能对空值做批量回填。

升级到 Ferae 时，先完成[数据库迁移](migration/database.md)。[迁移 069](../server/migrations/069-executor-environment-compat.sql) 会同步 044 和 [065](../server/migrations/065-executor-bindings.sql) 已记录的私有 UUID。065 已明确记录的公共运行不接受补录。新机器或配置更换后，请更换工具版本，保留已注册的部署身份。

更早版本只保存公开的工具名称、版本和环境别名。同一用户、同一项目也可能重复使用别名。**只有能从归档配置和历史执行记录逐条确认原环境的管理员才能导入。** 不能确认时，先隔离相关执行器，在原执行服务核对或停止残留进程。不要让同名的新工具、公共适配器或其他机器接管未确认的任务。

## 停机和核对

1. 按[备份说明](migration/backup.md)操作，先在副本验证。暂停接入，停下所有 API、调度和 Worker 实例，等待旧租约结束。当前 Ferae 的 `RUN_WORKER=false` 会关闭该进程的研究、Agent 和外部工具消费。其他实例、Compose 的独立 `worker` 与旧版工具轮询仍需分别停止。保留原执行服务的工作目录和任务记录。
2. 为每个配置时期分别取回当时启用的工具文件。现行配置为 `FERAE_EXECUTION_TOOLS_FILE`。如使用旧配置，请查阅[变量对照表](migration/branding.md)。核对执行服务当时的 target、实际主机、凭据归属、目录及模式。确认原主机和环境记录仍匹配。不要从客户端、任务参数或当前别名生成对应关系。
3. 在新版完整检出中使用 Node 24 和 `npm ci` 安装的依赖。加载服务端原有环境配置以及指向同一数据库的 `DATABASE_URL_FILE` 或 `DATABASE_URL`。不要把连接串放在命令行。先单独运行迁移，暂不启动应用。

```bash
node --import tsx --input-type=module -e '
  import { migrate, closeDb } from "./server/db.ts"
  try { await migrate() } finally { await closeDb() }
'
```

可在受控的数据库终端查看待核对的旧记录。查询没有推算环境 UUID。用原控制服务日志、调度记录和归档文件核对每个 run。Linux 代理的外部任务 ID 与 run ID 相同，响应丢失时 `external_id` 可以为空。

```sql
SELECT j.id, j.created_at, j.user_id, j.project_id, j.status, j.error_code,
       j.payload->>'tool' AS tool, j.payload->>'version' AS version,
       j.payload->>'environment' AS alias, x.dispatched_at, x.external_id
FROM research_jobs j JOIN executor_runs x ON x.job_id=j.id
JOIN schema_migrations m ON m.name='044-run-environment.sql' AND j.created_at<m.applied_at
WHERE j.kind='external_run' AND NOT x.binding_recorded
  AND x.environment_id IS NULL AND x.bound_environment_id IS NULL AND x.cancel_sent_at IS NULL
  AND (j.status IN ('queued','running') OR (x.dispatched_at IS NOT NULL AND
    (j.status='cancelled' OR (j.status='failed' AND j.error_code IN ('access_changed','tool_unavailable')))))
ORDER BY j.created_at, j.id;
```

## 导入已核实的记录

将归档工具文件和审批清单放在仓库外的私有目录，仅允许运维账号读写。将 `AUDIT_DIR` 设为该目录的绝对路径，按原始字节核对归档文件。

```bash
sha256sum "${AUDIT_DIR:?请设置审批目录}/tools-at-submission.json"
```

将以下清单保存为 `approved.json`，各字段需替换成已核实的值。摘要防止选错文件，文件来源和每条绑定仍需运维核实。

```json
{
  "tools_sha256": "<归档文件的 64 位小写十六进制 SHA-256>",
  "runs": [
    { "run_id": "<旧运行 UUID>", "environment_id": "<该运行原来的环境 UUID>" }
  ]
}
```

```bash
node --import tsx scripts/import-run-environments.mjs \
  --tools "${AUDIT_DIR:?请设置审批目录}/tools-at-submission.json" --manifest "$AUDIT_DIR/approved.json"
```

以上命令只预检。核对 `bind`、`unchanged` 和新增绑定中已派发的 `dispatched` 数量，逐条确认无误后再执行写入。

```bash
node --import tsx scripts/import-run-environments.mjs \
  --tools "${AUDIT_DIR:?请设置审批目录}/tools-at-submission.json" --manifest "$AUDIT_DIR/approved.json" --apply
```

每批在一个事务中完成，任一项失败则整批回滚。错误中的序号从 1 开始。同一映射重跑仅计入 `unchanged`，不能改绑。脚本不读取现行工具注册表，不调用远端，不改原请求、授权、版本、状态或提交次数。

- 只接受迁移前的外部运行。原工具定义、工作区、用户、项目、模式、环境创建时间和请求指纹都须一致。已删除环境、活跃租约、已完成的正常终态和已发取消的记录不导入。旧版 `cancel_sent_at` 仅记录取消调用，存疑时由管理员到原机确认是否停机。
- 排队且未派发的任务仍须经过正常准入。已派发的任务按原配置补记资源预留，即使总量已超过当前预算也保留，直到正常收尾或确认停止。已有预留不覆盖。已派发后被取消、撤权或工具停用的任务可恢复清理，用户无需重新获得访问权。
- 先恢复原绑定和原工具定义，保持外部入口关闭，确认已派发任务先按原 ID 查询，取消只发往原环境。检查预留与未收尾任务一致，确认旧工作结束后再复用别名。无法复原的目标须保持隔离并人工确认远端状态。不要清除预留、改写任务或直接重投。

## 已经删除的旧环境

若旧服务在 044 升级前已经收到执行服务的删除确认，但当时还有未收取结果或待确认取消的任务，请保持服务和 Worker 停止，单独列出这些运行。先查看原机记录与旧配置，逐项核对审批清单。用上文相同格式在 `AUDIT_DIR` 创建单独的 `retired.json`，先执行预检。不要拿同名新环境替代已删除的环境。

```bash
node --import tsx scripts/import-run-environments.mjs --settle-retired \
  --tools "${AUDIT_DIR:?请设置审批目录}/tools-at-submission.json" --manifest "$AUDIT_DIR/retired.json"
```

预检结果中 `unavailable` 为无法收回输出的记录数，`confirmed` 为可以确认停止的取消数，`unchanged` 为已处理的记录数。逐项核对原机证据与数量后再确认收尾。

```bash
node --import tsx scripts/import-run-environments.mjs --settle-retired \
  --tools "${AUDIT_DIR:?请设置审批目录}/tools-at-submission.json" --manifest "$AUDIT_DIR/retired.json" --apply
```

普通导入仍拒绝给这些任务补建可运行的绑定。

- 脚本只接受旧任务原有环境的删除记录。环境必须在派发后、044 之前删除，且目标和工作目录都已清空。派发记录须有匹配的运行 ID 回执，或在回执丢失时留有提交预留。脚本还会核对原用户、项目、环境 UUID、工具、模式、时间和请求摘要。仅有同名配置不足以确认停止。
- 存在租约、未结束尝试、工具资源预留、待发布草稿或已生成版本时拒绝收尾。缺少可靠证据时整批回滚。保持这些任务隔离，先在原服务确认状态。
- `--apply` 只在数据库内记录原 UUID 和收尾状态。未收取的排队任务以 `failed/tool_unavailable` 结束。明确请求取消的已终结任务保留终态，以已确认的删除记录补记 `cancel_sent_at`。该时间是本地确认时间。脚本不联系任何主机，不重新执行任务，不创建或恢复已删除的输出，不修改已发布版本。相同清单重复应用不会再次更新。

## 回归验证

按[后端开发指南](backend-developer-guide.md)准备测试环境，在没有生产变量的终端确认 `work/database-tests/.env` 指向单独的回环 `*_test` 数据库。测试从真实的 041 及以前迁移创建旧行，再运行完整升级。Unix 套接字测试端记录适配器请求，验证取消地址和停止回执，实际主机仍需独立验收。

```bash
NODE_ENV=test FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test \
  --test-concurrency=1 tests/database/run-environment-upgrade.test.mjs tests/execution/bound-tool-recovery.test.mjs
```
