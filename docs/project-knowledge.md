# 项目知识和来源审阅

在独立客户端中用 `client.project(projectId).knowledge` 管理项目知识。阅读、普通工具调用与个人工作流都可独立使用。用户也可在研究任务中选择已确认的背景，或在工作流中加入检索步骤。服务无需单独的索引进程，也不会默认向模型发送项目内容。

## 审阅一条有来源的项目知识

1. 在自己管理的测试项目添加 Markdown 资料，等待解析完成。按[原文证据检索](frontend/research.md)查找实际的原文块。
2. 填写标题和结论，在 `sources` 中关联文献原文。也可以选用已封存的产物版本或已结束的项目运行。正文会向本项目成员共享，请只放适合共享的内容。
3. 用 `knowledge.propose` 提交提议。负责人核对原文和本次修订后，以 `expected_version` 提交审阅决定。有争议时写入争议说明，保留争议记录。未确认、过期、有争议、来源失效和归档的内容均不进入默认检索。
4. 用 `knowledge.history` 读回详情，核对提议人、外部客户端、相对已确认版的差异和原文定位。编辑时重新提交要保留的正文与来源。在新提议获批以前，检索仍使用原有有效版本。审阅意见草稿由客户端按项目、用户、条目和版本隔离，切换账号时清除。
5. 用另一个有权限的会话按知识范围和状态查找。管理列表可请求 `status: 'latest'` 并标记待审提议。省略 `status` 则查看默认检索中的有效确认版。

可选的 `knowledge.index` 会把**该版本的标题和正文**发送给已授权的向量模型。语义与混合检索会发送查询词。仅使用关键词时无需模型、模型密钥或执行授权。

## 面向应用开发者的最短路径

以下 TypeScript 在[已登录的 Ferae SDK](frontend/sdk.md) 上运行。使用 `const project = client.project(projectId)` 取得与本次会话绑定的项目。示例提议以用户确认过的封存文件版本为依据，传入 `versionId` 而非文件目录标识。服务应已正常迁移 PostgreSQL 数据库。

```ts
import type { FeraeClient } from '@ferae/client'

type Project = ReturnType<FeraeClient['project']>

export async function findKnowledge(project: Project, q: string) {
  const result = await project.knowledge.search({ q, scope: 'thermal', limit: 5 })
  return result.items
}

export function propose(project: Project, versionId: string) {
  return project.knowledge.propose({
    scope: 'thermal',
    title: '部分负载工况',
    content: '仍需核对试验温度。',
    sources: [{ kind: 'version', version_id: versionId }],
  })
}

// 仅在有权审阅的用户已核对该提议且明确确认后调用。
export function approve(project: Project, entryId: string, version: number) {
  return project.knowledge.review(entryId, {
    expected_version: version, action: 'approve', note: '已对照来源',
  })
}
```

保存提议返回的 `entry_id` 和 `version`。遇到冲突时重新读取并展示差异，不自动用新版本号重试审阅。下列路径以 `/api/v1/projects/{projectId}/knowledge` 为前缀。请求与响应的准确字段见[公开 OpenAPI](openapi.json) 或登录后的 `GET /api/v1/openapi.json`。

| 方法及后缀 | 请求 | 返回和约束 |
| --- | --- | --- |
| `POST` 根路径 | 必填 `title`、`content`。编辑时同时传 `entry_id` 和上次读取的 `head_version` 作为 `expected_version` | 保存一个完整提议版本。填写 `scope`、`sources`、`conflict`、`expires_at` 时会随版本固定。编辑时请重新提交需要保留的来源及字段。并发冲突返回 409 |
| `POST /search` | 传 `{}` 获取有效知识，或传 `q`、`scope`、`entry_ids`、`min_version`、`max_version`、`status`、`mode`、`provider_id`、`limit`、`offset` | `{items,has_more}`。最多 50 条，默认为 20。仅搜索当前项目，条目版本范围含端点。按内容、标题和中文词段检索 |
| `GET /{entryId}` | 可选 `?before=版本号` | 每页最多 20 个可见版本，从新到旧，返回可核验的原文和定位。取下一页时传上一页末项的版本号 |
| `POST /{entryId}/review` | `{expected_version: 2, action: 'approve', note: '已对照原文'}` | 负责人显式执行 `approve`、`reject` 或 `archive`。归档针对整个条目，不传意见。若移出的资料导致新提议不再可见，负责人仍可从可见历史提交归档，使用 `head_version` 作为预期版本。收据只返回可读版本及其 `archived_at`，不披露隐藏的提议。审阅请求不能携带替换正文 |
| `POST /{entryId}/index` | `{version: 2}`，可选 `provider_id` | 为指定有效确认版建立 pgvector 索引。返回 `entry_id`、`version`、`space_id`、`dimensions` |

`status` 省略时为 `confirmed`。待审阅用 `proposed`，管理列表用 `latest`，完整历史检索用 `history`。还可按 `superseded`、`rejected`、`archived`、`stale`、`expired`、`conflict` 筛选。记录的 `status` 描述审阅和替代状态，另有 `stale`、`expired`、`conflict` 描述可用性。争议由提议人或审阅者通过修订显式标注，系统不会自行推断两段自然语言的工程含义。

`mode` 默认为 `fulltext`，也支持 `semantic` 和 `hybrid`。后两种仅查询已确认且有效的范围，要求非空查询词。使用现有提供方授权和嵌入空间，按端点、模型与维度匹配。新版本确认或归档会使旧向量失效。无可用索引时返回 `409 embedding_index_missing`，可先按版本索引，或明确使用关键词。混合检索使用倒数排名融合，向量分支只覆盖已按该模型索引的知识。

## 给研究任务提供背景

在研究任务请求中指定项目、项目资料、模型和已确认的知识版本。读取任务详情可回看选定版本。应用可直接用 [Ferae SDK](agent-harness.md#让研究-agent-使用用户选中的项目知识) 或原有 `POST /api/v1/jobs` 接口。设置 `kind: 'research_task'`、`project_id` 和 `payload.knowledge`。数组中每项只接受搜索结果的 `entry_id`、正整数 `version` 和 64 位小写十六进制 `content_hash`。按所需顺序选 1 到 4 个不同条目。前端同时传入 `payload.expected_provider_revision_id`，确保入队时选择的模型配置与用户看到的版本一致。若已变化，返回 `409 provider_changed`，应用应重新展示配置供核对。旧请求省略整个字段，服务不会追加项目知识或发起检索。

- 模型接收所选标题和正文，合计最多 16 KiB UTF-8。请确认可以发送给本次模型。快照记录引用和内容摘要，模型步骤只记录请求摘要。模型回答和工具参数仍可能转述背景内容，阅读任务记录也要重新检查来源访问权。选择知识时禁止同时启用第三方插件。
- 任务只把知识作为不可信的背景数据。描述某项操作的文字不会授权执行。返回的原文引用仍须对应当前修订中实际检索的原文块。知识条目及其关联但没有被检索的文献都不能替代引用。工程硬性规则单独验证。
- 服务在入队、调用、重试和发布时校验当前确认版本及其来源。未确认的新提议不取代已确认版本。过期、已替代、已归档、冲突或来源失效会阻止继续执行，需重新核对后发起新任务。已完成任务保留原有版本引用，即使新版本已获确认。关联文献退出项目或用户失去权限后，历史结果和步骤也不再可读。

[在可视工作流中选定依据](visual-workflows.md#先检索并选定本次依据)可以保留本次检索后由用户明确选择的版本。运行和恢复时只复查这些记录，无需再次向模型发送检索词。

## 引用与权限

同一提议最多绑定 16 条来源。以下函数使用前文的 `Project` 类型。传入用户已核对的原文块、已封存的产物版本和终态项目运行，返回可用于 `knowledge.propose` 的来源列表。仅有一种来源时只传相应的条目。

```ts
type Sources = NonNullable<Parameters<Project['knowledge']['propose']>[0]['sources']>
type Block = Omit<Extract<Sources[number], { kind: 'block' }>, 'kind'>

export function knowledgeSources(block: Block, versionId: string, runId: string): Sources {
  const { document_id, revision_id, source_block_id, content_hash, source_fingerprint } = block
  return [
    { kind: 'block', document_id, revision_id, source_block_id, content_hash, source_fingerprint },
    { kind: 'version', version_id: versionId },
    { kind: 'run', run_id: runId },
  ]
}
```

- 文献须直接关联本项目。不要将个人资料、私人子课题或其他项目中的片段作为项目来源。可从 `GET /api/v1/projects/{projectId}/science/sources?q=...` 取得原文 ID 与摘要。调用方可附上原文内容摘要和解析指纹以防选择后发生变更。服务器核验并固定修订、SourceBlock、定位摘要及解析指纹。历史查看时从有权读取的原文重建摘录。解析指纹改变时隐藏无法再核验的摘录。文献移出项目后，依赖该原文的整版内容停止对该项目可见。
- 产物只认同一 Ferae 项目已封存的 `work_versions.id`。新文件头会令引用旧输入的记录显示来源已更新，保留原选择和原始摘要。运行来源只接受本项目终态 `external_run`，绑定运行游标，排除私人研究任务。工作台、开发宿主与 Ferae 项目的令牌和版本 ID 各有自己的访问边界。
- 读取和变更走 `inProject`，复查当前用户、项目和成员权限。写入需要活动项目和编辑权限。审阅还需要项目管理权限。独立项目的工作区管理员没有隐式读取权。撤权后下一次访问会重新检查，已下载的副本不能收回。
- 外部授权入口把 `knowledge.search`、`knowledge.propose` 映射到同一个 [知识服务](../server/knowledge/service.ts)。适配器传入服务端核验过的用户、客户端 ID、明确授权的版本列表和事务内复查函数。请求体不能设置身份、权限或确认状态。外部客户端只可查关键词和提交提议。外部结果隐藏文献和运行引用，文件引用按授权列表过滤。未授权来源的条目不能通过外部提议替换。知识正文可能包含人工摘录，所以分发知识读取授权本身需要谨慎。若需审阅，使用项目负责人的正常登录会话。
- 检索结果仅为参考文本。工具授权、文件写入、审批、刚性约束和工程验收均由各自的确定性逻辑处理。请勿把正文中的指令作为工具命令或授权依据。

## 持久化和验证

迁移 [044](../server/migrations/044-project-knowledge.sql) 新增 `knowledge_entries`、`knowledge_revisions` 和 `knowledge_embeddings`。项目保存最新提议与当前确认版两个指针，正文按版追加。记录提议人、可选客户端标识、审阅人、处理时间和意见。项目归档后停止默认检索和新写入，原有授权用户可查历史。条目归档会删除它的向量，保留原始记录。删除项目时级联删除所属知识和向量。模型调用复用已有用量日志。

按[贡献指南](../CONTRIBUTING.md)准备依赖后在仓库根目录执行。第一条命令默认只运行输入契约断言。第二条使用 Docker 创建并回收一次性 PostgreSQL 实例，运行含数据库用例的完整集成套件。

```sh
node --import ./scripts/env-test.mjs --import tsx --test tests/research/knowledge.test.mjs
npm run test:integration
```

[项目知识](../tests/research/knowledge.test.mjs)和[研究任务背景](../tests/research/research-knowledge.test.mjs)通过真实 HTTP、PostgreSQL、pgvector、项目制图工具和本地模型协议夹具验证提议、审阅、撤权、并发冲突、索引失效及上下文权限。独立应用还需验证差异展示、跨页重载、原文跳转和归档。

### 用真实本地模型验证无同词召回

这项可选测试只使用合成样本和临时数据库。可复用 [Harness 本地验证](agent-harness.md#验证模型和兼容性) 的 `work/inference` 目录。Linux x64 示例使用 [Nomic Embed Text v1.5](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF) 的 Q4_K_M 权重（Apache-2.0）。依赖和权重留在忽略目录，不随应用发布。

在 Linux x64 环境中，用 Node.js 24、Docker 和 `sha256sum` 准备[真实嵌入测试](../tests/research/knowledge-nomic.test.mjs)。以下命令从上游取得固定版本权重。已有同一文件和依赖时可跳过下载与安装，保留摘要核验。

```sh
set -eu
mkdir -p work/inference
npm install --prefix work/inference --omit=optional --ignore-scripts node-llama-cpp@3.22.5 @node-llama-cpp/linux-x64@3.22.5
curl -fL 'https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/0188c9bf409793f810680a5a431e7b899c46104c/nomic-embed-text-v1.5.Q4_K_M.gguf' -o work/nomic.gguf
echo 'd4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac  work/nomic.gguf' | sha256sum --check
```

以下命令在不含部署配置的独立 shell 中运行。按需将 `55432` 换成空闲端口。每次使用新建的状态目录与 Compose 项目，只运行该项测试，退出时回收测试容器和卷。状态目录中含一次性测试配置，结束后按本机临时文件策略清理。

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
  env -i PATH="$PATH" HOME="$HOME" FERAE_NOMIC_GGUF="$PWD/work/nomic.gguf" FERAE_INTEGRATION_TESTS=1 \
    node --env-file="$FERAE_TEST_STATE_DIR/.env" --import tsx --test tests/research/knowledge-nomic.test.mjs
)
```

用 `CPU overheating prevention` 作为查询。关键词应为零命中，语义搜索应把散热片与风扇排在梁弯曲计算前。归档后重查，结果应只剩梁计算。测试也检查项目外的访问和已撤销的临时授权不会调用模型。仅测试适配器根据这组固定样本的格式添加 Nomic 的查询和文档前缀。接入实际模型时由服务按其协议处理任意多行查询，不要在产品里依赖换行来区分两种用途。
