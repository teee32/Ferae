# 解析作业的连接池竞争

本诊断回答两个问题。执行中的权限复查占用多少次数据库连接？上传或取消在等待连接时，是否恰好有复查和索引事务占满池？只在临时目录修改测量入口，不改应用、处理器、迁移或产物。诊断结果独立于正式回归门槛。

## 回读

在仓库根目录执行。仅需 Python 3.10 或更新版本，无需数据库。`--per-job` 展开每项任务的领取、执行和权限复查。每次只读一个面板。

```bash
probe=scripts/lease-probe
python3 -B "$probe/check-lease-probe.py" --file docs/backend-benchmarks/lease-r-compiled.json
python3 -B "$probe/check-lease-probe.py" --file docs/backend-benchmarks/lease-r-fair.json --per-job
s=fa255ea875c740c92565be3f11001ff6a04c4614
python3 -B "$probe/check-lease-probe.py" --sha="$s" --file docs/backend-benchmarks/lease-s-compiled.json
python3 -B "$probe/check-lease-probe.py" --sha="$s" --file docs/backend-benchmarks/lease-s-fair.json
```

## 复测

使用独立、仅自己可访问的 Linux 测试机和普通用户。需要 CPU 0–3、Bash、Python 3.10+、Node 24、OpenSSL、Git、GNU coreutils、taskset、prlimit、PostgreSQL 17 和已安装的 pgvector、pg_trgm。临时实例用 trust，仅监听回环。确保 4398、55749、55750 无占用。测量串行执行。以下从包含本工具的分支根目录，检出被测的 R 正式版本。

```bash
set -euo pipefail
probe=$PWD/scripts/lease-probe
tmp=$(mktemp -d)
rev=ad87f52a279ec65c1bdbe54226f95f0a2b784318
git worktree add --detach "$tmp/app" "$rev"
(cd "$tmp/app" && unset NODE_ENV NODE_OPTIONS && npm ci && npm run build)
if ! command -v initdb >/dev/null; then export PATH="$(pg_config --bindir):$PATH"; fi
for panel in compiled fair; do
  bash "$probe/series-probe.sh" "--$panel" 3 --root "$tmp/app" --sha "$rev" \
    --out-parent "$tmp" | tee "$tmp/$panel.log"
  run=$(sed -n 's/^LEASE_OK=//p' "$tmp/$panel.log")
  test -n "$run"
  sample="$tmp/lease-r-$panel.json"
  python3 -B "$probe/check-lease-probe.py" --sha "$rev" --capture "$run" --write "$sample" > "$tmp/$panel.md"
  python3 -B "$probe/check-lease-probe.py" --sha "$rev" --file "$sample" | cmp - "$tmp/$panel.md"
done
```

改测另一构建时，先用该提交的完整 SHA 和独立已构建检出替换 `--root`、`--sha`，并使用新输出目录。回读时也须指定相同 SHA。实验入口只接受原始测量脚本摘要 `f42c07cc…` 与 `333f3bce…`，诊断副本应为 `9841f2a1…`，探针应为 `5eef39e7…`。若改变调用路径或 SQL，先核对分类和成功作业的阶段断言。

|面板|启动与 CPU|每进程 V8 老生代|应用池|PG 连接 / 共享缓冲|
|---|---|---|---|---|
|compiled|正式构建、上传端与 PG 均绑 0，外层监测绑 3|256 MiB|2|12 / 32 MiB|
|fair|tsx 源码、上传端与 PG 均绑 0、1|512 MiB|5|24 / 96 MiB|

compiled 保留原 `benchmark-limited.mjs profile --compiled --heap-256` 的实际亲和性、进程软硬限制和 RSS 采样断言。fair 保留原 `--fair`，无 PG 合计 RSS 采样。两个面板处理槽均为 1，禁用索引增强，每轮独立服务进程、独立空库。按原计划向两个项目提交 40 个长任务与 24 个短任务，索引期取消 1 个长任务。核对 63 份发布和 1 份未发布的取消，每项仅尝试一次。失败和未通过校验的轮次单独保留。采集脚本退出时关闭临时 PG，原始目录仍保留在本机。

## 读表

- 只包裹服务进程共用的 pg 池。一次取连接可能执行多条语句，按借用只计一次等待。`at → get` 从请求池到取得连接，含连接建立和 Node 被调度的时间。`get → end` 是持有连接时长。语句从调用 `client.query` 到回调或 Promise 完成，含网络、锁、数据库执行和 Node 回调调度。不同连接和语句的累计时间可以超过测量墙钟时间。
- actor 区分上传、取消、驱动查询、批量与交互领取、worker。认证属于请求发起方。`batch`、`interactive` 覆盖领取事务的全部 SQL，`claim` 只表示领取 CTE。成功领取按单槽顺序编号，空轮询编号为 0。`index` 包含暂存、发布锁和写入事务。`driver` 包括采集器为观察取消条件和排空所做的查询。
- `access` 只包含执行期的 heartbeat、document、revision 和合并形式 renew.access，独立于上传权限、取消前后查询及事务内的最终发布权限锁。单独的周期心跳也计入 heartbeat。成功解析的逻辑复查次数应为 4 加实际暂存批次数，分别对应进入执行、准备索引、每次暂存、发布前和退出执行。取消项不要求走完全部阶段。
- 原始相对时钟从服务启动 worker 前起算。按同机两个进程的 `performance.timeOrigin + performance.now()` 估算上传端零点并只保留差值。按该零点划分 `[0,1000)`、`[1000,8000)` 和其后，单位为毫秒。全部窗口另含上传前的首次领取。借用数按申请时刻，SQL 数按实际调用时刻。等待与持有累计值裁剪到窗口。完整时长分位使用最近秩。单独的“按 SQL 发起归窗”表列出该窗口发起的语句及其完整用时，领取 CTE 对应整个领取事务的取连接等待，只算一次。此表不与按实际区间裁剪的累计量相加。首秒 HTTP 按原计划发出时刻筛选。
- 满池时等待按每个等待者的时间累计。若同时有三项上传等待了 10 ms，则该区间贡献 30 ms。已借出连接计数达到池大小才计作满池，复查、索引与上传持有列可以重叠，不能相加。连接尚未交付或 Node 调度延迟时，池等待不一定在满池列中。
- 样本以 `fields` 描述的顺序保存连接及语句数组。只保存枚举、相对时间、计数、公开版本和合成输入校验值。服务输出不保留 SQL 文本、参数、业务 ID、URL 或绝对时间。只应提交校验器生成的 JSON。临时库、原始运行目录、日志与错误输出均留在测试机。

## 如何反证

先比较每项成功解析的复查次数、取连接等待及 SQL 在途时长。再观察满池时的上传等待有多少与复查占用重叠，复查自身等待有多少与同一任务持有索引连接重叠。若首秒复查很少，或满池复查重叠很少，直接争抢连接不足以解释该窗口的全部时延。若合并后仅减少 SQL 数量而每项等待、取消间隔和上传尾延迟没有同步改善，不能据此声称用户侧更快。合并语句也可能增加单次在途时间。最终仍需相同条件下不带探针的独立对照。两种资源配置同时改变了 CPU、池、堆、PG 和启动方式，不能将它们的差值单独归因于池大小。

### 采集完整性

解析领取只识别同时读取和更新 research_jobs 的语句。PDF 渲染的空轮询单列 pdf.claim，须在独立检查中可见。分类异常只在采集结束时报告。首轮探针只检查了公共的候选队列语法，把 PDF 轮询误识别成研究作业，导致驱动层出现取连接后无查询的记录。这批试采未用于计时结论。修正后在新实例重新采样，没有改动正式性能对照。
