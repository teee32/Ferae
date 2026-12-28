# 按模块比较持久导入与处理器

这组实验回答两个问题。相同处理槽下，换掉某一项处理器会怎样影响完整导入？同一版本的原件经适配器处理，切分、AST 解析和绑定各花多少时间？本脚本独立于[千文件基准](processing-import-scale.md)和[混合阅读基准](processing-mixed-performance.md)，三者必须分别验收。

## 当前 Ferae 发行物的配对比较

只比较同一发行物的 TypeScript 和 Rust 时，按[当前测量条件](architecture/performance.md#复现)准备独占的本机 PG 测试库，显式设置不含查询参数的回环 `DATABASE_URL`，库名以 `_test` 结束。使用 Node 24、Rust 1.91.1、Poppler、curl、taskset、可读的 Linux `/proc` 与 cgroup v2。确保应用、观察器和数据库在同一 PID 命名空间。根据实际允许的核号调整命令。

```sh
npm ci
npm run build
npm run release:verify
export VIBE_INTEGRATION_TESTS=1
mkdir -p work/benchmarks
node scripts/benchmark-processing-matrix.corpus.mjs --fetch --corpus work/performance-corpus
taskset -c 2 node scripts/benchmark-processing-matrix.mjs --candidate . \
  --corpus work/performance-corpus --compiled --paired 4 --pilot \
  --app-cpus 3 --report work/benchmarks/paired.json
```

`--paired` 接受 2、4、6 或 8 轮，配合 `--compiled` 及 `--smoke` 或 `--pilot`，不传 `--baseline` 与 `--arms`。每轮交替先后，B 将五项都设为 `legacy`，J 将五项都设为 `rust`。驱动核对发行清单及随包工作进程摘要，每轮检查原文、块 ID、定位、指纹、算法版本和队列固定计划。`--pilot` 每组每轮 23 份输入，`--smoke` 每组每轮 13 份，二者均需固定语料。小规模对照无法覆盖千文件、全部冷热轮次或阅读负载。

## 对照组

| 组 | 应用代码 | 显式启用的 Rust 模块 |
| --- | --- | --- |
| A | 指定的既有基线 | 保留基线默认值，断言实际选择全为 TypeScript |
| B | 候选 | 无，显式选择全 TypeScript |
| C | 候选 | 文件装配 |
| D | 候选 | 文本拆分 |
| E | 候选 | 结构绑定 |
| F | 候选 | 文件装配、文本拆分 |
| G | 候选 | 文件装配、文本拆分、结构绑定，与原千文件实验实际调用的三项一致 |
| H | 候选 | 设置 `VIBE_PROCESSING_POLICY=auto`，清除显式模块覆盖，逐份记录实际计划 |
| I | 候选 | EPUB 和 PDF 文字转换，各自只处理对应格式 |

先比较 A 和 B，记录版本差异。C 至 I 分别与 B 比，不能把 A 和候选之间的数据库、调度等变化算作 Rust 收益。I 的两种转换使用不同输入，分别看 `epub_and_ranges`、`pdf_bbox` 和 `pdf_blocks`。本组两份小型 PDF 的普通导入均走 PDF.js。Poppler 的逐页 bbox XML 由父进程对已校验的许可样本一次生成，所有组收到相同字节，转换耗时不含 Poppler 启动和执行。这里不测大 PDF 服务、OCR 或渲染。

## 复现

以下 A–I 对照用于比较两个版本，区别于上面的单发行物配对。先设置 `BASELINE_CHECKOUT` 和 `CANDIDATE_CHECKOUT` 为两份本机可信检出的绝对路径。

使用同一台 Linux 机器、Node 24、Poppler 的 `pdfinfo` 和 `pdftotext`、本机独占且同 PID 命名空间的 PostgreSQL 测试实例。保留 pgvector、pg_trgm 和真实持久化配置。为两个独立检出目录按各自锁文件安装依赖并分别执行 `npm run build`。候选使用 `cargo build --release --locked --workspace` 构建的实际工作进程。基准入口只需在一个检出目录存在。正式测量要求两个工作树都干净且提交不同。先按[测试库说明](processing-import-scale.md)准备独立实例，仅使用名称以 `_test` 结束的专用空库。不要向生产实例运行。提供本机回环地址的 `DATABASE_URL`，不带查询参数。

```sh
export VIBE_INTEGRATION_TESTS=1
node scripts/benchmark-processing-matrix.corpus.mjs --fetch
node scripts/benchmark-processing-matrix.corpus.mjs
taskset -c 4 node scripts/benchmark-processing-matrix.mjs \
  --app-cpus 0,1 --compiled --baseline "$BASELINE_CHECKOUT" --candidate "$CANDIDATE_CHECKOUT" \
  --worker "$CANDIDATE_CHECKOUT/target/release/vibe-processing-worker" \
  --arms ABCDEFGHI --heap-mib 192 \
  --report work/benchmarks/processing-matrix/final.json
```

根据实际设备选择 CPU 编号。上例将父进程观察器固定在核 4，并在应用进程启动前通过 `--app-cpus 0,1` 将其与后代固定在核 0 和 1。省略该选项时应用继承父进程的亲和性。记录观察器、数据库及每轮应用进程的实际 CPU 分配，比较期间保持一致。两个脚本都接受 `--corpus <目录>`，默认为 `work/processing-corpus`。仅显式 `--fetch` 会调用 curl 访问公开 HTTPS 源。已有文件、下载结果和实际输入均须通过长度和 SHA-256 校验。若上游重新生成电子书，恢复原始授权字节，脚本不会更新基线。不要提交第三方文档或把它们放进公开结果包。

- 正式比较使用 `--compiled`。两边分别载入对应的 `dist-server/*.js`，不加载 tsx。运行前后核对两个检出目录的提交、干净状态、发行清单中的服务端版本以及旧包可能带有的 Web 标识、构建 ID、关键源码与编译模块摘要、脚本和工作进程摘要。不传该参数时，两边都从源码经 tsx 执行，仅适合作为开发诊断。大模块的内联源码映射会增加内存开销。
- `--smoke` 只检查流程和兼容性，每组一轮，三份小 Markdown 和其他格式样本，无跨块大文件。只有该模式可以用 `--arms A` 单独检查指定基线。
- `--pilot` 每组一轮，十二份小 Markdown 和全部其他样本，适合估算开销。
- 未提供这两个选项时，每组跑三次完整批次及五次全新进程的小 Markdown。每轮轮换顺序。上例限制 V8 老生代为 192 MiB，另可选 256 MiB。老生代限额不等同于总内存限额。
- 自动计划实现之前可运行 `--arms ABCDEFGI`。报告只包含实际选择的组。H 缺少策略实现时失败，不能用 B 代替。
- 每次使用新的报告路径。父进程每轮更新 JSON，退出失败会留下失败状态和已完成样本。检查 `status`、`profile`、`arms`、所有轮次和身份信息，单独的 `passed` 只代表所选运行与断言成功。

## 输入与校验

完整批次有 64 份不同的小 Markdown，另有中型和大型 Markdown、中英文混合、含 BOM、CRLF、组合字符、双向文字、ZWJ 与 Emoji 的 Unicode、带引号的 CSV、TeX、超过 8 MiB 分块边界的传感器 CSV。公开输入包括[固定语料](processing-corpus.md)中的《爱丽丝梦游仙境》EPUB 和 W3C WAI PDF，以及下列论文和从该 PDF 抽取的原文。抽取文本单独保存为 Markdown 输入，以便覆盖真实科研文字的切分和绑定。报告的 `corpus` 给出每份输入字节数、SHA-256 和每页 XML 摘要。

Zijie Zhao、Maxime Marin，2019，[A MATLAB toolbox to detect and analyze marine heatwaves](https://joss.theoj.org/papers/10.21105/joss.01124)，JOSS 4(33), 1124，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。原 PDF 保持不变，抽取版经 `pdftotext -enc UTF-8 -nopgbrk` 转为文本。PDF 共 134,115 字节，SHA-256 为 `b106869ec0acc096d7025d3b17f4e11600cad4ac669bb9ab11a9313dc76a8917`。

每组通过生产上传存储、分块流、装配器、持久队列和真实 SQL 发布。核对上传与各任务固定的计划、成功尝试数、所有原件、精确 JSON 指纹、逐块 ID、原文与定位、结构和词法增强。数据库的修订 UUID 每次不同，先按本轮真实 UUID 独立复算 ID 和指纹，再用统一修订 UUID 对比各适配器逐字节序列化结果。EPUB 同时校验历史 99 个原文块、830 个结构节点和既有指纹。另测跨 UTF-16 代理对切分、错误处理版本、错误块重传和整件摘要不匹配，确认错误装配没有留下资料、修订或任务，临时产物与保留空间均释放。故障注入和复核在正式计时之外。原千文件基准仍保留其计时内故障恢复断言。

## 计时与解释

每次使用新的进程、模式和私有数据目录。上传与处理各一个槽，连接池 12，处理器池 1。先用单份小 Markdown 预热，再由单个调用者依次保存全部原件，随后启动真实研究工作进程，等待该批所有解析、结构和词法任务成功并停止工作进程。这样可隔开装配和解析。排队时间含有意延后启动的间隔，不能当作混合负载的等待延迟。冷进程组只测一份小 Markdown，无预热。应用和数据库页缓存保持现状。

| 报告字段 | 测量边界 |
| --- | --- |
| `pipeline` | 从第一份原件准备至全部任务完成并关闭工作进程。含队列观察轮询，排除迁移、热身、复核和故障注入 |
| `pipeline.*.leased_assembly_publish` | 完整的 `processNextUpload` 调用，含领取、权限、同步、整件摘要、装配、原件发布、任务建立和提交。TS 装配未单独导出 |
| `jobs` | 每个持久任务的等待与成功尝试时间，来自 PostgreSQL 实际时间戳 |
| `first_replay` | 发布后第一次以已存计划在原件上重放适配器。校验与 SQL 不计入各阶段 |
| `warm_replay` | 在第一次重放之后测量。常规输入三轮分配 7、7、6 次，共 20 次。小 Markdown 逐份测一次，跨块 CSV 每轮一次。分词按至多 32 块一批，PDF 转换按页统计 |
| `resources` | 仅覆盖持久流程。外部父进程每 50 ms 读取 Linux 进程树，分别记录应用及后代、数据库及后代。RSS 累加可能重复计算共享页，短峰值与进程末尾计数可能漏采 |
| `process_lifetime_ms` | 完整子进程寿命，含迁移、运行时初始化、重放、校验和失败路径，不能当作导入耗时 |

每段的 `node_cpu_ms` 只计算 Node 进程 CPU。Rust CPU 计入应用树，数据库单列。另按实际可执行文件路径识别 Rust 子进程，`resources.rust` 是应用树的子集。`read_bytes` 和 `write_bytes` 为内核存储层计数，`rchar`、`wchar`、`syscr`、`syscw` 包括管道等逻辑 I/O。取不到的字段保留空值。`wal_bytes` 使用前后 WAL 插入位置之差，包含实例内其他活动，所以需要独占测试实例。GC 和事件循环观测也只覆盖持久流程。不要把相互包含的阶段、适配器重放和进程寿命加总。

`summary` 采用最近秩，列出样本数、中位数、P95、最小值和最大值。P99 仅在至少 100 个样本时提供。三轮完整批次的 P95 为最大值，五轮冷进程也一样。保留每轮原始样本并检查波动。只有指定主要处理指标改善至少 20%、超过测量噪声，且同等混合负载下阅读和搜索 P95 退化均不超过 10%、全部兼容性验证通过，才可考虑切换默认处理器。

`round_comparison` 列出各轮中位数和二者跨轮中位数的降幅。正数表示减少，负数表示增加。`all_round_medians_lower` 仅在至少三轮时判断候选各轮中位数的最大值是否低于对照最小值。它描述实测范围，不是统计显著性检验。只有完整跑完所有组和冷热轮次，`complete_matrix` 才为真。

## 单独验证并发正确性

使用另一套空的本地测试库，在性能测量窗口之外运行。

```sh
VIBE_INTEGRATION_TESTS=1 VIBE_MATRIX_CHECKOUT="$CANDIDATE_CHECKOUT" \
  node --import tsx --test scripts/benchmark-processing-matrix.fences.mjs
```

该脚本执行独立的受控竞争实验。一个项目提供编辑权限，另一个项目路径限定任务范围。通过 PostgreSQL 的阻塞进程列表确认发布者在等待，再提交用户停用、编辑权降级、中间成员关系撤销、祖先移动或移除项目关联，核对原索引仍完整。另检查无关项目的行锁不会阻塞授权、已过期的执行器不能在等待未改写的行锁之后续租或提交、旧增强任务中断后能恢复当前指纹、项目轮换、多消费者互斥和长期等待的增强任务取得进展。

租约故障检查先确认正常领取的剩余租期大于 55 秒，再模拟仅剩一秒。该故障注入只发生在一次性测试模式内，既不改变生产配置，也不参与吞吐或延迟统计。冲突补排场景需同时持有两个小任务的有效租约，配置双槽。四个并行消费者只领取和完成任务，传入模拟双核四槽的调度预算，使用真实数据库行锁和租约，无模型请求。部分用例专门检验候选应消除的旧问题，历史基线失败须单独记录。

### 多申请人先后发布同一修订

另起一次性数据库，保持与前一组相同的环境设置，运行 `node --import tsx --test scripts/benchmark-processing-matrix.recovery.mjs`。此组使用仅需词法增强的 CSV，避免由其他结构任务偶然补齐。旧编辑者持有词法任务时，所有者用独立的固定计划完成相同或不同指纹的解析。停用旧账户或撤销其唯一编辑权，再连续两次重启工作进程。逐条核对任务归属、计划、状态、词法数据和原件。原任务不得转移给其他用户。另有两个阴性对照，覆盖没有后继解析、两个账户都被停用。后一组均不应有新发布。

### 持续新建项目时的轮换

在另一套测试库上以相同环境运行 `node --import tsx --test scripts/benchmark-processing-matrix.project-churn.mjs`。同一个用户的既有项目先获得一次服务，该项目已有第二个任务在等待。随后每轮新建一个项目，提交一份普通任务并实际领取和完成下一项。连续 32 轮后停止新增，检查 33 项任务各被领取一次。受控的合成就绪任务无需执行解析或模型。新入队的增强任务应先让普通任务执行，已等待两小时的增强、普通或编译任务均应在停止新增项目之前获得一次服务。此测试只检查有限序列的调度顺序。

### 装配分块边界

参见[五轮边界结果与候选取舍](processing-assembly-results.md)。本组使用独立入口和相同的真实数据库前置条件。准备候选的干净生产构建及同源 release 工作进程，指定新的输出路径。可将 `CANDIDATE_WORKER` 设为 `"$CANDIDATE_CHECKOUT/dist-server/native/vibe-processing-worker"`。无需下载任何文档。

```sh
VIBE_INTEGRATION_TESTS=1 taskset -c 4 node scripts/benchmark-processing-assembly.mjs \
  --candidate "$CANDIDATE_CHECKOUT" --worker "$CANDIDATE_WORKER" \
  --app-cpus 0,1 --arms BCH --rounds 5 \
  --report work/benchmarks/processing-matrix/assembly.json
```

- B、C、H 分别使用候选显式 TypeScript、仅 Rust 文件处理和自动选择。支持 `BC`、`BH`、`BCH`。遇到不支持自动策略的版本，应选 `BC`。报告记录每次实际计划和二进制摘要。
- 使用 `assemblyCsv(bytes)` 生成完整 ASCII CSV，尺寸依次为 8 MiB 减一字节、8 MiB、8 MiB 加一字节、16 MiB、32 MiB。上传分块大小保持生产默认值 8 MiB。每轮轮换尺寸，同一尺寸的组序也随轮次轮换。支持三轮或五轮。`--smoke` 只检查边界两侧各一份、每组一次，供诊断。
- `reused_chunk` 对比就绪分块和已发布原件的设备号、inode，`chunk_promotions` 汇总直接移动的次数。不记录具体文件号和路径。多块装配必须产生独立文件。身份读取位于装配资源采样窗口之外，首次检查计入上传到发布的总耗时。
- 每个尺寸、组和轮次单独启动一个应用进程，使用新建的数据库模式和私有目录。连续两次上传相同的字节，保留两份独立原件。首次和复用分别统计。首次包含该进程第一次装配时的按需初始化。候选选到 Rust 时，检查该进程的父子关系、可执行文件及启动时间，确认第二次使用相同工作进程。操作系统缓存保持现状。
- `leased_assembly_publish_ms` 为真实 `processNextUpload` 的墙钟耗时，含领取、固定处理计划、完整性校验、装配、文件同步、提交原件及新建解析任务。原件分块写入、收据复核和故障注入均在该指标之外。单独记录外部采样、WAL 和 Node CPU。`through_publication_ms` 从创建上传会话前至该调用返回，包含分块传输和 `observer_setup_ms` 采样握手，不含数据生成、整件客户端摘要或 HTTP。本组只验证解析任务已持久入队，不执行解析和增强。上传指标不能代替全文索引完成耗时或混合阅读 P95。
- 单独复算每件原件 SHA-256，逐字节比较并在清理后再次校验。重试创建、重复分块和重复完成必须幂等，变更同键请求必须拒绝。在测量之后注入错误整件摘要和一次发布事务回滚。后者由一次性测试模式的触发器在三项正式记录均已写入、提交尚未完成时中断，借助不随事务回滚的序列确认触发。所有失败均不得多出资料、修订或任务，清理后只保留两份成功的原件。
- 原始报告保留所有独立样本。每个尺寸和冷热条件下仅有 3 或 5 个样本，最近秩 P95 等于最大值，不提供 P99。相对 B 的降幅使用各自中位数，`ranges_separate` 表示当前组最慢的实测装配仍比 B 最快的一次更快。该字段仅供观察。
