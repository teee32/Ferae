# Ferae 结构与问题检索

结构与词法增强是可重建的附加数据，沿用 Fastify、PostgreSQL/pgvector 和持久任务，不改写既有原文块、引用、批注或嵌入空间。当前客户端请参照[阅读](frontend/reading.md)与[检索](frontend/search.md)协议。最初实现基线为 `5773350462080fc2e8a4687a7bc3f5460bf3534c`。

## 数据与任务

迁移 `014-index-enrichment.sql` 只添加任务类型、完成记录和词法索引，不在迁移事务中处理整库内容。`document_enrichments` 按修订及目标保存完成状态、算法版本和原文指纹；`source_lexical_indexes` 保存关联原文块的内容哈希和词项。重解析导致指纹变化后，旧增强不参与查询。

`index_enrichment` 的 `payload.target` 为 `structure` 或 `lexical`。服务端固定输入指纹和算法版本，不接受客户端伪造的指纹。两种任务独立重试，不需要模型凭据；已完成原文解析、编译或大 PDF 索引时自动排队。旧资料可通过 `POST /api/v1/jobs` 显式补建，传入 `kind=index_enrichment`、`document_id`、`revision_id` 和 `payload.target`。只读成员不能发布共享增强结果。

增强任务入队后前 30 秒优先级低于普通批处理，之后参与[正常轮转](local-scheduling.md)。发布事务锁定任务、账户、文档、项目关系和修订，重新检查访问权、租约与原文指纹；未完成数据不会被查询。停止自动处理不会删除原文或既有增强数据。

## 结构与接口

- Markdown 使用已有 remark AST，保留标题、段落、列表、代码块和表格的原始 UTF-16/行范围。
- EPUB 保持原有正文提取与 CFI，优先使用 EPUB3 导航，再使用 EPUB2 NCX，结合正文标题建立层级。
- 一个原文块可对应多个结构区间。结构节点 ID 绑定修订与原生锚点，不依赖重新切块。所有映射校验实际文字；重复锚点、循环层级或文字不匹配不会发布。
- `GET /api/v1/documents/:id/structure` 支持 `revision_id`、`offset`、`limit` 和 `view=full|outline`，返回节点、完成状态、算法版本与当前用户的任务状态。默认返回完整结构，阅读目录按章节筛选后分页，避免让正文节点占用目录页。只有指纹匹配时返回节点。PDF/Office/LaTeX 继续使用原生页码与显示修订，不推断新章节。
- 结构上限为 100,000 节点、100 层及 32 MiB 序列化结果。节点 locator 中的 quote 是最多 512 个 UTF-16 单元的导航预览，完整证据来自原文块与 `block_spans`，不能将预览当作完整证据。

## 问题检索

`GET /api/v1/search` 新增可选 `query_mode=keywords|question`，省略时保留关键词行为。客户端可以按查询选择模式。旧持久任务缺省时保持旧算法。

问题模式保留精确结果，并使用 PostgreSQL english 词干/停用词以及原有中文分词。完整有效词优先；没有完整匹配时才允许至少一半且不少于两词的补召回。单词查询必须命中该词。最多 64 个去重后的输入词项，过长时返回可操作的错误，不悄悄截断。查询不调用改写模型。

词法索引尚未完成的修订保留原关键词检索，响应的 `retrieval` 标注 `degraded`、`missing_revisions` 和原因。语义/混合检索仍要求已授权的嵌入提供商和完整向量空间，沿用 RRF。私人批注和项目笔记的检索规则及独立结果类型保留。

## 升级、构建与回退

1. 按[备份与恢复说明](migration/backup.md)备份数据库、原件、派生文件和必要密钥；先在可丢弃副本验证升级。停止旧应用/worker 后启动新版本，避免旧 worker 领取新任务类型。
2. 迁移只建新增结构；旧资料仍可阅读、按关键词检索。由有编辑权限的用户按需补建，不自动重新解析全部旧资料。
3. 用 Node 24 和固定的 Rust 工具链运行 `npm ci`、`npm run build`、`npm run release:verify`。`dist-server/release.json` 记录应用版本、Git SHA、构建内容摘要、原生程序及迁移身份。
4. 源码归档或 Docker 构建设置 `FERAE_REVISION` 为完整提交 SHA，兼容 `VIBE_REVISION`。Git 检出可以直接获取提交，无法确认出处时不要用其他构建的标识替代。
5. 要暂停增强任务，请设置 `INDEX_ENRICHMENT_ENABLED=false`。要回到关键词检索，请设置 `QUESTION_SEARCH_ENABLED=false`。Compose 已将这两个变量传给应用和独立 Worker，修改后重建相关容器。
6. 不运行向下迁移。需要整个应用退回旧版本时，停止新服务并使用经过验证的升级前备份恢复；在此之前单独保全升级后的新增用户数据。

OCR、Office、LaTeX 依赖[可选工具](document-tools.md)。未配置大 PDF 服务时保留原件上传、下载及能力提示。旧版桌面安装器、Web 阅读界面及原生启动器见[客户端交接](architecture/client-handoff.md)。

## 可复现验证

按[开发指南](backend-developer-guide.md)准备一次性数据库，确保环境文件只指向可丢弃的本机 `*_test` 数据库，且没有外部数据库及密钥变量覆盖。

```sh
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx \
  --test --test-concurrency=1 tests/v2/structure.test.ts tests/v2/enrichment.test.ts \
  tests/v2/migration-enrichment.test.ts
```

- `tests/v2/structure.test.ts`：AST/EPUB 层级、UTF-16、旧块不变、错误映射与边界。
- `tests/v2/enrichment.test.ts`：真实数据库中的任务、权限竞争、取消/租约、问题召回与兼容模式。固定合成语料的 15 个可回答问题：关键词 Recall@10/nDCG@10 均为 10/15，问题模式均为 15/15；另有无答案查询。该结果不代表真实书库相关性。
- `tests/v2/migration-enrichment.test.ts`：实际执行 001–013、保存原文/删除标记/阅读状态，然后两次运行新迁移，验证数据保持且不触发重建。
- [旧浏览器场景](architecture/client-handoff.md#历史页面测试逐项交接)验证上传、增强目录、问题搜索、引用导航及刷新。
- 旧原生安装包的集成验证可在历史提交 `c1a9360752fca8a096d10a9dcf28b7240635b0e2` 中查阅。
- `VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx scripts/benchmark-library.ts --enrichment` 在专用 schema 中建立 1,000 份资料、100,000 个原文块，测量关键词/问题检索各 20 次热查询的中位数和 P95。结束时销毁专用 schema，避免遗留数据干扰下一次测量；批量索引时间不包含队列等待时间。

完整测试与目标平台执行结果在交付时另行记录；新增自动化不等于已完成实体设备或生产数据验收。
