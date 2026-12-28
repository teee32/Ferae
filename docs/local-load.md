# 在 Linux 上复现 Ferae 导入、交互和求解器负载

这些命令只用于测量和回归。普通前端继续调用原来的 HTTP 和 SDK 接口，无需启动测试进程。部署参数见[本地调度](local-scheduling.md)，处理器对照见[逐模块矩阵](processing-matrix.md)。外部执行环境的旧任务升级见[迁移说明](run-environment-upgrade.md)。

## 准备一次性测试库

在干净的 Linux 检出目录下用普通用户执行。需要 Node 24、[固定的 Rust 工具链](../rust-toolchain.toml)、git、Bash、taskset、可读的本机进程统计、PostgreSQL 服务端和命令行工具，以及已安装的 pgvector 和 pg_trgm。驱动和 PostgreSQL 须在同一个 PID 命名空间。观察器须能读取自有进程的 `/proc/<pid>/io`。原始结果建议保存在仓库外的私有目录。所有测试应串行运行。以下命令使用 Bash，前后共用 `out` 变量。示例中的 `FERAE_BENCH_OBSERVER_CPU` 和 `FERAE_PROCESSING_WORKER` 由[测试驱动](../scripts/verify-local-load.sh)显式读取。

```bash
npm ci
npm ci --prefix server/workbench
npm run build
npm run release:verify
out=$(mktemp -d)
grep Cpus_allowed_list /proc/self/status
bash scripts/verify-local-load.sh mixed --cpus 0,1 --slots 1 --smoke --output "$out/check.json"
```

按实际允许的核心编号调整示例。在有额外空闲核心时可以设置 `export FERAE_BENCH_OBSERVER_CPU=4`，把客户端和观察器放在该核。应用使用 `--cpus` 指定的核心。数据库继承启动脚本时的掩码。三个进程组仍受宿主的总配额限制。不要用物理核心数推算容器可用算力。

脚本为每次执行新建只监听回环地址的 SCRAM 测试实例、随机端口和独立目录，结束时停库并清理。不会使用现有数据库地址、应用密钥或模型配置。持久化要求 `fsync`、`synchronous_commit`、`full_page_writes` 均开启。每次用不同的输出名，磁盘留出原件、PG 数据与 WAL 空间。驱动也可从另一个可信的干净检出目录按绝对路径调用，目标始终为当前目录的代码。混合负载检查发行身份，禁止用 `--source` 或 `--smoke` 的结果作为正式数据。单次功能检查不宜外推为性能结论。

## 同输入、不同槽位

```bash
for slots in 1 2 4 8 auto; do
  bash scripts/verify-local-load.sh mixed --cpus 0,1 --slots "$slots" --heap 256 --pool 12 \
    --output "$out/two-$slots.json"
done
node scripts/summarize-local-load.mjs --output "$out/two-summary.json" "$out"/two-{1,2,4,8,auto}.json
```

分别用单核 `--cpus 0 --heap 192 --pool 4` 和四核 `--cpus 0,1,2,3 --heap 192 --pool 4` 重复同样五种配置，输出文件另取前缀。`--heap` 是 Node 老生代上限，进程 RSS、Rust 和数据库内存须另计。池可取 2、4、12。记录请求槽位、实际预算、领取峰值和控制器变化。不能把申请 8 槽写成稳定运行 8 个任务。

默认有两名上传者、两个阅读会话、72 份大小不同的 Markdown、216 个持久作业。另有用于阅读的已完成资料和明确选择的不可变 CSV 交接版本。每 250 毫秒发起一轮，共 32 轮，检查同词检索、换词检索、正文、定位、读取和写入进度、笔记及交接恢复。只串行化有因果依赖的进度写入。前四轮按计划时刻和实际发起时刻分别统计，避免排队掩盖首秒等待。首次同词查询每个进程只有一个样本，另做多轮冷启动。浏览器刷新、后退和同笔记高亮属于[独立客户端验收](architecture/client-handoff.md#现行验收顺序)，本项只计服务请求。

### 定位首秒等待

```bash
bash scripts/verify-local-load.sh mixed --cpus 0,1 --slots 1 --diagnose --output "$out/diagnostic.json"
```

单独的 `--diagnose` 轮次在测试服务进程临时跟踪每次 HTTP 请求、该请求触发的 pg 连接获取及 SQL 调用，并记录超过或等于 25 毫秒的定时器采样间隔。时间以服务端测量起点为准。按 `application.diagnostics.requests[].id` 关联 `operations[].id`，空 ID 属于没有活动 HTTP 请求的操作。报告只保留路由类别、语句类别、状态和时序，省略 SQL 文本、参数、URL 和身份。诊断组必须通过相同的请求成功、内容和最终索引检查。另要求逐请求观察到会话查询，且没有丢弃事件。

对一次请求，先将连接等待与查询区间裁剪到该请求时间内，再取区间并集。并行查询可能重叠，同一次会话校验也计入 SQL。查询耗时包括网络和回调等待，定时器间隔包括正常调度时间。客户端延迟另含连接和传输，不能由这几列相加推算。诊断启动了异步上下文跟踪，只用于定位，不参与性能门槛判断。对照时同时保留没有 `--diagnose` 的原始加载轮。

服务端计时零点对应到客户端时间轴的范围是 `application.diagnostics.origin_ms`。它由“请求开始采集”到“服务端已开始”的往返区间给出。把该区间的上下界分别加到服务端相对时间，得到客户端时间范围。与持久任务相交时还需考虑客户端校准数据库时钟的误差。领取只统计研究队列的 `FOR UPDATE`，增强补偿的 `FOR SHARE` 和其他队列另列。

如需定位停顿，再单独加 `--diagnose --samples`。测试子进程启用本地 V8 采样，按单调时钟对齐。每个长间隔在 `application.diagnostics.cpu.windows` 中有一条记录。该区间内共 `n` 个采样点，`leaf` 按栈顶分类，`owner` 按最近的应用栈帧分类，找不到应用帧则使用栈顶分类。两者统计同一批样本。查看 `max_gap_ms`，没有采样点的间隔不能归因给相邻的函数。Linux 的 `stalls[].thread` 另列主线程的 `/proc/thread-self/schedstat` 增量。`running_ms` 是运行时间，`runnable_wait_ms` 是可运行但尚未获得 CPU 的时间，`slices` 是切片数。仅在内核实际提供调度统计时解释这些数值。等待磁盘和网络时线程可能睡眠，不能靠这两项相减推断。报告省略原始栈及绝对路径。此轮含采样开销，不能用于判断发行性能。

## 覆盖增强任务期间的阅读

```bash
bash scripts/verify-local-load.sh mixed --cpus 0,1 --slots 1 --sustain --output "$out/sustain.json"
```

普通混合负载保持最初的 32 组八路阅读。单独的 `--sustain` 轮在第 8 至第 31 秒每秒再发一组，确保阅读与原文解析、结构增强、词法增强三类任务都发生过可确认的重叠。离线汇总按计划时刻分成前 8 秒和后续阶段，分列 `coverage.parse`、`coverage.structure` 和 `coverage.lexical`。多个并发任务可能与同一请求重叠。后台提早完成后的空闲响应也计入总体，不应只看总体数值。

## 分开测实际工具、图表和 CSV

```bash
bash scripts/verify-local-load.sh mixed --cpus 0,1,2,3 --slots auto --heap 192 --pool 4 \
  --tools --scale 2 --output "$out/solvers.json"
for cache in 0 8; do
  bash scripts/verify-local-load.sh mixed --cpus 0,1 --chart "$cache" --output "$out/chart-$cache.json"
done
cargo build --locked --release --workspace
for plan in configured auto rust; do
  bash scripts/verify-local-load.sh mixed --cpus 0,1 --csv "$plan" --size 2 --tail \
    --output "$out/csv-$plan.json"
done
node scripts/summarize-local-load.mjs --output "$out/checks.json" \
  "$out/solvers.json" "$out"/chart-*.json "$out"/csv-*.json
```

- `--tools` 使用真实本机 Python 3 工作区和 Unix 套接字。检查数值结果、取消、撤权、服务重启与历史结果。采样须捕获实际子进程、导入和阅读重叠。在四核预算下还须观察到同时运行的程序。硬件不足时明确记录不可验证的条件。
- `--chart 0` 与 `--chart 8` 分别关闭与启用 8 MiB 内存复用。每轮有 24 个同版本重复请求，一次冷调用，一次输入版本变更和一次变更后重复。每个请求检查独立运行、新版本、来源、摘要及相同幂等键的重试。`tool_calls` 可以证明跳过了渲染。总耗时还包含提交、SSE、下载及验证前的传输，须并列报告执行和发布耗时。图表为独立场景。
- CSV 使用发行版 Rust 工作者。自定义构建目录可将 `FERAE_PROCESSING_WORKER` 指向已审核的绝对路径。`--size` 的 0 至 4 分别对应 8 MiB 少一字节、8 MiB、8 MiB 多一字节、16 MiB、32 MiB。`--tail` 保留原来的 32 轮，再以 1 Hz 增加 24 轮。若没有实际覆盖 CSV 解析和词法作业，测试失败。没有覆盖的报告不能用于判断索引增强期间的阅读性能。
- 离线汇总校验重复报告、请求时刻表、输入和输出身份、任务与交互重叠。保留失败记录，不能只看成功报告的分位数。P99 只在至少 100 个样本时提供。峰值 RSS 的进程求和包含共享页，短命子进程可能落在采样间隔内。WAL 是实例级指标。

## 看懂离线汇总

对同一组条件的多轮报告执行一次 `summarize-local-load.mjs`。输入按版本、构建、驱动、场景、CPU 掩码、预算、数据和实际处理计划分组。相同组的重复轨迹会被拒绝。原始报告和汇总分开保存。

- `groups[].pooled.measurements` 包含组内各轮的运行指标。多轮组还在 `reports[].metrics.measurements` 保留每一轮，单轮组直接查看 `pooled`。按 `reports[].sha256` 对应原始文件字节。原有阅读和图表分位数与 `measurements` 并列。
- 每个数值指标给出样本数、最近秩 P50、P95、P99 和最大值。P99 要求至少 100 个样本。缺测不参与计算，整项缺测会省略该项或显示 `n=0`、分位数为空。单轮吞吐、峰值和累计量各贡献一个样本，只有一轮时它们的 P95 就是该轮观测值。排队、上传、GC 和阶段用时则合并原始样本，较长一轮可能贡献更多观测。

| 指标 | 统计范围 |
| --- | --- |
| `imports` | 文件和字节吞吐量的分母为请求起点至监视器看到导入完成的 `imports_observed_ms`。首项开始到末项完成为 `durable_window_ms`。`elapsed_ms` 还要等阅读、续读或求解器收尾结束 |
| `imports.peak_running`、`ms_at_peak`、`mean_running` | 用成功尝试的数据库起止时刻复算实际峰值、处于峰值的累计毫秒数和整个持久作业窗口的平均并行数。同一时刻先结束再开始。不含工具、上传或预备资料 |
| `queue` | 外部查询采到的队列、运行数和观察 SQL 的耗时。短作业可能落在采样间隔内。`lock_wait_samples` 是当前库至少一个后端等待锁的采样次数，不能换算为锁等待时长 |
| `stages`、`uploads_ms` | 按大、小 Markdown 和 CSV 分开。每个阶段的 `wait_ms` 从该作业创建算到成功尝试开始，`attempt_ms` 从尝试开始算到结束。上传按独立 HTTP 流程计时，CSV 含轮询 |
| `scheduling` | 对比 `profile.slots`、`budget.batchSlots`、采样准入上限 `limit` 与实际运行峰值。已有任务在降档后仍可完成。每轮的 `reports[].admission_changes` 记录上限变化及当时压力，时间相对于应用观测起点。采样间距不固定，变化次数只在单轮内计算 |
| `application` | Node 进程 CPU 毫秒、事件循环利用率和 GC 事件。每轮已有独立事件循环延迟直方图。`event_loop_ms.run_p95` 是各轮 P95 的分布，不能解释为全部事件的 P95。原直方图少于 100 个样本时不采用其 P99 |
| `resources.trees` | 采样 CPU 毫秒、峰值 RSS 字节、存储层读写字节、逻辑读写字符与调用次数。`application` 已包含 Node 进程和 Rust 子树，不能再加 `application.cpu_ms` 或 `trees.rust`。数据库、执行服务与求解器进程树各自列出。进程观察数为零时不推断其 CPU 或 I/O |
| `wal_bytes` | 整个 PostgreSQL 实例的 WAL 插入位置差。与数据库进程写入字节单列，不能直接相加。资源和 WAL 观测覆盖整轮，包括导入结束后的活动 |
| `tools` | `request_ms.cancel` 和 `request_ms.revoke` 是 HTTP 请求。两个 `*_to_stopped_ms` 从请求发起计到确认清理和进程退出，含轮询及中间权限检查。重启包含驱动设定的等待，离线重试包含完整结果验证 |
| `chart_publications_per_window_s` | 在独立图表场景中，以新发布版本数除以完整资源观测窗口秒数。包含下载、幂等重放和正确性核对，不代表裸渲染速度 |

## 千文件与诊断轮

```bash
bash scripts/verify-local-load.sh import --cpus 0,1 --files 1000 --processors legacy --output "$out/single"
bash scripts/verify-local-load.sh import --cpus 0,1 --files 1000 --processors legacy --batch-slots 2 --output "$out/dual"
for mode in phases cpu syscalls; do
  bash scripts/verify-local-load.sh import --cpus 0,1 --files 20 --processors rust \
    --diagnostic "$mode" --output "$out/rust-$mode"
done
```

正式比较要交替执行至少三轮相同配置，并保留 `import.json`、`resources.json` 和 `samples.json`。省略 `--batch-slots` 会运行原版单槽入口。显式设置时用并发入口，固定输入和故障注入，单独报告调度收益。`legacy` 是显式 TypeScript，`rust` 是显式全组合，逐模块及自动选择另按矩阵测量。观察任务尝试数与最终作业数的差异，重启恢复可增加尝试。`wall_ms` 截至解析、结构、词法全部完成，资源与 WAL 另有包含准备及收尾的统计。

诊断轮最多 200 份文件，单独使用以下模式。不要叠加诊断耗时或将其当作发行数据。

| 模式 | 可核对的内容 |
| --- | --- |
| `phases` | `phases.json` 中的上传、分块、摘要、读写、装配、任务创建和领取、授权、心跳、事务、连接池、暂存和发布、Markdown、拆分、分词、结构、词法、GC 与事件循环。Rust 可见准备、复用、临时文件、编码、传输、内核、写回及消费。具体事件随版本和路径而定，缺项表示未观测。 |
| `cpu` | Node CPU Profile。原始文件可能含路径和本机信息，限本地检查，导出前按模块汇总。 |
| `syscalls` | 需要 `strace`，按系统调用统计文件、读写、同步等次数，含进程启动。 |

采样 CPU 与异步阶段重叠，不能把各阶段 CPU 或墙钟时间直接相加。编码、拼接和摘要统计的是逻辑字节，多次经过同一数据会重复计数。内核写回、PG 关系文件和 WAL 分开看。结合[持久化实验](processing-persistence.md)、[队列计划](local-queue-results.md)、[传输实验](processing-transport.md)和[装配边界](processing-assembly-results.md)核对具体瓶颈。
