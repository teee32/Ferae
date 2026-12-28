# 科研工作区、证据与版本溯源

[接入指南](README.md) · [检索](search.md) · [问答](conversations.md) · [Agent 与产物](agents.md) · [协议](../api/README.md)

以刚上传的燃机资料为例，建立可核对的研究记录。以下路径都以主服务 `/api/v1` 开始。项目目录可共享，研究记录属于本人。新建和保存需要项目写入权，读取与导出要求本人仍有项目读权。使用原文检索、保存证据和 Markdown 导出无需模型。

## 问题、假设和证据

```mermaid
flowchart LR
    Q[研究问题] --> H[备选假设]
    H --> E[支持、反驳或待核验证据]
    B[项目范围内的原文块] --> E
    E --> C[引用证据 ID 的主张]
    H --> P[实验计划]
    P --> R[用户填写的结果]
    C --> O[指定版本的 Markdown]
    R --> O
```

`GET /projects/{projectId}/science` 列出本人已有记录。点击新建后提交问题，保存返回的 `id`、`version` 和整个 `draft`。检索候选来源与保存研究结论分开。以下 TypeScript 连续片段使用[已登录的客户端](sdk.md)，不会自动接受排名第一的证据。

```ts
import type { FeraeClient, operations } from '@ferae/client'

type Study = operations['get_projects__projectId_science__id']['responses'][200]['content']['application/json']
type Evidence = Study['draft']['evidence'][number]
type Source = NonNullable<Evidence['source']>

export async function startStudy(client: FeraeClient, projectId: string, signal: AbortSignal) {
  const path = { projectId }
  const { data } = await client.api.POST('/api/v1/projects/{projectId}/science', {
    params: { path }, body: { question: '哪些变量会影响燃气轮机效率？' }, signal,
  })
  if (!data) throw new Error('未取得记录，请重新查看研究列表')
  return data
}

export async function findSources(client: FeraeClient, study: Study, q: string, signal: AbortSignal) {
  const { data } = await client.api.GET('/api/v1/projects/{projectId}/science/sources', {
    params: { path: { projectId: study.project_id }, query: { q } }, signal,
  })
  return data?.items ?? []
}
```

输入 `turbine`。显示候选块的 `title`、`quote`、`locator`、资料和修订。先打开原文，再由研究者判断能否支持所选假设。没有结果时先检查所选项目内可见、已解析的资料。引用已经存在的[问答](conversations.md)或[阅读路径](search.md)时，还要经过以下步骤。

1. `GET /projects/{projectId}/science/questions` 取本人问题摘要，选择后 `GET /projects/{projectId}/science/questions/{id}` 读取仍获准的回答。只看见问题标题不能推断答案仍可用。
2. 以 `POST /projects/{projectId}/science/sources` 提交 `{ citations }`，每次 1–32 项。每项只取 `document_id`、`revision_id`、`source_block_id`、`quote`、`locator`。务必取原始引句和 locator。不要复制展示用的缩略或高亮文本。
3. 使用响应的 `items[]` 作为候选，保留 `content_hash`、`source_fingerprint` 和完整定位器。返回失败时请用户重查，不能替换成相邻句、摘要或新版本。

## 保存、计划与导出

下例的 `source` 是用户选中的候选块，`interpretation` 是用户输入的判断。示例为一项新假设创建新 ID，不修改已有证据 ID。编辑界面应把本次修改放入草稿，在所有操作完成前保留草稿与基线，避免双击重复创建。

```ts
export async function addEvidence(
  client: FeraeClient, study: Study, source: Source,
  interpretation: { statement: string, stance: 'support' | 'refute', note: string },
  signal: AbortSignal,
) {
  const path = { projectId: study.project_id }
  const { data: checked } = await client.api.POST(
    '/api/v1/projects/{projectId}/science/sources/verify',
    { params: { path }, body: { sources: [source] }, signal },
  )
  if (checked?.items[0] !== true) throw new Error('请重新选取原文')
  const id = crypto.randomUUID()
  const hypothesis = { id, statement: interpretation.statement, rationale: '', counterexample: '' }
  const evidence: Evidence = {
    id: crypto.randomUUID(), hypothesis_id: id, source,
    stance: interpretation.stance, note: interpretation.note,
  }
  const draft: Study['draft'] = {
    ...study.draft, selected_id: id,
    hypotheses: [...study.draft.hypotheses, hypothesis],
    evidence: [...study.draft.evidence, evidence],
    plan: { ...study.draft.plan, confirmed: false },
  }
  const { data } = await client.api.PUT('/api/v1/projects/{projectId}/science/{id}', {
    params: { path: { ...path, id: study.id } }, body: { version: study.version, draft }, signal,
  })
  if (!data) throw new Error('请重新核对保存结果')
  return data
}

// Only call after the user reviews the selected hypothesis, evidence, plan and claim.
export async function confirmPlanAndClaim(
  client: FeraeClient, saved: Study,
  reviewed: {
    plan: Pick<Study['draft']['plan'], 'data_sources' | 'variables' | 'controls' | 'steps' | 'metrics' | 'criteria'>,
    evidenceId: string, kind: 'fact' | 'inference', text: string,
  },
  signal: AbortSignal,
) {
  const evidence = saved.draft.evidence.find(row => row.id === reviewed.evidenceId)
  if (!evidence?.source || evidence.stance === 'pending' ||
      evidence.hypothesis_id !== saved.draft.selected_id || !reviewed.text.trim()) {
    throw new Error('请为选定的假设核对原文和主张')
  }
  const draft: Study['draft'] = {
    ...saved.draft,
    plan: { ...saved.draft.plan, ...reviewed.plan, confirmed: true },
    claims: [...saved.draft.claims, {
      kind: reviewed.kind, text: reviewed.text.trim(), evidence_ids: [evidence.id],
    }],
  }
  const { data } = await client.api.PUT('/api/v1/projects/{projectId}/science/{id}', {
    params: { path: { projectId: saved.project_id, id: saved.id } },
    body: { version: saved.version, draft }, signal,
  })
  if (!data) throw new Error('请重新读取研究版本并核对修改')
  return data
}

export async function exportStudy(client: FeraeClient, saved: Study, signal: AbortSignal) {
  const { data } = await client.api.GET('/api/v1/projects/{projectId}/science/{id}/export', {
    params: {
      path: { projectId: saved.project_id, id: saved.id },
      query: { version: saved.version },
    }, signal,
  })
  return data?.markdown
}
```

调用顺序为 `startStudy`、`findSources`、`addEvidence`。在 `addEvidence` 返回的草稿中显示选定假设和对应证据，用户填写并核对下列六项后再提交。传入证据的草稿 ID，保留用户实际写的主张。最后将 **`confirmPlanAndClaim` 返回的新版本** 传给 `exportStudy`。确认之前只保存草稿，不要为通过校验虚构实验结果。

`409 INCOMPLETE_REPORT` 表示缺少已确认计划、选定假设的有效证据，或至少一条有原文支持的主张。每条主张均需正文和关联证据。`results` 可暂空。收到 Markdown 后按[引用回跳](reading.md#报告引用回跳)处理其中的定位链接。

- `source` 来自原文。`id` 在草稿内部关联假设、证据和主张。`hypothesis_id` 必须存在，`claims[].evidence_ids` 不能重复或指向待核验的 `pending` 项。区分原文事实 `fact` 和研究者推断 `inference`，实验结果写入 `results`。
- 计划至少填写 `data_sources`、`variables`、`controls`、`steps`、`metrics` 和 `criteria`。呈现风险、局限和待办。选择了明确假设并由用户复核后才能把 `plan.confirmed` 设为 `true`。改变假设、来源或计划时再次要求确认。
- 保存与导出都要使用最新读取的 `version`。`409 VERSION_CONFLICT` 保留当前草稿，重读记录后由用户对比、合并或另存。`409 SCIENCE_SOURCE_CHANGED` 重新核对来源。恢复页面用 `GET /projects/{projectId}/science/{id}`；不可用来源可能返回 `null`，不能从本地缓存补回。
- 导出响应是 `{ markdown }`。提供下载时将内容作为文本，预览中按不可信 Markdown 处理。导出不会直接修改资料库或向其他成员发布。要协作时由用户选择可共享的内容和版本。

## 共享知识和约束

研究原文、个人结论、项目知识和执行约束分别展示。建议先展示现行记录与变更依据，再由有管理权的用户明确审阅。以下例子使用 `const project = client.project(projectId)` 的连接方式。项目 ID 取自刚才的记录。

```ts
export async function proposeLimit(client: FeraeClient, projectId: string) {
  const project = client.project(projectId)
  return project.constraints.propose({
    title: '试验台梁的质量上限', reason: '试验台允许负载为 3 kg', status: 'proposed',
    rule: {
      scope: { kind: 'beam-result', actor: 'any' },
      check: {
        type: 'quantity', from: { source: 'result', validator: 'beam-v1' },
        field: 'mass', comparison: 'max', limit: { value: 3, unit: 'kg' },
      },
    },
  })
}

export async function approveReviewedLimit(
  client: FeraeClient, projectId: string, reviewed: { constraint_id: string, revision: number },
  reason: string,
) {
  return client.project(projectId).constraints.review(reviewed.constraint_id, {
    revision: reviewed.revision, action: 'approve', reason,
  })
}
```

上面是**另一项**梁计算示例。仅在登记相应工具且用户确实要设置质量限制的测试项目中执行。函数分开绑定“提出”和“批准”两个动作。审阅时复核作用范围、来源、单位、阈值和预期影响。`project.constraints.list(true)` 查历史，`list()` 查当前状态。动作包括 `submit`、`approve`、`reject`、`disable`。拒绝或停用不能通过本地状态覆盖，修订冲突后重取。执行资格与最终发布由服务器复核。

| 知识管理动作 | 在同一个 `project` 上调用 | 应检查的结果 |
| --- | --- | --- |
| 创建提案 | `knowledge.propose({title, content, sources})`，来源按[请求契约](../api/operations.md)选择 | 保存 `entry_id`、`version` 和 `head_version`。修改要带 `entry_id` 和 `expected_version` |
| 查看、核对与审阅 | `knowledge.history(entryId)` 对应的 HTTP 接口为 `GET /projects/{projectId}/knowledge/{entryId}`。`knowledge.review(entryId, {expected_version, action, note})` | 负责人选 `approve`、`reject` 或 `archive`。新提案待审时保留原有效确认版 |
| 检索与向量化 | `knowledge.search({q, mode: 'fulltext'})`；需要语义检索时经授权调用 `knowledge.index(entryId, {version, provider_id})` | 默认检索确认版，分类处理冲突、过期和陈旧来源。管理页可查 `latest` 或 `history` |
| 作为研究作业的明确输入 | `project.research` 的 `knowledge` 中传入所选 `entry_id`、`version` 和 `content_hash` | 只使用本次用户选择的可用条目。普通命中、待审稿或条件匹配不自动成为模型输入 |

## 文件版本、交接和图谱

1. 从[运行结果](agents.md)取得 `version_id`，用 `project.version(versionId)` 打开固定版本。`project.head(artifactId)` 取得当前封存头。核对这两个 ID，在另一个人已提交新版时保留当前阅读的版次。
2. `project.provenance(versionId, 'inputs')` 展开输入，省略第二个参数查影响范围。按返回节点和边构图。`GET /projects/{id}/graph` 是项目资料关系，和产物版本溯源的节点类型各自独立。被过滤的节点不可从别处缓存补齐。
3. `project.handoff()` 取交接。用户确认后 `project.saveHandoff({version, decisions, todos, selected, suggestions})` 保存选择，首次创建以 0 为基线。`selected` 每项是 `{artifact_id, version_id}`。从旧会话返回时用 `project.resume(threadId)` 单独载入交接，旧消息和输入版本保持不变。
4. 在两个已登录窗口验证并发修改、按旧版本导出、旧文件回看和来源失效。再让协作者确认能查看项目允许的交接或版本，不能读取他人的私人研究记录和提示。
