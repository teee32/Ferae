# Ferae 隔离 PDF 服务

该服务仅供 Ferae 主服务在专用内部网络调用，不发布公网端口，不连接数据库或模型服务，不挂载 `app_data`，不接受文件路径或下载 URL。输入是主服务鉴权后推送的不可变修订副本。原文件始终由主服务保存，服务目录全部为可重建缓存。

基础 [Compose](../../compose.yaml) 的 `pdf` 配置使用 Node 与 Poppler，镜像名为 `ferae-pdf:local`。启用前将应用的 `PDF_SERVICE_URL` 设为 `http://pdf:8082`，用 `--profile pdf` 启动。详见[部署步骤](../../docs/deployment.md)和[镜像选择](../../docs/pdf-distributions.md)。容器申请 2 CPU、2 GiB 内存、64 PID，使用非 root 用户、只读根文件系统、`cap_drop: ALL`、`no-new-privileges`，仅连接 `pdf_internal` 内部网络。Node 通过 `prlimit`、Rust 通过 `setrlimit` 限制每个 Linux Poppler 子进程的地址空间为 1.5 GiB 并禁用 core dump。

两种镜像均按 [engine.lock.json](engine.lock.json) 固定 Debian 快照、Poppler 和字体版本。仅对指定历史快照关闭元数据过期时间检查，保留 TLS 及 Debian 签名校验。更新安全修复时同步维护锁文件、两个 Dockerfile 和归档摘要，先运行 `node --test tests/processing/pdf-engine-inventory.test.mjs`，再重建两个镜像，按[大文件复验步骤](../../docs/architecture/large-files.md)对比文字、图片和重启恢复。镜像的基础系统、依赖清单和引擎构建 ID 仍可不同，切换镜像后重新登记源文件。

可选的 `ferae-pdf:rust` 使用 release 构建的 `ferae-pdf-service`。Rust 镜像保存原生依赖对应源码、源包与二进制清单、字体及 Poppler 许可证，在 `/opt/pdf/rust-licenses` 中提供按 Cargo.lock 锁定的第三方许可证、NOTICE 与 Rust 标准库版权材料。这个版本只在构建阶段使用 Node。

部署时检查 `docker info` 是否支持 cgroup 资源限制。如果出现 `Running in rootless-mode without cgroups`，Compose 中的内存、CPU 和 PID 参数不代表已经得到内核强制执行；应先启用 rootless cgroup 委托，或使用支持资源限制的 Docker 主机。子进程地址空间上限不能充当整个服务的资源配额。

在干净的仓库根目录使用 BuildKit 分别构建。两种服务共用内部 HTTP 协议，不可同时使用同一个缓存目录。Rust 服务用独占文件锁拒绝缓存卷的重复所有者。

```sh
docker build -f deploy/pdf/Dockerfile.legacy -t ferae-pdf:local .
docker build -f deploy/pdf/Dockerfile --build-arg FERAE_APPLICATION_SHA="$(git rev-parse HEAD)" -t ferae-pdf:rust .
```

## 配置

Compose 将独立的 `pdf_cache` 卷挂到容器内 `/var/lib/ferae-pdf`。升级时保留原 Compose 项目名、卷以及任何自定义宿主目录。若覆盖容器挂载目标，应将 `PDF_DATA_DIR` 设为相同的容器内路径。更换实现前先停掉使用该卷的实例。

两个镜像都读取 `PORT`、服务令牌、数据目录、三项缓存配置与引擎构建标识。Node 入口固定监听容器内的 `0.0.0.0`，单源上限 2 GiB。下表的 `HOST`、`PDF_MAX_SOURCE_BYTES`、工具路径和沙箱选项仅由 Rust 读取。

| 配置 | 默认值 |
|---|---|
| `HOST` | `127.0.0.1`；隔离容器镜像显式设置 `0.0.0.0` |
| `PORT` | `8082` |
| `PDF_SERVICE_TOKEN_FILE` / `PDF_SERVICE_TOKEN` | 必填，至少 32 字符；优先读取文件 |
| `PDF_DATA_DIR` | `/var/lib/ferae-pdf`，挂独立缓存卷 |
| `PDF_CACHE_BYTES` | `4294967296`，源文件缓存总预算 4 GiB |
| `PDF_CACHE_SOURCES` | `2`，同时保留的源文件数 |
| `PDF_CACHE_IDLE_MS` | `1800000`，空闲 30 分钟失效 |
| `PDF_MAX_SOURCE_BYTES` | `2147483648`，允许降低，不得超过 2 GiB |
| `PDFINFO_BIN` / `PDFTOTEXT_BIN` / `PDFTOPPM_BIN` | `/usr/bin` 内相应工具的绝对路径 |
| `PDF_TOOL_ROOT` | `/usr`，必须包含三个经解析后的工具路径 |
| `PDF_SANDBOX_MODE` | `local`；仅 Linux 隔离容器使用显式 `container` |
| `FERAE_WINDOWS_SANDBOX_HELPER` | Windows 必须提供支持 `--binary-pipes` 的 AppContainer 助手，兼容[旧配置](../../docs/migration/branding.md) |
| `PDF_ENGINE_BUILD_ID` / `PDF_ENGINE_BUILD_ID_FILE` | 已校验组件清单的摘要；镜像自动提供包集合摘要。没有清单的自定义引擎每次启动生成不同标识，防止复用旧缓存 |

Rust 本地模式必须使用 Linux bubblewrap、macOS sandbox-exec 或 Windows AppContainer/JobObject。无法建立隔离时启动或请求失败，不能回落到直接执行。Windows 助手分别传输二进制 stdout 与诊断 stderr，JPEG 不经过文本转码。Linux 使用父进程死亡信号，macOS 使用同一 Rust 二进制的私有父进程监视模式，帮助隔离工具在服务异常退出后结束。取消请求后保留原件租约和原生槽位直至子进程被回收，正常关闭会等待回收完成。子进程只继承固定语言、临时目录以及管理员设置的字体和动态库路径，不继承令牌、数据库或模型凭据。自行运行时需提供独立凭据，监听回环地址。Ferae 服务仓库不分发桌面启动器。

在独立的 Linux 测试环境安装 Poppler 工具和锁定的 Rust 工具链。以下命令使用仓库默认的 Cargo 输出目录。若已指定 `CARGO_TARGET_DIR`，请将二进制路径改为对应的 release 产物。检查测试通过数与跳过数，缺少可执行文件或 Poppler 会导致部分用例跳过。

```sh
set -eu
for tool in pdfinfo pdftotext pdftoppm; do test -x "/usr/bin/$tool"; done
cargo test --locked -p ferae-pdf-service
cargo clippy --locked -p ferae-pdf-service --all-targets -- -D warnings
cargo build --release --locked -p ferae-pdf-service
test -x "$PWD/target/release/ferae-pdf-service"
FERAE_RUST_PDF_TESTS=1 FERAE_RUST_PDF_BINARY="$PWD/target/release/ferae-pdf-service" \
  node --test tests/processing/rust-pdf-service.test.mjs
```

HTTP 测试包含真实 Poppler 文本和图像、坏哈希、流中断、缓存淘汰、子进程取消与关闭。部署主机的资源隔离和 Windows、macOS 运行能力需要另行验收。

单源文件最大 2 GiB。写入前预留完整大小并检查磁盘剩余空间；正在接收或处理的源文件不会被淘汰。源文件缓存不足返回可重试 `503`，实际磁盘空间不足返回 `507`。重启后清理带本服务标记的缓存目录，由主服务重新推送；不删除不属于本服务的目录。

## 内部 HTTP 协议

除 `GET /health` 外均要求 `Authorization: Bearer <token>`。所有响应 `Cache-Control: private, no-store, no-transform`。错误为 `{ "error": { "code": "...", "message": "..." } }`，不返回文件路径、工具 stderr 或原始文档内容。

| 请求 | 返回 |
|---|---|
| `GET /health` | `{status, engine:"poppler", engine_version}` |
| `POST /sources` | `Content-Type: application/pdf`，明确 `Content-Length`，`X-Content-SHA256` 小写 64 位十六进制，body 为未压缩原始字节流；验证实际长度、SHA-256 与 PDF 头后 `201 {source_id,size,sha256,engine_version}`。相同已缓存内容验证后返回 `200`。 |
| `GET /sources/:source_id` | `{source_id,size,sha256,pages,engine_version}`；元信息首次读取时提取并缓存。 |
| `GET /sources/:source_id/pages/:page/text` | 单页 `application/xml; charset=utf-8`，Poppler `-bbox-layout -cropbox` 输出，最大 8 MiB。主服务必须安全解析，不可直接插入 HTML。 |
| `GET /sources/:source_id/pages/:page/image` | 单页 JPEG，最长边 2048、质量 85，最大 16 MiB。与文字采用同一 CropBox。 |
| `DELETE /sources/:source_id` | `200 {deleted:true}`；正在处理则 `409 source_in_use`。 |

页码从 1 开始。读取可带 `?priority=preview`，使排队中的预览优先于后台索引；正在运行的页面不会被截断。所有处理共用单个 Poppler 进程槽，待处理队列最多 32 项。元信息限时 30 秒，单页限时 45 秒，页数最多 10000。加密文件返回 `422 pdf_encrypted`。工具被资源限制终止、超时或文档损坏时返回明确错误，不伪造成功结果。

Rust 及受管理的 Node 镜像返回 `engine_build_id`，页面响应使用 `X-PDF-Engine-Build-Id`；`engine_version` 保持实际 Poppler 上游版本。Node 实现通过可选 `PDF_ENGINE_BUILD_ID` / `PDF_ENGINE_BUILD_ID_FILE` 读取身份，镜像在构建时为真实引擎、动态库、字体及包清单生成摘要。主服务刷新原件元信息后，用两者组成处理/缓存身份，识别同上游版本的安全补丁或组件字节变化；已缓存页面在元信息刷新前仍可读取，不宣称升级后立即全量淘汰。运行中的索引任务固定构建身份，不能混用新旧页面；已发布证据不自动重新解析。旧外接服务没有该字段时保留兼容，但只能固定其上游版本，不能保证检测同版本的二进制更换。

HTTP 请求中断会取消排队和正在运行的子进程。服务关闭时先停止接收、取消活动请求并杀死子进程组，再释放缓存。源副本失效返回 `404 source_expired`；主服务应重新推送原件，并继续自身持久化的逐页索引进度。

全文总时长、整个文档的文本/块数、任务租约和当前用户权限由主服务在逐页请求之间检查。此服务没有完整文档索引或用户数据库；不能替代主服务权限校验。

## 大文件验证工具

在独立测试主机准备足够的磁盘空间并构建上面两个本地镜像。生成器会写入带真实 RGB 图像流及每页文字的 2 GiB PDF，同时创建 `large.pdf.json` 清单，含 SHA-256、页数及图像字节占比。已有同一套夹具时跳过生成步骤。分别指定新的报告文件以保留历史结果。

```sh
mkdir -p work/pdf-verification
node scripts/test-large-pdf.mjs --output work/pdf-verification/large.pdf --bytes 2147483648 --seed 20261228
node scripts/test-rust-pdf-container.mjs --legacy --report work/pdf-verification/legacy.json
node scripts/test-rust-pdf-container.mjs --report work/pdf-verification/container.json --compare work/pdf-verification/legacy.json
```

另有临时回环服务时，可用 `node scripts/test-large-pdf.mjs --file work/pdf-verification/large.pdf --url http://127.0.0.1:8082 --token-file "$TEST_PDF_TOKEN_FILE"` 验证流式输入、完整哈希、页数、首末页文字和图像。先将 `TEST_PDF_TOKEN_FILE` 设为私有测试令牌文件的路径。该工具不会启动服务、创建用户或执行数据库迁移。测试结束后手动清理生成的文件。

不传 `--seed` 时生成随机图像。重现固定样本、校验 `--compare` 以及上传和中断续建的步骤见[大文件实测](../../docs/architecture/large-files.md)。

容器验收默认测试 `ferae-pdf:rust`，`--legacy` 测试 `ferae-pdf:local`。两轮都用 Rust 镜像中的 curl 作为测试客户端。工具使用专用内部网络和临时卷，检查 2 GiB 传输、首末页、只读根目录、缓存权限、重启和外来文件保留，结束后清理自建 Docker 资源。报告记录实际镜像、二进制和引擎摘要。Rust 运行用户额外校验 Debian 源码材料摘要。`requested_limits_retained` 表示 Docker 接受了配置，`limits_visible` 表示 cgroup v2 实际显示对应上限。若后者为假请检查宿主机的 cgroup 委派。两项均不能代替极限负载实测。它不会挂载或修改生产数据库、应用卷或原件。

`node scripts/benchmark-pdf-service.mjs --repeats 3` 会在工作目录生成或复用固定 SHA 的 2 GiB 合成样本，轮换运行原 Node、同代码但将流缓冲从 64 KiB 调整为 256 KiB 的优化 Node，以及使用 256 KiB 文件缓冲的 release Rust 服务。三者保持同一 Poppler 算法和单槽调度，优化对照的源文件摘要相同，额外变更记录在报告中。每轮分别记录完整传输/首末页验证、Poppler 子进程时间、包装及传输时间、进程树 RSS 与 CPU/I/O 采样，以及 20 次热元信息和 5 次冷元信息请求；报告包含中位数、P95 和失败率，不能把 Poppler 的原有速度计算为 Rust 收益。进程树按 PPid 查找，短于采样周期的工具仍可能漏采。应用缓存每轮清空，操作系统页缓存不清空；必须在固定资源的空闲机器运行，且阅读/搜索混合负载及三平台安装验收仍需单独完成。默认输出在 `work/pdf-verification/`，不包含原文日志或凭据。
