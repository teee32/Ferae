# 导入阶段诊断

这两条命令分别使用原十文件夹具和独立的双文档夹具。它们只用于查明开销来自哪一步。正式吞吐、千文件计时、资源上限和默认处理器选择仍用无探针的原工作负载验证。

## 复现

在已安装依赖、Node 24、PostgreSQL、pgvector、pg_trgm 及 Rust 发布版二进制的干净 Linux 检出中，以普通用户运行。选择本机允许的 CPU，记录实际 CPU 掩码与限额。下面的 4 代表一个可用 CPU。每个命令用独立的临时 PostgreSQL 实例。应用和诊断驱动可以位于两个干净检出中，此时从应用目录执行驱动的绝对路径。

```bash
cargo build --release --locked --workspace
node --test tests/processing/profile-import-probes.test.mjs
export FERAE_PROCESSING_WORKER="$PWD/target/release/ferae-processing-worker"
sha256sum "$FERAE_PROCESSING_WORKER"
run=$(mktemp -d)
for engine in legacy rust; do
  bash scripts/verify-local-load.sh complex --cpus 4 --heap 256 --processors "$engine" --output "$run/$engine-complex" || exit 1
  bash scripts/verify-local-load.sh import --cpus 4 --files 10 --diagnostic phases --processors "$engine" --output "$run/$engine-scale" || exit 1
done
```

`complex` 的每次运行独占创建结果目录和 JSON 文件。失败时保留已写出的片段，换新目录重跑。仅当子进程、清理、文件摘要及探针断言均成功，父进程才会写入 `success.json`，其中记录 `checks.json` 和 `phases.json` 的 SHA-256。`import` 保持原有的 `import.json` 与 `resources.json` 验收要求。两套 `phases.json` 都记录应用提交 `sha`、驱动提交 `driver_sha`、子进程入口、探针、辅助脚本和实际 Rust 处理程序的 SHA-256。运行前后任一标识变化都会使诊断失败。legacy 不启动 Rust，不报告其二进制摘要。

## 两份文档的边界

`complex` 用生产上传存储、装配、研究作业领取和发布代码。两个文件都按单个上传块处理，先串行完成上传，再起一个研究 worker，等待全部六项任务成功并停止。整个区间包含启动、轮询和停止，首个解析任务会等待第二份上传完成。该顺序让同一进程的两次装配可分别观察首次启动和复用。原十文件场景仍然边上传边处理，保留坏哈希、取消重试和运行中断恢复。两组任务的首轮等待分布应分别报告。

- 短文档只有字面文本和标题，走 Markdown 简化路径。
- 长文档是可复现的合成实验记录，含表格、列表、代码围栏、链接、混合语言、补充平面字符和长段落。它要求一次完整 Markdown 解析、长段落跨至少三个原文块、超过 256 个块、同一临时表多次插入，并跨越 Rust 1 MiB UTF-16 管道阈值。这里没有模拟 8 MiB 上传边界或测量浏览器、网络和项目批量导入接口。

计时结束后，按 TypeScript 参考实现检查原文件 SHA-256、数据库指纹、全部块的顺序、文本、ID、定位、词法哈希、两个增强标记和全部结构节点及范围。跨处理器对照时比较 `checks.json` 的 `documents`，此处的布局和范围摘要在注入每次随机生成的修订号之前计算。两个输入各只有一个样本，不能据此宣称 P95 改善。资源、WAL 和系统调用应分别取原十文件诊断的资源报告及独立的 `--diagnostic syscalls` 运行。

## 如何读阶段字段

| 问题 | 取值 | 解释范围 |
|---|---|---|
| 首次等待 | `initial_queue_ms.{parse,structure,lexical}` | 在原计时区间外，以同一数据库中 attempt=1 的开始时间减去作业创建时间。包含首次调度和领取前的等待。中断后的重试时间单列。 |
| 预约与领取 | `phases.sql.claim-budget-lock`、`sql.claim`、`database.claim.{granted,empty,recheck,error}` | 预约 SQL 包含事务锁与队深提示，测得的是客户端调用到返回的时长。未直接测量数据库内部等待锁的净时长。领取按 SQL 次数计，空结果与优选行变化后复查分开。 |
| 其他跳锁 | `sql.claim-upload`、`sql.reconcile`、`sql.interrupt-probe` | 分别为上传领取、增强补排与测试中断探针。应用启动时的 PDF 渲染领取和暂存清理分别记作 `sql.pdf-render-claim` 和 `sql.pdf-staging-cleanup`。以上均排除在研究任务领取之外。审查 `sql.other-skip-locked` 后再解释未知查询。 |
| 暂存与发布 | `sql.staging-ddl`、`sql.stage`、`sql.publish-blocks` | 建表、临时表写入、正式块写入分别计次数和时长。即使 SELECT 读取临时表，INSERT 的目标仍然决定该 SQL 的类别。 |
| 写入 | `sql.write_statements`、`phases.database.write-statement`、`phases.sql.commit` | 前两项归集含写操作的 SQL 尝试，含无命中 UPDATE、CTE 和临时表 DDL。提交单列。不能把语句次数当作实际行数、持久化完成次数或 WAL 字节。 |
| 临时文件 | `exclusive_creations`、`phases.fs.*` | 仅在 Node 独占创建成功、输出流 open 成功或 mkdtemp 成功时计数。失败的校验仍可能已成功建文件。Rust 内部操作、内核物理 I/O 和目录净增量另测。 |
| Markdown | `research/structure.literalMarkdown`、`research/structure.ast`、`research/structure.markdownStructure` | 分别观察简化路径尝试、完整语法树解析和含范围提取在内的外层调用。简化尝试的次数包含回退。 |
| Rust | `mode.<操作>.start.{initial,reused}`、`mode.<操作>.ipc.{inline,file}`、`transport.<操作>.*` | 首次启动与已就绪进程分列。inline 只表示主输入通过管道送入。结构绑定仍可能用独立文件保存字符串或输出。 |
| 异步结构绑定 | `processing/client.runPrepared`、`processing/client.workerPrepared`、`processing/client.dispatch` | 前两者分别观察池和 worker 转发的原 Promise 直至完成或拒绝。dispatch 还包括其他操作。三个范围可能嵌套。 |

时延字段按最近秩给出样本量、合计、P50、P95、最大值，样本至少 100 才报告 P99。单一阶段的进程 CPU 覆盖同期所有 Node 线程，不含 PostgreSQL 或 Rust 子进程。嵌套阶段、SQL 与二次分组、编码和复制边界均有重叠，不能相加成总耗时。SQL 标记仅适配本应用已知语句形状，遇到版本变更应先核对未知类别。未观察到的阶段不可记为零时延。

## 心跳续租的独立验证

短任务的所有权检查通常不会触发续租。另起隔离库，使用原 worker 执行会在一次检查点后持续超过 20 秒且不阻塞事件循环的任务。在另一连接每秒读取该作业的状态、尝试序号及租约截止时间，核对同一个持有者的截止时间在仍为 running 时前移。当前租约是 60 秒，剩余 45 秒时可续，心跳周期 2 秒。比对 `research/jobs.heartbeat`、`research/jobs.renew`、`sql.lease-write` 与检查点记录，并核实没有新任务领取或进度写入导致相同的截止时间变化。单独出现 heartbeat、renew 调用或 UPDATE 尝试均不足以证明一次续写已经提交。该长任务单独归档，不向正式计时输入注入延迟。

## 独立的 SDK 分块与摘要诊断

在同一份干净检出中运行下列命令。无需数据库和网络，输出路径须尚不存在。

```bash
node --import tsx scripts/profile-import-chunking.mjs --output "$run/chunking.json"
```

该脚本直接运行 Ferae [客户端 SDK 的 `digestFile`](../sdk/client/src/uploads/hash-core.ts)。五个输入使用原 CSV 边界夹具，依次为 8 MiB 减 1 字节、8 MiB、8 MiB 加 1 字节、16 MiB、32 MiB。第六份独立 CSV 含中文和 emoji，让「测」的首个 UTF-8 字节正好落在第一块末尾，余下两个字节落在第二块开头。块大小、偏移、进度和摘要全部按原始字节校验。`utf16_units` 仅记录解码后 JavaScript 字符串的长度。它与字节数、用户可见字符数不同。

每份结果给出一次完整的 `digestFile` 调用和每块的 `Blob.slice`、`arrayBuffer` 读取时长与进程 CPU。整文件与逐块的 hash-wasm SHA-256 均在计时外用 Node 独立校验。这里使用 Node 内存 Blob，不含磁盘读文件、Web Worker 通信、浏览器事件循环或网络。第一份包含 hash-wasm 初次初始化，六种样本不可据此比较相邻字节的快慢。切片和读取都是完整调用的子区间。

## PostgreSQL 语句诊断

在安装了 pgvector、pg_trgm 及 pg_stat_statements 的临时 PostgreSQL 17 实例上，可独立复测 SQL 计划和执行。以下用法需要 Linux 普通账号、空闲的 CPU 0 和 1、干净的 Git 工作区及 npm 依赖。可按本机实际可用的 CPU 指定掩码。输出路径必须尚不存在。

```sh
out=$(mktemp -d)
bash scripts/verify-local-load.sh import --cpus 0,1 --files 200 --diagnostic statements --processors legacy --output "$out/sql"
```

仅显式选择 `statements` 时，脚本才在自己新建的临时集群内预加载扩展并开启计划统计。一次最多 200 份文件。既有导入、故障恢复和原文指纹断言全部保留。对照另一个干净检出目录时，从该目录用同一份脚本的绝对路径调用，让两个目标使用相同的采集器。

- `statements.json` 只包含当前数据库、当前角色的顶层语句分组。记录调用数、计划及执行总毫秒、行数、缓冲页和 WAL 字节。不保存 SQL、参数、示例文字及用户或查询标识。发现统计重置、计数倒退、丢失条目或容量溢出时拒绝报告。
- 观察者在收到计时开始和结束事件时分别抓取一次快照。差值排除大部分建表、预热和事后校验，边界仍受事件传递、抓取和并发语句完成时间影响。报告另列快照时间、往返及分类耗时。观察者查询归入 `observation`，并发执行和锁等待存在重叠，不能把各组耗时当作串行墙钟或 CPU。
- 比较 `stage`、`staging-ddl` 和 `publish-blocks`。单批直接写入将原本在暂存阶段执行的向量构造放到正式表插入语句中。仅比较最后一组会误判。与 `lease-read`、`source-access` 一同查看 `lease-write`、`checkpoint` 和 `finish-attempt`。分组按 SQL 形态归类，执行带 UPDATE 的 CTE 不代表一定更新了行，实际更新量要核对表统计。
- `resources.json` 另存诊断工具、分类规则与报告摘要。每条语句的 WAL 计数不含全部提交记录，完整窗口请用 `wal_timed_bytes`。正式跑分另起新实例并使用 `--diagnostic off`。
