# 项目科研工作流

同一项目中，每个用户可以保存多份独立的研究记录。创建和修改需要项目写入权。查看与导出要求记录属于本人且当前仍有项目读权。项目所有者和管理员无法打开他人的草稿。删除项目会同时删除记录，归档保留记录。

## 从问题到报告

以下路径相对于 `/api/v1/projects/{projectId}/science`。[浏览器 SDK 示例](frontend/research.md)展示保存和导出，[文献对照](provenance.md#文献比较示例)可直接用两份 Markdown 摘录准备一份带正反证据的草稿。

1. **提出问题。** 用 `POST` 提交 `{ question }`，保留返回的 `id`、`version` 和完整 `draft`。填写范围、目标和备选假设，分别记录理由与反例。`selected_id` 指向本次要检验的假设。
2. **选择证据。** 把文献加入项目并等待解析。用 `GET /sources?q=…` 检索原文。选择后记录对应的 `hypothesis_id`、立场和适用条件。`support`、`refute` 分别表示支持与反驳，`pending` 表示待核验。证据立场由研究者判断。
3. **确认计划。** 填写数据来源、变量、基线或对照、步骤、指标和判定标准。问题、选定假设或任一必填项为空时，不允许将 `plan.confirmed` 设为 `true`。修改假设或设计后，客户端应提示重新确认。
4. **记录主张。** 区分 `fact` 文献事实和 `inference` 研究者推断。用 `evidence_ids` 关联支持或反驳的证据，不能引用待核验、缺失或重复的证据。每份研究最多 20 个假设、80 条证据和 40 条主张。模型说明另行展示，不当作原文引用。
5. **保存与导出。** 用 `PUT /{id}` 提交 `{ version, draft }`，按返回的新版本读取 `GET /{id}/export?version=…`，从 JSON 的 `markdown` 字段取得报告。用户手动录入的实验结果会注明未经系统验证，留空则标为待验证。系统不会执行实验或判定结论真假。

`GET` 列出本人的研究，`GET /{id}` 读取完整记录。研究记录只维护当前版本。保存或导出时传递的版本用于检测并发修改。若收到 `409 VERSION_CONFLICT`，重新读取并对照修改，或通过 `POST` 提交已复核的 `{ draft }` 另存新记录。未提交的编辑由客户端自行管理。

## 引用与权限

全文检索、保存和导出无需模型。需要引用已有问答或阅读路径时，先核对问答与原文权限，再送检其中的原始引句和定位。

- `GET /questions` 只列出本人问题的标识和文本。`GET /questions/{id}` 读取回答时核验完整输入、原项目权限及来源块。沿用通用问答列表的应用仍可调用 `GET /api/v1/conversations`。
- `POST /sources` 接收 `{ citations }`，每次 1–32 条。按返回的完整来源保存。用户离开后返回尚未保存的草稿时，可用 `POST /sources/verify` 提交 `{ sources }` 重新检查，最多 80 条。
- 当提问者仍能读取项目，而且完整输入清单中的所有文件都属于自己时，移出文件后仍可认出自己的问题。选择它会提示引用失效，不能取回原回答、引文和摘录。其他项目的访问权不能替代原项目授权。含他人资料或无法还原全部输入的历史记录没有这个保留问题的例外。

证据的原文引用部分只持久化文档、修订、SourceBlock 标识、内容哈希、定位摘要和索引指纹。读取时在可读项目及子课题范围内重建摘录、标题和定位。换版、解析变化、移出项目或失去资料权限时，失效证据返回空来源，导出被阻止。可重新检索后关联原文或移除该条目，随后重新检查报告引用。手动输入的文字属于个人草稿，避免把受限原文直接复制到自由文本中。已下载文件包含原文，后续撤权无法收回文件。

| 响应 | 处理方式 |
| --- | --- |
| `400 INVALID_SCIENCE_REFERENCE` | 核对假设、证据 ID 和主张所用立场 |
| `400 INCOMPLETE_PLAN` | 补齐必填项或先保存未确认计划 |
| `409 SCIENCE_SOURCE_CHANGED` | 核对失效来源，重新选证或移除引用 |
| `409 INCOMPLETE_REPORT` | 确认计划，给所选假设提供至少一条已判定立场的证据，并为每条主张填写正文与引用 |

## 升级与验证

[科学研究表](../server/migrations/021-science.sql)保存个人研究与版本。[数据库升级](migration/database.md)按既有迁移顺序完成，升级前先[验证备份](migration/backup.md)。[路由](../server/research/science/routes.ts)、[草稿约束](../server/research/science/contracts.ts)、[证据核验](../server/research/science/evidence.ts)与[报告生成](../server/research/science/report.ts)分别维护上述规则。

按[贡献指南](../CONTRIBUTING.md)准备依赖后，在仓库根目录执行 `npm run test:integration`。脚本为本轮测试单独创建并回收 PostgreSQL 实例。

- [升级回归](../tests/database/migration-science.test.ts)从迁移 019 开始，核对 020、021 和重复迁移对旧作业、阅读路径与项目笔记的影响。
- [科研接口回归](../tests/research/science.test.ts)验证权限、并发冲突、原文失效、问答复核和导出。[报告回归](../tests/research/science-report.test.ts)核对报告结构与引用。
