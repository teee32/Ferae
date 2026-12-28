# 2 GiB 上传、分页和索引复验

Ferae 的单份原件上限是 2,147,483,648 字节。对比拆成三段，分别验证分片与合并、独立 PDF 服务、带 PostgreSQL 的解析与公开查询。不同阶段的墙钟时间具有不同起止点，不能相加推算并发吞吐。面向客户端的续传协议见[上传指南](../frontend/uploads.md)，选型的完整语料和混合负载见[性能记录](performance.md)。

## 输入和环境

固定样本由 [PDF 生成器](../../scripts/test-large-pdf.mjs) 产生，`--seed 20261228` 控制 xorshift32 图像流。共 256 页，包含可检索文本、真实 RGB 图像和有限的填充，完整 SHA-256 为 `148db2a0cb42fbf73d7a2847f55feb65f344a83a2e4fa121878ac1f7b1c3fd9b`。第二个不带种子的历史样本与它一样大，摘要为 `50691097e581eba98a77472b5e4e7f831a736f56796c7d1e885161699f7d345e`。随机样本只在同一原件上作成对比较。

Linux x86-64，Xeon Platinum 8573C，Node 24.22.1，Rust 1.91.1，宿主 Poppler 25.03.0。固定样本的本机比较绑定两个逻辑 CPU，读取 tmpfs 输入，保留操作系统页缓存。机器还运行独立验证任务。各阶段争用主机 I/O、内存和 CPU 额度，数值反映此测试环境。用于容量规划前，请在目标磁盘和隔离资源下复跑。
## 分片上传、重建应用与下载

本机 PostgreSQL 17.12。使用同一私有测试库的独立 schema，单客户端每片 8 MiB、最多两片并发，Node 老生代上限 256 MiB。依次运行 TS、Rust、Rust、TS、TS、Rust。每轮在第 128 片后关闭并重建 Fastify 实例，继续原会话，重复请求完成并将下载流重新计算 SHA-256。每轮共 256 片，最大请求体 8,388,608 字节，处理计划未变，只有一次修订写入和一个解析任务。这里重建的是应用实例，进程强制退出场景另见[租约恢复](performance.md#中断与固定计划)。

| 文件处理器 | 分片上传 ms | 合并 ms | 下载和校验 ms | 总计 ms | 父进程高水位 KiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| TypeScript 流处理 | 47,111 | 17,577 | 31,088 | 95,884 | 407,912 |
| Rust 原生处理 | 49,433 | 16,493 | 27,106 | 94,580 | 403,868 |

每格分别取三次中位数。总计从第一片送出开始，含中途重建、状态查询及下载验证。父进程包含服务与发送端，另起的 Rust 子进程未计入此列。此场景两种实现总计仅差约 1.4%，段内偏差更大。保留 `FERAE_FILE_PROCESSOR=legacy` 作为默认值。

## 单独测 PDF 服务

每组轮换顺序六次，每轮使用空应用缓存。TypeScript 对照指现有 Node 服务，优化对照只把默认流缓冲从 64 KiB 调至 256 KiB。Rust 使用 256 KiB 写缓冲。均为单槽、同一组 Poppler 可执行文件，原生工具的虚拟地址空间上限为 1.5 GiB。共 18 次整份传输，全部核对完整摘要、页数、首尾页文本和 JPEG。RSS 对服务进程树每 20 ms 采样，可能漏掉很短的子进程。耗时为毫秒，P95 取最近秩，小样本中等于本组最大值。

| 服务 | 总时长中位 | P95 | Poppler 子进程墙钟中位 | 树 RSS 峰值的中位数，字节 |
| --- | ---: | ---: | ---: | ---: |
| Node 64 KiB | 14,185 | 17,680 | 470.8 | 122,234,880 |
| Node 256 KiB | 16,005.5 | 18,466 | 504.4 | 151,568,384 |
| Rust 256 KiB | 15,571 | 19,274 | 374.4 | 34,627,584 |

Rust 树 RSS 在这里约为 Node 原配置的 28%。Node 原配置的总时长中位更短。另一次使用随机样本的三轮对照，三者中位分别为 14,365、12,994 和 10,851 ms，快慢顺序发生了变化。保持现有 Node 默认及可选 Rust 镜像，按实际资源约束复测。两种服务都调用 Poppler，不能将其处理时间差归因于包装程序语言。

[精简数据](large-file-samples.json)保留计时顺序和每轮数值。固定样本的原驱动在汇总偶数个观测时选了较大的中位项，此表按原始观测的中间两项均值重算。当前驱动已修正，并以 16 MiB、两轮三组对照检查了汇总结果，因此驱动文件摘要与样本中记录的旧值不同。

## 索引与证据一致性

在同一文档修订上使用本机独立回环 PDF 服务，单个批处理槽，关闭附加结构生成。TypeScript 第一次处理到第 64 页后中断，冷启动到停止 35,123 ms，暂存 64 页，租约释放，可见块和检索命中均为零。重启时已把新任务配置改为 Rust，原任务仍按其计划用 TypeScript 补取 192 页，耗时 12,013 ms。

在同一份已上传到分页服务的文档上再独立完整取 256 页。Rust 用 22,283 ms，包含 256 次分页 IPC 和 256 次块索引 IPC。TypeScript 用 14,216 ms。两项各一次，供核对路径和正确性。三次发布分别对照了暂存页、暂存块和最终公开块，512 个块的 ID、文字、定位和顺序均相同。指纹为 `34824b7daf61e7e31845ed67b72c9004b3a0632d1956ac58aa94b9eaccaced99`。另核验第 1 和 256 页的原文、JPEG、全文命中、矩形坐标和私有权限。跨库重造修订会生成新的标识，请在同一次运行的同一修订内对照。
## 容器核对

在 Docker 私网内，使用相同镜像 ID 的 curl 客户端流式发送，分别运行只读、非 root、无额外 capabilities 的 Node 和 Rust 服务。不映射宿主端口，文件通过 HTTP 送入。重启后旧句柄应失效，强制终止后重启清理自身缓存，保留同卷的其他文件。测试脚本比较首末页返回内容和客户端、资源配置，逐次写入独立报告。

- 三轮随机样本对照的两种镜像均使用 Poppler 22.12.0。同一对照组的首末页文字和 JPEG 摘要一致。Node 父进程高水位依次为 117,432、117,416、123,000 KiB，Rust 为 9,312、9,068、8,864 KiB。这里只看容器 PID 1，未计其子进程。宿主 Poppler 和字体版本有别，不要求两个环境间 JPEG 逐字节一致。
- 在固定样本复验前，修复了 Debian 依赖枚举中把 `ldd` 标题当成路径，以及管道掩盖早期错误的问题。现在将 ELF 解释器纳入清单，检查包归属、源码版本及下载摘要。构建时缺少依赖会失败，Rust 镜像在容器内还要以运行用户复核清单。

- 以 `188a3495006ec57463bf29f330a9cbbe9fb3bf6a` 的修正清单重建 Rust 服务，用同一批 Node 和 Rust 镜像对照 16 MiB 与 2 GiB 固定样本。两组均通过正常停止、重启、强制终止后恢复、隔离和字节核对。固定 2 GiB 一轮，Node 29,778 ms、PID 1 高水位 119,752 KiB，Rust 20,384 ms、8,980 KiB。Rust 服务用户在只读文件系统内复核了 21 个 Debian 源码包对应的 69 个文件，摘要相符。
- 后续把 Node 构建的 Debian 软件源、Poppler 和字体固定到与 Rust 相同的快照，沿用上面的 Rust 镜像，重新跑完 16 MiB 与 2 GiB 两组。首末页文字和图片与另一种实现逐字节相同，2 GiB 还与上一轮的摘要相同。隔离与恢复断言全部通过。2 GiB 一轮的耗时及 PID 1 高水位分别为 Node 18,949 ms、115,584 KiB 和 Rust 17,770 ms、9,040 KiB。记录见[样本中的 `docker_snapshot_check`](large-file-samples.json)，不将单次差异解释为快照带来的加速。
- 两边 Docker HostConfig 都记录 2 核、2 GiB 和 64 个进程。无特权 Docker 内 `cpu.max` 为 `400000 100000`，`memory.max` 为 `17179869184`，`pids.max` 为 `max`。实际可见的是共享额度，无法证明该容器的三项硬限制已生效。报告分别记录 `requested_limits`、`observed_limits`、`kernel_limits` 和 `limits_visible`。生产部署先检查 cgroup 委派和实际读数，另做资源耗尽验证。

## 复现

使用独立的 Linux 沙箱、Node 24、Poppler、util-linux、Rust 及 Docker Compose。预留足够空间存放多份完整源文件、临时分片、容器层、数据库和报告。不要用工作中的资料或数据库。以下命令在仓库根目录运行，将 `0,1` 改为实际可分配的双核，尽量保持其他负载不变。

```sh
set -eu
npm ci
npm run build:rust
out=$(mktemp -d)
file="$out/large.pdf"
node scripts/test-large-pdf.mjs --output "$file" --bytes 2147483648 --seed 20261228
taskset -c 0,1 node scripts/benchmark-pdf-service.mjs --file "$file" \
  --binary work/rust/linux-x64/vibe-pdf-service --repeats 6 --report "$out/service.json"

export FERAE_TEST_STATE_DIR="$out/db"
export COMPOSE_PROJECT_NAME="ferae-large-$$"
node scripts/test-v2-db.mjs
trap 'node scripts/test-v2-db.mjs --down' EXIT
export VIBE_INTEGRATION_TESTS=1
export FERAE_PROCESSING_WORKER="$PWD/work/rust/linux-x64/vibe-processing-worker"
export FERAE_PROCESSING_POLICY=auto
test -x "$FERAE_PROCESSING_WORKER"
for arm in legacy1 rust1 rust2 legacy2 legacy3 rust3
do
  FERAE_FILE_PROCESSOR="${arm%[123]}" LARGE_UPLOAD_REPORT="$out/upload-$arm.json" \
    taskset -c 0,1 node --max-old-space-size=256 --env-file="$out/db/.env" \
      --import tsx scripts/test-large-upload.mjs "$file"
done
FERAE_FILE_PROCESSOR=legacy LARGE_UPLOAD_REPORT="$out/index.json" \
  taskset -c 0,1 node --env-file="$out/db/.env" --import tsx scripts/test-large-upload.mjs "$file" --index
printf '%s\n' "$out"
```

数据库脚本使用本机 55432 端口，可在启动前另设 `FERAE_TEST_DB_PORT`。指定 `--index` 时，仅传入本脚本生成并带有同名 `.json` 清单的受信任夹具。本机直连的分页服务有资源限制，不是面向未知原件的隔离部署。快速检查可将末行的 `"$file" --index` 换为 `--index --smoke`，会另建 264 MiB 样本。完整容器步骤见[镜像构建与验收](../../deploy/pdf/README.md)，将 `--file` 和报告路径指向上述临时目录。保存所需测量后清理测试目录。
