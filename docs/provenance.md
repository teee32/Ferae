# 从结果回到输入和原文

核对研究结论时，从[个人研究记录](science.md)回到作者选定的文献修订与原文块。核对计算结果时，从项目的产物版本回到实际使用的文件、工具和环境。两种查询都要求当前账号仍有相应项目和来源的读取权限，均可在没有模型的环境中完成。

## 文献比较示例

[文献对照示例](../examples/evidence-comparison/run.ts)检验一个假设，“两篇文献报告的中心值均低于 70 km/s/Mpc”。示例使用 [Planck 摘录](../examples/evidence-comparison/planck.md)与 [SH0ES 摘录](../examples/evidence-comparison/shoes.md)，分别标注支持和反驳。独立应用也可以通过[科研 SDK 示例](frontend/research.md)检索 `Hubble`，由研究者选择原文与立场。

准备可以写入的测试项目，启动 API、数据库和解析 Worker。用 Node.js 24 在仓库根目录或[独立示例工程](../examples/standalone.md)运行。通过可信登录流程提供本次测试会话，`FERAE_SESSION_FILE` 指向权限为 `0600`、只含会话值的文件。将 `FERAE_ORIGIN` 设为受信服务源，`FERAE_PROJECT` 设为目标项目 UUID。只有连接地址与公开源分开时才另设 `FERAE_PUBLIC_ORIGIN`。不要把会话值写入代码、参数、日志或浏览器存储。

```sh
node --import tsx examples/evidence-comparison/run.ts
```

示例从公共 API 上传两份摘录并等待解析。它用每次上传返回的文档和修订 ID 读取 `GET /api/v1/documents/{id}/blocks?revision_id=…`，校验整段原文与正文摘要，再调用 `POST /api/v1/projects/{projectId}/science/sources` 核验项目权限、定位和索引指纹。即使项目中有大量同名文献或关键词相同的片段，也只引用本次上传的两个修订。来源在保存前发生变化时会停止，请重新核对。每次运行会新增两份项目文档和一份草稿。示例保留未确认的比较计划和空白主张，便于用户继续。它不会调用模型、批准结论或提交项目知识。

### 用资料库中的两篇完整 PDF

已导入并完成解析时，可用用户刚刚选择的两组文档 ID 和修订 ID，直接在原文页建立引用。先选 [Planck 1807.06209v4](https://arxiv.org/abs/1807.06209v4)，再选 [SH0ES 2112.04510v3](https://arxiv.org/abs/2112.04510v3)。宿主可从 `GET /api/v1/documents/{id}` 的 `revisions` 读取可选修订。沿用上面的会话与项目，示例只新增私有研究草稿。

```sh
node --import tsx examples/evidence-comparison/run.ts --pdf-revisions \
  "$PLANCK_DOCUMENT" "$PLANCK_REVISION" "$SHOES_DOCUMENT" "$SHOES_REVISION"
```

`prepareComparison(api, project, [planck, shoes])` 的两项参数分别是 `{ document_id, revision_id }`。脚本核对指定 arXiv 版本的文件 SHA-256、首页摘要数值与不确定度、原文块哈希和定位。只有相同版本的文件字节才适用。出版社排版、重制或带批注的副本须由研究者自行选证。选错版本、尚未解析或来源已换版时，脚本会停止，用户可以核对修订后重试。

示例数据来自 [Planck Collaboration 2020，A&A 641，A6](https://doi.org/10.1051/0004-6361/201833910) 的 [arXiv v4 摘要](https://arxiv.org/abs/1807.06209v4) 和 [Riess 等 2022，ApJL 934，L7](https://doi.org/10.3847/2041-8213/ac5c5b) 的 [arXiv v3 摘要](https://arxiv.org/abs/2112.04510v3)。仓库只收录出处、简短引文及方法说明。指纹对应上传的摘录文件和原文块，不能用来验证整篇论文 PDF。

### 从对照表回到原文

1. 重新读取保存的研究及证据。核对同一假设下的支持、反驳和待核验标记。相反立场提示研究者检查条件，系统不会判断哪篇论文正确。
2. 回到证据绑定的文档修订、SourceBlock 和定位。查找数值时可容许 PDF 排版造成的空格，例如用 `67.4` 定位 `67 . 4`，核验引用仍要使用未经替换的原文。个人备注不参与原文定位。
3. 根据证据修正主张。例如，Planck 在基础 ΛCDM 下推断 67.4 ± 0.5，SH0ES 的距离阶梯估计为 73.04 ± 1.04 km/s/Mpc。只有前者低于 70。这只是摘要数值对照，未复算观测或合并估计。
4. 核对并确认计划，按已保存版本导出 Markdown。报告保留证据编号、原文、定位、文档修订、SourceBlock ID、内容哈希和索引指纹。失效引用需要重新关联。手工录入的实验结果仍标为未经验证。
5. 若要共享主张，按[项目知识流程](project-knowledge.md)单独提交标题、有类型标记的主张和至多 16 条来源。相反立场默认保留争议标记，只有本人确认已解释差异后才移除。只提交用户确认的字段，保留其他个人草稿、实验结果和备注的私密性。

项目知识仅接收直接关联当前项目的文献。服务复核修订、内容哈希、定位与索引指纹，由有权审核者另行确认。默认检索排除提议、争议和失效项。文献换版不会替换旧引用。撤权或解除关联后再次读取仍要核权。已下载的文件无法收回。

## 固定版本的来源和影响

将产物版本 UUID 传给 `project.provenance(versionId)`。关系方向从输入指向使用它的结果。客户端可以用 `stale_input_ids` 标注沿用旧输入的路径，分别提供计算时版本、读取时版本头和编辑前版本。

- `input_version_ids` 的顺序和重复位置均保留。由人工或客户端上传的输入关系属于上传方声明。只有成功的执行记录与产物、作者、项目、输入和结果相符时才显示为实际执行。
- `parent_id` 说明编辑历史，`head_id` 是读取瞬间的版本头。两者都不会被当作计算输入。旧输入提示只反映版本变动，不能说明数值有错。
- 工作流图描述计划。这里的箭头来自已经封存的结果，未发布草稿、失败计算、个人工作区和独立 Workbench 版本不出现在图中。

`GET /api/v1/projects/{projectId}/provenance/{id}` 的 `id` 是 项目产物版本 UUID。默认 `scope=impact` 返回所选版本、上游、使用它的直接与间接下游，以及下游的其他输入。`scope=inputs` 仅返回所选版本及其依赖。每步限定同一项目。请求超过 512 个版本时返回 `413 provenance_too_large`，不会把截断结果当成完整清单。可对具体下游结果只查上游。缺失或不可信关联会阻止导出。

每个节点用 `origin` 标记实际来源。只有 `executor` 带有公开的工具运行记录。其余节点的 `run` 均为 `null`。

| `origin` | 版本如何产生 | 如何继续 |
| --- | --- | --- |
| `upload` | 用户直接保存 | 核对编辑历史和声明的输入 |
| `client_upload` | 获授权的外部客户端发布首版 | 核对其声明的输入 |
| `client_edit` | 用户接受外部客户端的修改提议 | 通过 `parent_id` 检查编辑前版本。沿用原版本的计算输入 |
| `workflow` | 工作流经确认发布报告 | 查看共享输入。需重做时由作者在原工作流中复核并发布 |
| `agent` | 可选平台记录的协作组输出或人工接受的编辑 | 由有权查看该组的成员核对步骤，不能据此自动重放 |
| `executor` | 项目工具完成实际计算，包括委托运行 | 当前有写入权、工具可用且符合策略时可重跑 |

安装平台表的项目中，协作组的主文件、附属文件和经审阅保存的编辑沿用公共版本。来源查询每张图只检测一次当前数据库 schema。归属、任务状态或产物回执不符时拒绝标注该图。任务阶段、组成员和指令保持私有。工作流中的协作交接只接收当前项目授权范围内的明确版本。

工作流报告必须与已成功任务的项目、作者、产物和发布版本完全匹配。仅给上传文件命名为 `workflow-report` 无法获得该标记。项目成员可以导出封存文件及其共享依赖，清单不返回私人任务 ID、模板、节点参数或审批内容。一个报告可作为其他工具的固定输入，但局部重算若需要重新生成该报告，系统会停止并提示先重做工作流。

外部客户端的授权人记为版本作者。人工接受修改后仍保留客户端来源。撤销授权会阻止后续调用，保留既有版本与审计记录。只有有权查看该客户端审计的授权人或项目管理者，才可通过 `GET /api/v1/projects/{projectId}/external-clients/{clientId}/audit` 核对客户端、请求与审阅者。来源图和 JSON-LD 不包含客户端身份、凭据或提议正文。

### 导出复现清单

下面两段 TypeScript 放在同一浏览器模块中，使用[已登录客户端](frontend/sdk.md)。从 `@ferae/client/protocol` 读取公开的来源图与重跑工具。`exportInputs` 仅查询起点的上游，返回轻量 JSON-LD 文本，调用方可以按项目保密要求另存。

```ts
import type { FeraeClient } from '@ferae/client'
import { provenance, replay, replayReceipt, resumePlan, verifyPins } from '@ferae/client/protocol'

export async function exportInputs(client: FeraeClient, projectId: string, versionId: string) {
  const project = client.project(projectId)
  const graph = await project.provenance(versionId, 'inputs')
  return JSON.stringify(provenance.manifest(graph), null, 2)
}
```

清单包含版本、SHA-256、大小、作者和有序依赖。实际工具运行另有时间、工具版本、环境标识和输出。按权限单独下载 `GET /api/v1/artifact-versions/{id}/content` 并核验哈希。清单不含令牌、私有提示、文件字节或临时链接。若运行记录未保存模型或精确环境镜像，无法从清单推断这些数据。同一输入重跑也可能产生不同字节。

## 只重跑受影响的步骤

在有真实运行记录的目标节点上，用空集合预览按原输入重跑该节点。替换某个参数时，传入图中要替换的**旧输入版本 ID**。`planReplay` 将它映射到该次查询返回的 `head_id`，沿改动路径安排重算，复用其余输入。目标本身、没有新版的输入以及与其他被选输入相依的下游版本不能同时充当替换项。遇到手工编辑、客户端修改、协作组输出或工作流报告等需要人工处理的中间结果时，先由有权用户重做相应步骤。

```ts
export async function previewReplay(
  client: FeraeClient, projectId: string, versionId: string,
  selection: ReadonlySet<string> | 'resume', signal: AbortSignal,
) {
  const { user } = await client.auth.me(signal)
  if (!user) throw new Error('请先登录')
  const project = client.project(projectId, signal)
  const graph = await project.provenance(versionId, 'inputs')
  if (!graph.can_write) throw new Error('当前项目仅可读取')
  const target = graph.version_id
  const journal = replayReceipt(user.id, graph.project_id, target)
  const prior = journal.read()
  let plan: ReturnType<typeof provenance.planReplay>
  if (selection === 'resume') {
    if (!prior) throw new Error('请先核对已有任务，没有可续接的记录')
    plan = resumePlan(graph, target, prior)
  } else {
    if (prior) throw new Error('已有重跑记录，请先核对上次进度')
    plan = provenance.planReplay(graph, target, selection)
  }
  const receipt = await journal.bind(plan, prior)
  await verifyPins(project, graph, plan, signal)
  return {
    changes: [...plan.changes],
    steps: plan.steps.map(({ id, kind, run }) => ({
      id, kind, tool: run.tool, version: run.version, environment: run.environment,
    })),
    async submitAfterConfirmation(update: (id: string, status: string) => void) {
      signal.throwIfAborted()
      if (!journal.save(receipt)) throw new Error('无法保存续接信息，未提交任务')
      const outputs = await replay(project, graph.project_id, plan, receipt.attempt, signal,
        run => update(run.id, run.status))
      journal.clear(receipt)
      return outputs.get(target)
    },
  }
}
```

先显示 `changes` 中的新旧版本、`steps` 中每一步的工具和环境。用户明确确认后才调用 `submitAfterConfirmation`。该示例为便于断线续接，在浏览器无法保存记录时停止提交。`replay` 逐步访问 `POST /api/v1/runs`，核对工具绑定、项目、输入顺序和已封存输出，生成新产物，保留旧版本。专门审批的操作要为本次输入申请新批准，并走[带批准编号的运行接口](frontend/agents.md)。

### 断线后继续

- 以同一账号重新查询目标版本，传 `'resume'` 重新预览，核对后再提交。每一步复用同一尝试编号和该步版本生成的幂等键。若此前选择把 CSV v1 换成 v2，期间又产生 v3，`resumePlan` 保留 v2，`verifyPins` 核对它仍属于同一产物。要切换到 v3，先检查已提交任务，清除旧记录后再创建新计划。
- `replayReceipt` 默认按用户、项目和目标版本在 `sessionStorage` 分开保存尝试编号、建立时间、指定版本和计划摘要。有效期为 24 小时。成功后示例调用 `clear`。关闭标签页、过期或清空存储后，先查询任务记录再决定是否重新执行。
- 中断 `signal` 会停止跟踪和后续提交。已经入队的任务仍可能继续。另用有效会话的 `client.project(projectId).task(runId)` 查询，按用户决定调用 `cancel(runId)`。放弃续接只清除本次记录。

## 实现和验证

[来源查询](../server/provenance/service.ts)读取已有的版本、任务、执行和约束核验记录，无需额外后台调度器。公开 SDK 的[来源分析](../sdk/client/src/protocol/provenance/lineage.ts)、[执行](../sdk/client/src/protocol/provenance/replay.ts)和[续接](../sdk/client/src/protocol/provenance/receipt.ts)可以分别接入。清单借鉴 [RO-Crate 1.2](https://www.researchobject.org/ro-crate/specification/1.2/provenance.html) 的 `CreateAction` 并增加 `vr:` 版本信息，不包含完整 RO-Crate 打包。

按[贡献指南](../CONTRIBUTING.md)准备 Node.js 24、锁定依赖和 Docker。从仓库根目录检查示例类型，并运行自动创建和回收一次性数据库的集成测试。

```sh
node node_modules/typescript/bin/tsc -p examples/evidence-comparison
npm run test:integration
```

[证据对照](../tests/research/evidence-comparison.test.mjs)、[项目来源图与续接](../tests/research/provenance.test.mjs)、[协作组产物](../tests/research/provenance-platform.test.mjs)和[工作流报告](../tests/workflow/workflow-provenance.test.mjs)覆盖不同来源。[示例测试](../tests/domain/example-apps.test.ts)默认使用短摘录。复验完整 PDF 时，把获准使用的文件命名为 `1807.06209v4.pdf`、`2112.04510v3.pdf`，放在仓库外，设置 `PDF_DIR` 指向该目录，将最后一条命令换成以下命令。测试不会下载文献。

```sh
npm run test:integration -- --published-pdfs "$PDF_DIR"
```
