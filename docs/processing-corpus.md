# 处理器兼容性语料

用同一输入比较 TypeScript 和 Rust 在源块、定位、结构绑定与 JSON 序列化上的结果。每个输入的长度、SHA-256 和来源见[语料清单](processing-corpus.json)。工作文件保存在忽略目录 `work/processing-corpus/`。确认 Node 24、[指定 Rust 工具链](../rust-toolchain.toml)、Poppler 的 `pdftotext` 和 Git 可用后，从仓库根目录执行。

## 离线检查

安装依赖并构建 worker 后，检查本身不联网，不连接数据库或模型服务。

```sh
npm ci
cargo build --release --locked -p ferae-processing-worker
node --import ./scripts/env-test.mjs --import tsx scripts/check-processing-corpus.ts --local
```

`--local` 从仓库夹具生成三份确定性文件，校验已有同名文件后才运行。Markdown 包含 BOM、CRLF、中英文与 emoji。EPUB 固定 ZIP 时间戳并使用无压缩条目。PDF 通过同一份 Poppler bbox XML 比较第一页的文字和坐标。

| 夹具 | 字节 | 本地一次核对结果 |
| --- | ---: | --- |
| `turbine.md` | 8,722 | 5 块，109 个结构范围 |
| `turbine.epub` | 1,969 | 1 块，4 个结构范围 |
| `turbine.pdf` | 666 | 2 块，1 页，9 个词 |

两条路径共用 Markdown 的 remark 语法树，分别执行文本切分和结构绑定。检查独立计算块 ID，比较文本、范围、定位、块次序、绑定结果与序列化指纹。Markdown 和 EPUB 的结果还需匹配清单中的预期摘要。失败时核对 `local-results/` 下逐项保存的 JSON。成功时的 `report.json` 记录实际检出、工作区状态、源文件与 worker 摘要、Node 和 Poppler 版本。

## 公开文档扩展检查

本组使用相同 Markdown，另取完整的 Project Gutenberg 第 11 号 EPUB 和 W3C WAI 示例 PDF。`--fetch` 是显式联网步骤，已有字节完全一致的副本时可跳过。保留 EPUB 随附的许可及 PDF 的来源声明，具体出处和许可见清单。

```sh
node scripts/processing-corpus.mjs --fetch
node scripts/processing-corpus.mjs --check
node --import ./scripts/env-test.mjs --import tsx scripts/check-processing-corpus.ts
```

核对结果写入 `results/`。最初固定的完整 EPUB 产生 99 块、830 个结构范围，W3C PDF 第一页有 3 个词。曾出现嵌套 `block_spans` 的键排序改变指纹，因此同时检查数值与 JSON 顺序。上游可能重新生成书籍，同名文件字节变化时会拒绝运行。使用与清单一致且有权使用的本地副本，或单独审核语料及期望值变更。禁止自动更新摘要或用离线夹具冒充完整书籍。

这些检查只验证所列输入的兼容性。大文件、吞吐和前台延迟分别见[大文件](architecture/large-files.md)、[处理器矩阵](processing-matrix.md)和[混合负载](processing-mixed-performance.md)。
