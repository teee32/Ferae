# Ferae 原生处理器的构建与验证

Ferae 为 Linux 自托管服务提供两个原生程序。`ferae-processing-worker` 通过本地管道执行指定处理步骤，`ferae-pdf-service` 在独立的 PDF 服务环境运行。API 持有数据库连接、任务租约、授权与发布权。应用容器无需 Docker 套接字。PDF 服务的系统工具、字体、资源限制和独立镜像见[部署文档](../deploy/pdf/README.md)。

## 构建和清单

在仓库根目录使用 Node 24 与[锁定的 Rust 工具链](../rust-toolchain.toml)。完整服务构建会编译原生工作区、收集依赖许可并生成发行清单。

```sh
npm ci
npm run check:rust
npm run test:rust
npm run build
npm run release:verify
```

- `npm run build:rust` 可单独生成 `work/rust/<平台>/manifest.json`、可执行文件与许可清单。当前[构建脚本](../scripts/build-rust.mjs)接受 `linux-x64`、`darwin-arm64` 和 `win32-x64` 本机运行器。Windows 使用 MSVC、静态 CRT 及 `.exe` 后缀。构建目标列表不代表每个系统都已完成部署验收。
- `npm run build` 将原生文件与许可放入 `dist-server/native/`。检查 `dist-server/release.json` 中源码身份、工作区状态、构建标识、迁移和二进制摘要。原生清单还记录工具链、Cargo 锁摘要和许可文件。对照时统一构建命令，单独编译某个 crate 可能改变依赖特性和程序摘要。
- `npm run build:server` 仅生成服务端 JavaScript，可用于无需本地原生程序的开发和测试。需要原生程序的发行物使用完整构建。

## 检查真实处理路径

以下命令适用于已有完整构建及 Poppler 的 Linux 检出。先核对随包 worker，再对比源块 ID、定位、绑定和序列化摘要。最后一条命令需要[矩阵测试条件](processing-matrix.md)，在新建的本机 PostgreSQL 实例执行。

```sh
FERAE_RUST_TESTS=1 FERAE_PROCESSING_WORKER="$PWD/dist-server/native/ferae-processing-worker" \
  node --import ./scripts/env-test.mjs --import tsx --test tests/processing/processing-worker.test.ts
FERAE_PROCESSING_WORKER="$PWD/dist-server/native/ferae-processing-worker" \
  node --import ./scripts/env-test.mjs --import tsx scripts/check-processing-corpus.ts --local
bash scripts/verify-local-load.sh matrix --local --compiled --paired 2 --smoke \
  --report work/benchmarks/native-pair.json
```

## 切换与恢复

`FERAE_TEXT_PROCESSOR`、`FERAE_STRUCTURE_PROCESSOR`、`FERAE_FILE_PROCESSOR`、`FERAE_EPUB_PROCESSOR` 和 `FERAE_PDF_TEXT_PROCESSOR` 默认使用 `legacy`，即现有 TypeScript 路径。将单项显式设为 `rust` 可比较该模块。`FERAE_PROCESSING_POLICY=auto` 对 TypeScript 上传按片数选择单片提升或多片流式装配。PDF 文本开关只选择逐页文字和矩形转换，PDF 引擎服务独立部署。

已有上传和持久任务保留原计划、算法版本和原文身份。恢复时确保与计划兼容的 worker 及其许可文件可用。修改环境仅影响新任务。缺少固定版本、输入被改写或校验失败时，要先修复环境或原件，再按现有任务流程重试。

参见[协议与持久计划](processing-protocol.md)、[本地传输](processing-transport.md)、[持久化校验](processing-persistence.md)和[性能决策](architecture/performance.md)。历史吞吐、内存或安装结果只能说明当时受测构建及环境。
