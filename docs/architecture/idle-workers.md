# 空闲 Worker 的数据库轮询

**五秒空闲窗口的数据库调用由 156、153 次降至 51、57 次。** 在较低负载的独立复测中，应用与数据库合计占用从单核的 4.72% 降至 2.12%。轮询周期保持原值。

[第一轮整机测量](performance.md#空闲数据库调用)发现，增加 Agent 和外部执行器后，即使队列为空，数据库仍会反复开始和提交领取事务。这里对照两个后续提交，原报告中的测量数据保持不变。

- 改动前为 `ac5f86246332e34f9fc764abcb781ce94ab34145`，构建标识 `5d35b18a756f5559398fdbc0a3a87082c0d0f7c3456504e4ce6ef2fff945d350`。
- 改动后为 `659f68e9a11bc26a88b9463688434d7b83a52a2a`，构建标识 `806441fd0d19df7629afad9e4e3fa5e6b9068e3b2959f5265fea099fdd64c80f`。

## 何时可以跳过空事务

第一轮仍走完整领取流程。上次没有工作、此后也没有本机通知时，下一次轮询先用[一条只读查询](../../server/scheduling/idle.ts)确认是否可能有事可做。只有数据库明确返回 `false` 才跳过本轮领取和对应的取消扫描。返回 `true`、缺少结果或查询出错都走原路径。提示只对当前轮次有效，不缓存到下一轮，不授予任何权限。

| 消费者 | 检查范围 | 默认空闲等待 |
|---|---|---:|
| [研究队列](../../server/research/worker.ts) | 各自队列的 `queued`、`running`、`waiting_authorization` | 1,000 ms |
| [外部执行器](../../server/runs/executor.ts) | 外部队列相同三种状态，另含任意非空 `executor_runs.cancel_due_at` | 400 ms |
| [Agent](../../server/platform/orchestration/worker.ts) | `running`、`unknown`、`paused` 的组，另含任意非空 `agent_tasks.cancel_after` | 500 ms |

- 研究队列在查询前记下通知序号。若提交发生在查询期间，等待时会发现序号已变化，直接进入下一轮。外部执行器先按原策略轮换绑定。Agent 保留本机唤醒标记与定期撤权清理。
- 时间、授权、预算、绑定和可领取性仍由原事务判定。未到期的重试、尚有租约的任务、授权等待和暂停组也会触发完整检查。任务已经进入终态，仍可能有未送达的停止请求。两个取消条件都独立于工作状态。
- [预算锁](../../server/scheduling/budget.ts)与锁后的资源统计继续用不同语句。一个等待锁的事务必须在获得锁后看到刚提交的预留。[任务领取](../../server/research/jobs.ts)继续使用行锁、数据库时钟和原租约校验。遇到有效候选时，仍需原授权检查、轮转、取消确认与发布保护。
- 新工作从其他进程到达、已有延迟任务或其他进程长期持有租约时，空闲轮询可能多一次往返。实验未衡量大量待授权或远期重试的额外开销。连续已有工作及本机通知无需等下一次定时器。

## 测量条件

两个版本分别从提交归档编译，验证运行时发行标识。服务端只改动三份 Worker 源码和一份新增查询模块，依赖锁与原生程序相同。使用 Linux x86-64、Xeon Platinum 8573C、Node.js 24.22.1、PostgreSQL 17.12、pgvector 1.0.0 和 pg_trgm 1.6。应用、数据库固定在逻辑核 3、4。整机 CPU 采样器固定在核 2。宿主 cgroup 额度为四核、16 GiB，其他构建、浏览器验证与大文件组装可能同时进行。为本实验运行了独立 PostgreSQL，开启同步提交、全页写及 fsync，64 MiB 共享缓冲。应用连接池 12，处理器和批处理各一槽，Node 旧生代上限 256 MiB。

### 五秒窗口内的数据库调用

用同一份 [measure-ferae-idle.mjs](../../scripts/measure-ferae-idle.mjs) 运行五种配置，每个窗口均为新进程与新建 schema。应用开始监听后等待 900 ms，再统计应用连接池 `query` 调用，包括事务起止。按正序、反序各一次。所有模式仍运行上传维护，执行器目录相同。

| 启用的消费者 | 改动前，两次调用数 | 改动后，两次调用数 |
|---|---:|---:|
| 仅 API | 25 / 25 | 25 / 25 |
| API 与研究队列 | 65 / 65 | 35 / 35 |
| API 与 Agent | 65 / 65 | 35 / 35 |
| API 与外部执行器 | 73 / 70 | 36 / 37 |
| 全部开启 | 156 / 153 | 51 / 57 |

全开两次合计从 309 降至 108，减少 65.0%。实际窗口在 5,000–5,047 ms 之间，定时器边界和首次上传清理会影响计数，不能将精确百分比直接外推。旧版全开的 `BEGIN` 分别为 39、38 次，新版为 5、6 次。第一组新版样本没有记录到上传清理的 `UPDATE` 和 `DELETE`。仅看两版都包含清理的第二组，仍从 153 降至 57。

### 独立的空闲 CPU 对照

交替运行两版 `dist-server/index.js`，每版四次。每次启用全部 Worker，迁移新 schema，等生产进程通过 `/health`，再预热五秒。随后二十秒不发 HTTP 请求，也不挂载 SQL 计数器。同一时段没有在本实验的 PostgreSQL 上运行其他任务。

沿用[进程树采样器](../../scripts/benchmark-processing-matrix.resources.mjs)，每 50 ms 从 Linux `/proc` 读取进程 CPU 和 RSS。系统记账精度为 10 ms。应用与数据库分别统计，外部采样器不计入两者。按每版 CPU 时间总和除以该版实际测量时长得到单核占用。后两列来自共享 cgroup 的 `cpu.stat`，包含其他构建和任务。限流统计按所有受限调度队列累计，只用于显示资源竞争程度。

同一对照流程跑了两组。第一组在其他任务并行时进行，第二组将主要构建、模型和浏览器测试移出测量窗口。每组按「改动前、改动后、改动后、改动前」连续执行两遍，表格内编号相同的两次为一对。

#### 同机其他任务并行

| 运行顺序 | 窗口 ms | 应用 CPU ms | 数据库 CPU ms | 应用末 RSS MiB | 共享 cgroup 用核 | 限流累计 ms |
|---|---:|---:|---:|---:|---:|---:|
| 改动前 1 | 20036 | 420 | 490 | 146.1 | 1.55 | 0 |
| 改动后 1 | 20039 | 440 | 200 | 146.1 | 2.73 | 564 |
| 改动后 2 | 20120 | 480 | 320 | 145.8 | 3.37 | 3221 |
| 改动前 2 | 20061 | 1360 | 840 | 146.4 | 3.79 | 7689 |
| 改动前 3 | 20039 | 1440 | 1240 | 146.4 | 2.70 | 1323 |
| 改动后 3 | 20085 | 600 | 310 | 146.4 | 2.88 | 1296 |
| 改动后 4 | 20033 | 620 | 490 | 144.7 | 1.71 | 124 |
| 改动前 4 | 20177 | 820 | 870 | 147.5 | 2.57 | 425 |

| 进程树 | 改动前 CPU ms | 改动后 CPU ms | 改动前单核占用 | 改动后单核占用 |
|---|---:|---:|---:|---:|
| 应用 | 4040 | 2140 | 5.03% | 2.67% |
| PostgreSQL | 3440 | 1320 | 4.28% | 1.64% |
| 合计 | 7480 | 3460 | 9.31% | 4.31% |

#### 较低负载时段

| 运行顺序 | 窗口 ms | 应用 CPU ms | 数据库 CPU ms | 应用末 RSS MiB | 共享 cgroup 用核 | 限流累计 ms |
|---|---:|---:|---:|---:|---:|---:|
| 改动前 1 | 20033 | 410 | 410 | 145.5 | 0.47 | 0 |
| 改动后 1 | 20030 | 260 | 200 | 146.7 | 0.50 | 0 |
| 改动后 2 | 20027 | 250 | 150 | 145.1 | 0.51 | 0 |
| 改动前 2 | 20048 | 530 | 510 | 145.8 | 0.59 | 0 |
| 改动前 3 | 20024 | 490 | 430 | 146.3 | 0.47 | 0 |
| 改动后 3 | 20055 | 240 | 230 | 145.9 | 0.50 | 0 |
| 改动后 4 | 20032 | 220 | 150 | 144.7 | 0.50 | 0 |
| 改动前 4 | 20033 | 460 | 540 | 145.4 | 0.46 | 0 |

| 进程树 | 改动前 CPU ms | 改动后 CPU ms | 改动前单核占用 | 改动后单核占用 |
|---|---:|---:|---:|---:|
| 应用 | 1890 | 970 | 2.36% | 1.21% |
| PostgreSQL | 1890 | 730 | 2.36% | 0.91% |
| 合计 | 3780 | 1700 | 4.72% | 2.12% |

### 如何理解结果

保留空闲提示。较低负载时八个测量窗口内，共享 cgroup 平均用核为 0.46–0.59，未记录到限流。每版合计测量约 80.14 秒。四对数据中，应用与数据库 CPU 各自每对均下降。按实际时长计算，应用单核占用减少 48.7%，数据库减少 61.4%，合计减少 55.0%。

其他任务并行时，两棵进程树合计单核占用从 9.31% 降至 4.31%。各窗口的竞争情况差异较大。首对应用 CPU 从 420 增至 440 ms，其余三对下降。同机负载、进程启动后的后台维护和计时窗口都会影响结果。两组结果都支持减少空队列的 CPU 开销，不能将下降比例当作生产容量保证。空闲末 RSS 范围重叠，没有明确的内存改善证据。

### 大量完成记录下的查询计划

在独立 schema 中写入已完成的 50,000 个 Agent 组、20,000 个作业（四条队列各 5,000）、5,000 个 Agent 任务和 5,000 个执行器记录。对四张表执行 `ANALYZE`，直接取得 `mayHaveWork` 发给数据库的语句和参数，分别执行一次 `EXPLAIN (ANALYZE, BUFFERS)`，并验证四项查询均返回 `false`。

| 提示 | 实际选用的索引 | 共享缓冲命中 | 执行 ms |
|---|---|---:|---:|
| Agent | `agent_groups_schedule`、`agent_tasks_cancellation` | 2 | 0.034 |
| 外部执行器 | `research_jobs_claim`、`executor_cancel_due` | 5 | 0.038 |
| 批次 | `research_jobs_claim` | 4 | 0.025 |
| 交互 | `research_jobs_claim` | 4 | 0.024 |

本次均未顺序扫描，执行阶段的共享缓冲读取计数为零。Agent 的组状态条件与 [050 的局部索引](../../server/migrations/050-agent-groups.sql) 匹配，取消条件与该迁移及 [068 的局部索引](../../server/migrations/068-executor-cancellation-due.sql) 匹配。已有索引足以覆盖这批完成记录。单次热页计划只说明当前数据分布，积压任务、统计信息、死元组和数据库版本都会影响实际计划。

## 业务验证

使用提交 `659f68e` 的[整机探针](../../scripts/measure-ferae.mjs)对两版运行 `--smoke`。每版均通过实际 HTTP 的 16 MiB 分片断点重启与原件校验、四路订阅与取消、两份原件的六个解析和索引任务、检索、原文分页和进度核验。此处只判定功能，不用冒烟流程推断交互吞吐。

新实现通过以下 111 项真实数据库与调度测试，无跳过。

- [空闲专项](../../tests/v2/idle-workers.test.mjs)覆盖否定结果与通知竞态、提示失败、延迟任务、授权等待、租约重新领取、终态外部任务的取消、Agent 暂停与终态回执。
- 现有队列、预算、租约与执行器测试覆盖多个进程竞争、项目轮换、老任务等待资源、两实例停机、过期租约与旧持有者发布拒绝、撤权后仍保留的本地预算和丢失回执的取消重试。
- Agent 套件覆盖四个任务重叠运行、不同组公平领取、取消堵塞不妨碍独立任务、私有组权限、崩溃重领和外部回执去重。

## 复测

需要与数据库同一 PID 命名空间的 Linux 主机、Node.js 24、Rust 1.91.1、Poppler、`taskset` 和可读的 cgroup v2。准备专用 PostgreSQL 17 实例，数据库名以 `_test` 结尾，公共 schema 内只装 pgvector、pg_trgm 扩展，不连接其他数据库客户端。把 `DATABASE_URL` 指向该空白库的 `postgresql://127.0.0.1` 回环地址，连接串不带附加参数。不得使用生产库或服务密钥。

在有 Git 历史的干净检出执行。为两份源码分别设置下列 `sha`，每次使用新的目录和新报告文件名。示例核号需改为本机实际允许的核。两次发行物使用同一套原生源码。本次通过 `--prebuilt-native` 复用同一份已核对的原生二进制和许可清单。此处从源码完整构建，编译平台或工具链变化可能改变发行摘要。

```sh
npm ci
export VIBE_INTEGRATION_TESTS=1
sha=ac5f86246332e34f9fc764abcb781ce94ab34145
# 第二份归档使用 659f68e9a11bc26a88b9463688434d7b83a52a2a
candidate=$(mktemp -d)
git archive "$sha" | tar -xf - -C "$candidate"
export FERAE_REVISION="$sha"
(cd "$candidate" && npm ci && npm run build)
mkdir -p work/benchmarks
for mode in off research agent executor all all executor agent research off
do
  taskset -c 3 node --max-old-space-size=256 scripts/measure-ferae-idle.mjs \
    --candidate "$candidate" --mode "$mode"
done > "work/benchmarks/$sha-idle.jsonl"
taskset -c 2 node scripts/measure-ferae.mjs --candidate "$candidate" --smoke \
  --app-cpus 3 --report "work/benchmarks/$sha-smoke.json"
```

集成测试在修改后的检出执行。这组命令使用 Bash 展开文件名。另建一次性测试库，设置其 `DATABASE_URL`，保留 `VIBE_INTEGRATION_TESTS=1`。运行结束后清理测试库、数据目录与一次性归档。

```sh
export NODE_ENV=test DATA_DIR="$(mktemp -d)"
node --import tsx --test --test-concurrency=1 \
  tests/v2/{queue-availability,local-scheduling,job-lease,platform-orchestration-dispatch}.test.ts \
  tests/v2/{executor-bindings,executor-revocation,queue-budget-peers,idle-workers}.test.mjs \
  tests/v2/platform-orchestration-{db,interruption,receipts,review}.test.ts
```

<details>
<summary>复现单次生产进程空闲采样</summary>

从仓库根目录运行，保持 `candidate`、`FERAE_REVISION` 对应同一版归档。每次只运行一个实例，交替顺序见上表。代码中的核号与命令行核号、数据库绑定核需一起调整。采样只测新进程启动、通过健康检查并预热之后的二十秒。

```sh
taskset -c 2 node --input-type=module - "$candidate" <<'NODE'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { verifyRelease } from './scripts/release.mjs';
import { postmaster, sample } from './scripts/benchmark-processing-matrix.resources.mjs';

assert.equal(process.env.VIBE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const url = new URL(process.env.DATABASE_URL);
assert.ok(url.protocol === 'postgresql:' && url.hostname === '127.0.0.1' &&
  /^\/[A-Za-z0-9_]+_test$/.test(url.pathname) && !url.search && !url.hash);
const root = resolve(process.argv[2]);
const release = await verifyRelease(root);
assert.ok(release.git_sha && release.dirty !== true);
const schema = 'idle_cpu_' + randomUUID().replaceAll('-', '');
const admin = new pg.Client({ connectionString: url.href, statement_timeout: 30000 });
const clean = new AsyncDisposableStack();
let metrics;
try {
  await admin.connect();
  clean.defer(() => admin.end());
  const { rows: [info] } = await admin.query(`SELECT pg_backend_pid() pid,
    (SELECT count(*)::int FROM pg_tables WHERE schemaname='public') n,
    (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type='client backend' AND datname IS NOT NULL AND pid<>pg_backend_pid()) others`);
  assert.equal(info.n + info.others, 0, 'Use a dedicated idle PostgreSQL instance');
  const pgRoot = postmaster(info.pid);
  await admin.query('CREATE SCHEMA ' + schema);
  clean.defer(() => admin.query('DROP SCHEMA ' + schema + ' CASCADE'));
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const data = await mkdtemp(join(tmpdir(), 'ferae-idle-cpu-'));
  clean.defer(() => rm(data, { recursive: true, force: true }));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = String(socket.address().port);
  await new Promise(done => socket.close(done));
  const origin = 'http://127.0.0.1:' + port;
  const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC', TMPDIR: data,
    NODE_ENV: 'production', HOST: '127.0.0.1', PORT: port, PUBLIC_ORIGIN: origin,
    RUN_WORKER: 'true', DATA_DIR: data, DATABASE_URL: url.href, MASTER_KEY: randomBytes(32).toString('base64'),
    INDEX_ENRICHMENT_ENABLED: 'true', DATABASE_POOL_SIZE: '12', VIBE_BATCH_SLOTS: '1', VIBE_PROCESSING_SLOTS: '1' };
  const app = spawn('taskset', ['-c', '3', process.execPath, '--max-old-space-size=256', 'dist-server/index.js'],
    { cwd: root, env, stdio: 'ignore' });
  const closed = once(app, 'close');
  clean.defer(async () => {
    const timer = setTimeout(() => app.kill('SIGKILL'), 15000);
    try { app.kill('SIGTERM'); assert.deepEqual(await closed, [0, null]); }
    finally { clearTimeout(timer); }
  });
  const start = performance.now();
  for (;;) {
    assert.ok(app.pid && app.exitCode === null && performance.now() - start < 60000);
    const response = await fetch(origin + '/health', { signal: AbortSignal.timeout(3000) })
      .catch(e => { if (e.cause?.code !== 'ECONNREFUSED') throw e; });
    if (response) { assert.equal((await response.json()).status, 'ok'); break; }
    await delay(30);
  }
  await delay(5000);
  const affinity = async pid => (await readFile('/proc/' + pid + '/status', 'utf8')).match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
  const cpus = await Promise.all([process.pid, app.pid, pgRoot].map(affinity));
  assert.deepEqual(cpus, ['2', '3', '4']);
  const cgroup = async () => Object.fromEntries((await readFile('/sys/fs/cgroup/cpu.stat','utf8')).trim()
    .split('\n').map(row => row.split(' ')).map(([k,v]) => [k,Number(v)]));
  const before = await cgroup();
  const started = new Date().toISOString();
  const stop = sample(app.pid, pgRoot, join(root, 'dist-server/native/vibe-processing-worker'));
  await delay(20000);
  const { points, ...window } = stop();
  const after = await cgroup();
  metrics = { git_sha: release.git_sha, build_id: release.build_id, started, cpus, ...window,
    cgroup_cpu_us: after.usage_usec - before.usage_usec,
    cgroup_throttled_us: after.throttled_usec - before.throttled_usec, app_end: points.at(-1).application.rss };
} finally { await clean.disposeAsync(); }
assert.deepEqual(await verifyRelease(root), release);
console.log(JSON.stringify(metrics));
NODE
```

</details>
