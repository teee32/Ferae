# Ferae 结构与问题检索

结构与词法增强是可以重建的附加数据。服务使用 Fastify、PostgreSQL/pgvector 和持久任务，不改写既有原文块、引用、批注或嵌入空间。客户端接入见[阅读](frontend/reading.md)与[检索](frontend/search.md)。

## 数据与任务

迁移 [014](../server/migrations/014-index-enrichment.sql) 只添加任务类型、完成记录和词法索引，不在迁移事务中处理整库内容。`document_enrichments` 按修订及目标保存完成状态、算法版本和原文指纹。`source_lexical_indexes` 保存关联原文块的内容哈希和词项。重解析导致指纹变化后，旧增强不参与查询。

`index_enrichment` 的 `payload.target` 为 `structure` 或 `lexical`。服务端固定输入指纹和算法版本，不接受客户端伪造的指纹。两种任务独立重试，不需要模型凭据。已完成原文解析、编译或大 PDF 索引时自动排队。旧资料可通过 `POST /api/v1/jobs` 显式补建，传入 `kind=index_enrichment`、`document_id`、`revision_id` 和 `payload.target`。只读成员不能发布共享增强结果。

增强任务入队后前 30 秒优先级低于普通批处理，之后参与[正常轮转](local-scheduling.md)。发布事务锁定任务、账户、文档、项目关系和修订，重新检查访问权、租约与原文指纹。未完成数据不会被查询。停止自动处理不会删除原文或既有增强数据。

## 结构与接口

- Markdown 使用已有 remark AST，保留标题、段落、列表、代码块和表格的原始 UTF-16/行范围。
- EPUB 保持原有正文提取与 CFI，优先使用 EPUB3 导航，再使用 EPUB2 NCX，结合正文标题建立层级。
- 一个原文块可对应多个结构区间。结构节点 ID 绑定修订与原生锚点，不依赖重新切块。所有映射校验实际文字。重复锚点、循环层级或文字不匹配不会发布。
- `GET /api/v1/documents/{id}/structure` 支持 `revision_id`、`offset`、`limit` 和 `view=full|outline`，返回节点、完成状态、算法版本与当前用户的任务状态。默认返回完整结构，阅读目录按章节筛选后分页，避免让正文节点占用目录页。只有指纹匹配时返回节点。PDF/Office/LaTeX 继续使用原生页码与显示修订，不推断新章节。
- 结构上限为 100,000 节点、100 层及 32 MiB 序列化结果。节点 locator 中的 quote 是最多 512 个 UTF-16 单元的导航预览，完整证据来自原文块与 `block_spans`，不能将预览当作完整证据。

## 问题检索

`GET /api/v1/search` 接受可选参数 `query_mode=keywords|question`，省略时按关键词检索。已有持久任务缺少这个字段时沿用关键词行为。问题模式用于全文检索和混合检索的词法部分。纯语义模式不运行词法扩展。

[问题分词](../server/research/question-query.ts)与[检索](../server/research/search.ts)保留精确结果，使用 PostgreSQL 的英文词干和停用词规则及已有中文分词。完整有效词优先。没有完整匹配时才允许命中至少一半、且不少于两个词项的补充结果。单词查询必须命中该词。最多接受 64 个不同词项，超限返回 `400 query_terms_limit`。查询不调用改写模型。

词法索引尚未完成的修订保留关键词检索，响应的 `retrieval` 标注 `degraded`、`missing_revisions` 和原因。`index_pending` 表示部分词法索引未就绪，`disabled` 表示问题检索已停用。语义与混合检索仍要求已授权的嵌入提供商和完整向量空间，混合检索按倒数排名融合。私人批注和项目笔记保留各自的检索规则及结果类型。

## 升级、构建与回退

1. 按[备份与恢复说明](migration/backup.md)备份数据库、原件、派生文件和必要密钥。先在可丢弃副本验证升级。停止旧应用与 Worker 后启动新版本，避免旧 Worker 领取新任务类型。
2. 迁移只建新增结构。旧资料仍可阅读、按关键词检索。由有编辑权限的用户按需补建，不自动重新解析全部旧资料。
3. 用 Node 24 和固定的 Rust 工具链运行 `npm ci`、`npm run build`、`npm run release:verify`。`dist-server/release.json` 记录应用版本、Git SHA、构建内容摘要、原生程序及迁移身份。
4. Git 检出从仓库根目录读取提交标识。从源码归档或 Docker 构建时，用 `FERAE_REVISION` 提供完整提交 SHA。来源不明时，不要用其他构建的标识替代。详见[构建标识](../scripts/release.mjs)。
5. 要暂停增强任务，请设置 `INDEX_ENRICHMENT_ENABLED=false`。要回到关键词检索，请设置 `QUESTION_SEARCH_ENABLED=false`。Compose 已将这两个变量传给应用和独立 Worker，修改后重建相关容器。
6. 不运行向下迁移。需要整个应用退回旧版本时，停止新服务并使用经过验证的升级前备份恢复。在此之前单独保全升级后的新增用户数据。

OCR、Office 与 LaTeX 依赖[可选工具](document-tools.md)。未配置大 PDF 服务时保留原件上传、下载及能力提示。

## 可复现验证

按[开发指南](backend-developer-guide.md)准备 Node.js 24、锁定依赖和 Docker。在仓库根目录运行 `npm run test:integration`。脚本自动创建并回收一次性数据库。

- [结构测试](../tests/processing/structure.test.ts)核对 Markdown 语法树、EPUB 层级、UTF-16 位置、原文块不变和无效映射。
- [增强回归](../tests/processing/enrichment.test.ts)覆盖任务、权限变更、取消、租约、问题召回与兼容模式。[固定双语语料](../tests/fixtures/retrieval-relevance.json)有 15 个可回答问题和 1 个无答案问题。此前测量中，关键词模式的 Recall@10 和 nDCG@10 均为 10/15，问题模式均为 15/15。当前测试比较两种模式的总分，要求问题模式的两项指标不低于关键词，并要求无答案查询返回空。这组数据仅说明合成语料中的表现。
- [升级回归](../tests/database/migration-enrichment.test.ts)执行迁移 001–013，保存原文、删除标记与阅读状态，再重复运行后续迁移，核对原有数据并确认没有触发整库重建。

### 资料库基准

[基准脚本](../scripts/benchmark-library.ts)在专用 schema 中建立 1,000 份合成资料、100,000 个原文块。下列命令在不含部署配置的独立 shell 运行。使用新建的测试目录和 Compose 项目，若 `55432` 已使用，请改为空闲端口。运行前保留仍需比较的 `work/benchmarks/library-enrichment.json`，脚本会更新此文件。

```sh
(
  set -eu
  umask 077
  FERAE_TEST_STATE_DIR="$(mktemp -d)"
  FERAE_TEST_PROJECT="ferae-test-$(node -p 'crypto.randomUUID()')"
  export FERAE_TEST_STATE_DIR FERAE_TEST_PROJECT
  export FERAE_TEST_DB_PORT=55432
  trap 'node scripts/test-database.mjs --down' EXIT
  node scripts/test-database.mjs
  env -i PATH="$PATH" HOME="$HOME" FERAE_INTEGRATION_TESTS=1 \
    node --env-file="$FERAE_TEST_STATE_DIR/.env" --import tsx scripts/benchmark-library.ts --enrichment
)
```

每个查询按两种模式分别记录首次耗时及随后 20 次热查询的中位数、P95 与最大值。另记录 5 个并发查询的总耗时、原文块表与数据库占用。批量索引时间不包括队列等待。脚本结束时删除专用 schema，子 shell 退出时回收测试容器和卷。测试状态目录含一次性配置，按本机临时文件策略清理。
