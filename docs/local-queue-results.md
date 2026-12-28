# 本地批处理领取的 SQL 对照

本页记录整合前两版显式领取调用的对照。Ferae 在消费者空闲时会先检查候选，五秒轮询次数和 CPU 用量见[独立复测](architecture/idle-workers.md)。本页的直接调用仍走完整领取事务。

在同一台机器、同一四槽预算上，1 万项队列的单次领取中位耗时从 66.70 降到 39.93 毫秒，P95 从 91.01 降到 64.25 毫秒。10 项队列的中位耗时增加 0.26 毫秒，三个空轮询场景增加 1.08 至 2.13 毫秒。保持原有单槽默认值。[本地调度说明](local-scheduling.md) 介绍配置、资源和前台响应边界。

本次只测 `claimJob('batch')` 从调用到事务结束的耗时，覆盖连接、预算锁、活动预算、选择、租约与尝试记录。计时不含完成任务、回补、执行计划诊断、文件解析和索引发布。这里的结果不能换算成千文件导入时间、Rust 性能或阅读响应改善。两版使用相同的人造输入分布，任务主键各自随机生成。

## 为什么需要两种查询

在原有顺序领取中，`FOR UPDATE SKIP LOCKED` 使 PostgreSQL 先完整排列候选行再跳过锁定行。即使只领取一项，1 万项档位仍要排序 9,959 行。对所有队列统一增加预选又会让短队列负担额外的查询规划和版本核验。

最终版本在现有预算锁请求中检查是否存在第 129 个已到执行时间的排队项，按 `available_at,created_at` 对齐现有 `research_jobs_queue_claim` 索引。此提示可能早于锁等待完成，仅用来选择查询方式。阈值 128 是根据 100 项与 1,000 项的对照选取的保守分界，未逐个验证最佳分界。两条路径都重新取得语句快照，检查队列、取消、状态、授权绑定、租约、成本、可用时间与项目顺序。

- 小队列直接按原顺序加行锁并跳过竞争行。交互、外部执行和未指定队列的调用也沿用原方式。
- 深队列先按完整优先级取一项，再在同一条 SQL 内按主键和 `ctid` 锁定相同的行版本。`ctid` 只在当前语句内有效。首项被锁或改变时，在同一预算事务内重跑原顺序领取，确保可以跳过多行。空队列或为老任务等待资源释放时不重试。
- 预算与分配在短事务内完成。常规成功领取两版均有 7 条语句，空轮询均为 5 条。遇锁回退增加一次完整领取查询。旧项目和新项目的轮转规则不变，项目分组不改变访问权。

## 最终同脚本对照

基线 `c4ade433c010f747119e2ceea1cb762cc846116f` 已具备项目轮转与预算限制，候选为 `b4a87d801bcf4f0874556eb309562f44badb86f1`。每格为 P50 / P95 毫秒。分位数取所有原始样本排序后第 `ceil(p × n)` 位。每个小队列和历史场景各做两轮，每轮 40 次。大档位各一轮 40 次。

| 初始队列或历史 | 每版次数 | 基线 | 候选 |
| --- | ---: | ---: | ---: |
| 空表 | 80 | 4.31 / 8.03 | 5.39 / 15.76 |
| 一万项已完成 | 80 | 4.23 / 8.73 | 5.82 / 14.90 |
| 一万项已完成，再加一万项未到期 | 80 | 4.27 / 11.76 | 6.40 / 11.33 |
| 10 | 80 | 7.54 / 21.54 | 7.80 / 19.90 |
| 100 | 80 | 9.15 / 17.65 | 8.65 / 12.37 |
| 1,000 | 40 | 14.09 / 51.27 | 13.87 / 27.38 |
| 3,000 | 40 | 26.88 / 31.26 | 16.90 / 24.70 |
| 10,000 | 40 | 66.70 / 91.01 | 39.93 / 64.25 |

小队列在每次完成后补回同一修订。大队列分属四个项目，初始三分之一已等待一分钟，七分之一为大修订。额外领取一次后，在回滚事务中重放实际 SQL 并记录 `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)`。每格列出基线 / 候选。排序时间按 Sort 节点总时间减直接输入节点总时间估算，单次测量会受系统抖动和插桩影响。

| 初始排队 | 排序输入行 | 排序内存 KiB | 领取语句执行毫秒 | 排序估算毫秒 |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 959 | 122 / 25 | 6.63 / 5.25 | 2.26 / 0.34 |
| 3,000 | 2,959 | 397 / 25 | 19.34 / 15.85 | 10.59 / 3.04 |
| 10,000 | 9,959 | 1,396 / 25 | 51.25 / 23.71 | 37.75 / 4.52 |

深队列由 quicksort 变为 top-N heapsort，仍需检查全部候选。三秒内的小任务偏好会触发修订探测，1 万项档位取计划时已过这个窗口。已有项目领取中 `max(served_at)` 未执行。额外一万个历史项目时，新项目首次领取的该聚合单次约 2.21 毫秒。没有据此增加每次轮转都要维护的索引。

两种有大量历史的空轮询各复测两次，预算锁提示均采用 Index Only Scan，读取和过滤行数均为零，回表零次，命中两个共享页。实际有积压时一千至一万档位的提示读取 129 项，回表 132 至 140 次。数据库会根据统计信息决定计划，不能保证任意环境都得到相同结果。

## 争用和通知

每档再做八轮，每轮八个请求并发领取，收集获准与未获准的所有耗时。锁往返已经包含在总耗时中。最大观测到七个 advisory 等待者，连接池采样等待峰值为零。每 10 毫秒采样可能漏掉短暂等待。

| 初始排队 | 基线 P50 / P95 毫秒 | 候选 P50 / P95 毫秒 | 锁往返 P50 旧 / 新 | 成功数旧 / 新 | 锁住首项单次毫秒旧 / 新 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 52.89 / 127.49 | 58.62 / 117.23 | 43.66 / 47.02 | 28 / 27 | 13.47 / 29.72 |
| 3,000 | 87.31 / 206.42 | 61.72 / 79.55 | 78.90 / 49.25 | 22 / 27 | 25.47 / 36.56 |
| 10,000 | 231.85 / 460.84 | 109.11 / 247.67 | 200.03 / 91.72 | 26 / 20 | 97.78 / 68.80 |

任务成本组合会改变每轮可领取数。1 万项的候选成功数更少，不能把较低的总耗时解释为更高吞吐。1 千项争用中位数上升。独立事务锁住首项的探针证明后续任务仍能前进，解锁后首项能够恢复。额外扫描会增加成本，1 千和 3 千档位可见该代价，单次观测不适合估计稳定尾延迟。

通知探针分别在 `c4ade433c010f747119e2ceea1cb762cc846116f` 和 `97c25cb81b63050b5fb7125c0c3fd615ec05d379` 运行，一个和四个同进程 Worker 在 2.1 秒空闲期分别发起 2 和 8 次探测。一次空提示分别引发 1 和 4 次探测。两版突发 24 份真实小型 Markdown 后依次为 25 / 29 和 25 / 35 次探测，每组 24 份都只尝试一次并发布完成。多 Worker 仍会额外唤醒。最终 SQL 复测没有重复该通知档。

## 被否决的方案和回归

| 方案 | 观察与处理 |
| --- | --- |
| 未服务过的项目无条件排在最前 | `1022e21` 上持续每轮引入新项目，等待两小时的增强、普通及重任务都排第 33。`49afc65` 将首次轮转时间限定为入队时间与最近一次服务时间的较早值，同刻未服务项目优先。三类老任务都变为第 2，最近增强仍排第 33。 |
| 用事务开始时间记录分配 | 等待预算锁时可能出现比事务更新的任务，曾出现尝试时间早于任务创建。改用分配时的数据库时钟。冷启动也从实际忙碌时开始计健康窗口。 |
| 所有批任务都预选首行 | `97c25cb` 和仅增测试的 `c1e6f53` 合计三轮，100 项中位数 9.04 升到 10.78 毫秒，P95 从 20.75 升到 44.01。改为按深度选择。 |
| 只按主键重查 | 仅在隔离探针改写 SQL，故意省略行版本后复现了领取快照后已取消的任务。保留行版本检查。 |
| 不要求深度提示按索引顺序执行 | `3d35b9d` 在一万已完成和一万未来项时两轮均全表过滤两万行，命中一千页，空轮询中位数从 4.21 升到 9.98 毫秒。补足与已有索引一致的次序后重新对照。 |

早期取消测试的语句级触发器在首行已上锁后暂停，与取消事务形成死锁。测试改为在隔离 schema 的排序联接处暂停。最终 24 项真实 PostgreSQL 调度和新项目到达用例全部通过，失败和跳过均为零，覆盖两种路径、全队锁定、快照后取消、未来任务到期、过期租约与重启。失败夹具及修正后的记录均在证据包。

## 复现

使用 Linux、Node 24.22.1、PostgreSQL 17.12，预装 pgvector 和 pg_trgm。准备独占本地实例及可丢弃的 `_test` 数据库，在干净终端显式设置无查询参数的本机 `DATABASE_URL`。不要加载生产配置。测试账户需能创建和删除独立 schema。测量时应用 CPU 为 0、1，外层命令为 4，数据库可使用 0 至 4。总配额为四核、16 GiB 内存。`fsync`、`synchronous_commit` 与 `full_page_writes` 开启，`work_mem` 为 4 MiB，`shared_buffers` 为 128 MiB。

从含两个旧提交的完整仓库根目录执行。两版使用相同的历史依赖锁，先在临时目录安装一次，再共享依赖。请勿使用当前 Ferae 的依赖锁替代。输出和独立数据目录都位于新建临时目录。先完成非计时回归，再独占机器串行测量。命令要求 Bash 与 taskset。

```bash
set -euo pipefail
test -n "$DATABASE_URL"
export NODE_ENV=test RUN_WORKER=true VIBE_INTEGRATION_TESTS=1
export VIBE_BATCH_SLOTS=4 DATABASE_POOL_SIZE=12
old=c4ade433c010f747119e2ceea1cb762cc846116f
new=b4a87d801bcf4f0874556eb309562f44badb86f1
export report_root="$(mktemp -d)"
export DATA_DIR="$report_root/data"
mkdir "$report_root/old" "$report_root/new" "$report_root/results" "$DATA_DIR"
git archive "$old" -- server package.json package-lock.json | tar -xf - -C "$report_root/old"
git archive "$new" | tar -xf - -C "$report_root/new"
cmp "$report_root/old/package-lock.json" "$report_root/new/package-lock.json"
npm ci --prefix "$report_root/new"
ln -s "$report_root/new/node_modules" "$report_root/old/node_modules"
cd "$report_root/new"
taskset -c 1 node --import tsx --test --test-concurrency=1 \
  tests/v2/local-scheduling.test.ts scripts/benchmark-processing-matrix.project-churn.mjs
taskset -c 4 bash <<'BENCH'
set -euo pipefail
queue_trial() {
  local version=$1 mode=$2 round=$3
  local output="$report_root/results/$version-$mode-$round"
  VIBE_MATRIX_CHECKOUT="$report_root/$version" taskset -c 0,1 \
    node --import tsx scripts/benchmark-scheduling.mjs "--$mode" \
    > "$output.jsonl" 2> "$output.stderr"
}
queue_trial new history 1
queue_trial old history 1
queue_trial old history 2
queue_trial new history 2
queue_trial old small 1
queue_trial new small 1
queue_trial new small 2
queue_trial old small 2
queue_trial new contention 1
queue_trial old contention 1
BENCH
printf '%s\n' "$report_root/results"
```

原测量的外部证据包 `local-queue-evidence.zip` 未随此仓库发布。持有该归档时，其中的 `queue-b4a87d8-074930` 保存本次所有 JSONL、执行计划、环境和表格。取出包后运行 `sha256sum -c manifest.sha256` 校验。`python3 depth_report.py queue-b4a87d8-074930` 从原始样本重算各表。旧方案另存在各自提交前缀命名的目录，未与最终版混合计算。

要单独复查唤醒，分别在 `c4ade433c010f747119e2ceea1cb762cc846116f` 和 `97c25cb81b63050b5fb7125c0c3fd615ec05d379` 的可信检出安装相应依赖，在各自根目录用同一测试环境运行以下命令，保留每次独立输出。

```bash
taskset -c 0,1 node --import tsx scripts/benchmark-scheduling.mjs --wake
```
