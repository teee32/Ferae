# 项目规则和执行审批

在项目内打开「项目知识 → 刚性约束」。选择产物类型、操作人、工具或单份文件，明确数值的工程含义，提交依据，再由项目管理者确认生效。知识检索可以帮助人找到参考资料，规则检查直接读取项目生效版本。模型没有调用检索工具也必须通过检查。

## 为梁设置质量上限

下面用同源 Reading SDK 提出规则。`project_id` 是当前已登录会话可以编辑的项目。只有能管理项目的用户才能批准。服务会检查当前用户，界面隐藏按钮不能代替权限检查。

```ts
import { connectReading } from './domain-sdk/reading.js'
const client = connectReading({ project_id })
const draft = await client.constraints.propose({
  title: '梁质量不得超过 3 kg',
  reason: '按试验台允许质量核对',
  status: 'proposed',
  rule: {
    scope: { kind: 'beam-result', actor: 'any' },
    check: {
      type: 'quantity', from: { source: 'result', validator: 'beam-v1' },
      field: 'mass', comparison: 'max', limit: { value: 3, unit: 'kg' },
    },
  },
})
```

用户查看范围、单位、上限和依据并明确批准后，再由登录态客户端调用

```ts
await client.constraints.review(draft.constraint_id, {
  action: 'approve', revision: draft.revision, reason: '已核对试验台文件和单位',
})
const active = await client.constraints.list()
const history = await client.constraints.list(true)
```

`GET /api/v1/projects/{projectId}/constraints` 默认取生效版。加 `?history=true` 可查各版本及事件。`POST` 同一路径创建，更新时同时提供 `constraint_id` 和最新 `expected_revision`。状态为 `draft` 时仅作者可以 `submit`。`proposed` 等待项目管理者 `approve` 或 `reject`。批准后旧生效版变为 `superseded`。管理者可 `disable` 当前生效版。决定通过 `POST /api/v1/projects/{projectId}/constraints/{id}/review` 记录。写冲突返回 409。拒绝或未审阅的后续提案不会替代当前规则。

外部客户端可以申请 `constraint.propose`，只允许提出待审阅版本。没有允许客户端自行批准或停用规则的工具。签发人即使也是管理者，仍须在登录态另行作出明确决定。审计保留用户、客户端、操作、版本、原因和时间。历史记录随项目保留。撤权后不能继续访问项目。

## 选择可执行的语义

范围支持 `kind`、`tool`、`artifact_id` 及 `actor`（`any`、`automation`、`human`）。未设置的范围字段不缩小适用范围。多条适用规则必须同时成立。只约束一种工具的规则不会覆盖其他工具或手工文件，约束正式交付物时请按文件类型或已有文件 ID 绑定。

| 检查 | 含义与输入 |
| --- | --- |
| `quantity` | `comparison` 明确为 `min`、`max` 或 `equal`，`limit` 是带单位的数值。3000 g 符合最大 3 kg，3001 g 违反。用十进制表示和整数倍率换算 |
| `enum`、`required` | 从固定输入或验证器结果读取字段，枚举精确匹配字符串，必填拒绝缺失、空值和空字符串 |
| `forbid` | 禁止在该范围 `execute`、`publish` 或 `edit`。发布禁令会在可以提前判断时直接拒绝任务 |
| `protect` | 保护整份已存在的文件，或使用 `field` 指定 JSON 字段路径。原值或新值无法确定时阻止接受。通用文本片段和二进制区域保护需由领域验证器或对应编辑服务处理 |
| `input_version` | 必须引用指定的同项目封存 `version_id`。上游更新后仍按用户指定的版本校验 |
| `environment` | 只接受明确列出的执行环境 `values`。没有可核验的环境记录时不予通过 |
| `validate` | 必须由对应的可信验证器对本次输入和输出给出验证结果 |
| `approval` | 匹配的操作必须附运行许可。`each` 逐次批准，`budget` 可批准多次完全相同的操作。手工上传无法绑定运行许可，因此匹配时不能发布。需要保留手工编辑时把范围设为 `actor: 'automation'` |

`from: { source: 'input', index: 0 }` 读取第一个固定输入 JSON。`from: { source: 'result', validator: 'beam-v1' }` 只使用服务器注册的复核程序返回的量。`field` 使用点分路径，例如 `section.material`。每一级都要有显式的 JSON 对象字段。可以保护整个数组，不能用数组自身的 `length` 代替工程尺寸。支持 mg、g、kg，um、mm、cm、m，N、kN，Pa、kPa、MPa、GPa，ms、s 和无量纲 1。质量和力不能直接比较。需要转换力时由领域代码明确重力加速度。

要求施加的试验质量恰为 5 kg，可以对输入字段 `payload` 指定 `equal`。不得施加超过 5 kg 的试验质量，使用 `max`。要求最低承载能力时，需要受信验证器独立计算的承载力、相应单位与 `min`，并声明采用的材料依据、失效准则和安全系数。示例梁程序没有作这项认定。

内置 JSON 检查使用严格 UTF-8 解析，并用 Microsoft 的 `jsonc-parser` 3.3.1（MIT）检查原始数字和字段。含重复键、超出安全整数范围、转换成 JavaScript 数值时丢失十进制有效位、数字文本长于 128 字符或嵌套超过 128 层的文件无法作为证明。相同量的 `30e-1` 和 `3.00` 可以比较。原始文件仍可作为普通数据或草稿保存。

## 私人 Linux 实验与正式计算

项目「科研环境」中的手动实验使用个人会话。启动 JupyterLab、应用环境、执行命令与重投任务分别按 `linux.lab`、`linux.apply`、`linux.submit` 检查。其中重投沿用原任务类型。匹配的 `kind` 为 `environment-snapshot`，`actor` 为 `human`，环境是本人选中的不可变环境 ID。全项目执行禁令在交给执行服务之前生效。取消、停止和取回自己的实验文件不需要运行许可。

禁止发布时仍可保留私人实验。向项目共享实验副本时再次核验当前规则、环境和写权限。私人命令无法提供正式运行的批准、不可变输入或可信验证器证据，命中这些要求时会被拦截。实验副本没有正式版本或工程合格标记，按某一种公共版本 `kind` 编写的规则只管该类型。若需一律禁止手动分享，请使用下列规则。

```json
{ "scope": { "kind": "environment-snapshot" }, "check": { "type": "forbid", "operation": "publish" } }
```

需要正式结果时使用[固定 Linux 工具](agent-linux.md)和公共运行接口。直接登录主机和已经交给用户的交互式终端不受平台逐条命令审查。收回主机权限或终止这类会话还需在执行主机上处理。

## 添加一个可信结果验证器

应用宿主在接收请求和启动工作者前注册一次。不要提供上传和动态执行自定义代码的接口。验证器用固定的版本化名称，只接收服务端重读并验过摘要的输入输出。它应当是有界的本地同步代码，遇到无法复核的情况返回 `undefined`。下例演示如何独立复核整数件数与单件质量，不接受模型自行声称的合格标志。

```ts
import { registerResultValidator } from './server/constraints/enforce.js'
import { jsonEvidence } from './server/constraints/evidence.js'
import { z } from 'zod'

const parts = z.strictObject({
  count: z.int().min(1).max(1000), grams_each: z.int().min(1).max(100000),
})
const report = z.strictObject({ total_grams: z.int().positive() })
registerResultValidator('parts-v1', ({ inputs, output }) => {
  if (inputs.length !== 1 || inputs[0].length > 4096 || output.length > 4096) return
  const item = parts.parse(jsonEvidence(inputs[0]))
  const claimed = report.parse(jsonEvidence(output))
  const total = item.count * item.grams_each
  if (claimed.total_grams !== total) return
  return { mass: { value: total, unit: 'g' } }
})
```

采用 `quantity` 读取 `parts-v1` 的 `mass`。一个完整的域实现见[梁求解器与独立参考解](../server/engineering/beam.ts)。程序版本、注册名称和验证语义应一起演进。不要替换旧名称下的行为。验证器不可用、抛错、证据缺失、维度不相容，或需要重读的证据总量超过 8 MiB 时，结果为 `constraint_unverified`。违反已知条件时返回 `constraint_violation`。失败不会推进头。未封存上传可保留至现有草稿清理期限，实验数据也可以保存在与正式结果明确分开的草稿类型中。类型标签本身不代表通过复核。

若测量值是若干有限十进制数的乘积，可在可信验证器中返回 `new MeasuredProduct('kg', [500, 100, 50, 2700, 1e-9])`，从 `server/constraints/rules.ts` 导入。这里按毫米尺寸、密度和立方毫米换算系数计算质量。比较使用完整的十进制乘积，`value` 供显示。不要先把乘积舍入再交给验证器。本地实例只用于结果验证，网络请求仍沿用 `{value, unit}`。

## 允许一次操作或最多五次重试

`GET /api/v1/projects/{projectId}/run-approvals` 返回本人请求或可管理项目的审批记录。默认先列待审批请求，然后按创建时间降序和编号排序。使用 `offset` 和 `limit`（1–200，默认 200）翻页，`status` 可选 `pending`、`approved`、`rejected` 或 `revoked`。`total` 和 `has_more` 只计算有权查看、符合筛选的记录。切换页面或恢复连接后，使用 `await client.approvals.list({ id: request.id })` 根据申请编号直接查询。`POST` 提交精确的工具、版本、环境、产物类型、顺序固定的输入版本列表，以及更新时的目标文件和预期头。参数也应封存在输入版本内。管理者可通过 `POST .../run-approvals/{id}/review` 审批、拒绝或撤销。发起人可撤销已经批准的许可。

```ts
const tool = { tool: 'plot_csv', version: '1', environment: 'local' }
const target = { kind: 'svg', input_version_ids: [csvVersionId] }
const request = await client.approvals.request({ ...tool, ...target })
// 只在用户明确审阅这个操作后执行以下授权
await client.approvals.review(request.id, {
  action: 'approve', max_runs: 5,
  expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
  reason: '允许在当前 CSV 上重试制图，最多五次',
})
const key = crypto.randomUUID()
const run = await client.run(tool, { ...target, approval_id: request.id }, key)
```

- 许可绑定发起者、外部客户端（若有）、项目、上述完整输入、适用规则版本、到期时间和次数。单份许可最多 100 次，`each` 只能为 1。同一幂等键重试不会再扣次数。另行提交会原子扣次。失败的实际尝试也计入预算。改变参数意味着不同输入版本，须重新审阅。已选定的多组不同参数可以一起复核，每个操作仍有独立的单次许可。
- 规则选择在服务端完成。模型对操作的建议只是一条意见。授权范围内可以自动继续，必须人工确认的节点仍须本人确认。项目 API、受限 MCP 与 CLI 复用同一运行服务。
- 私人执行器绑定原始连接。连接尚未建立或已被移除时，申请与批准会返回 `409 approval_changed`。请先选择可用环境再提交新申请。管理者仍可拒绝旧请求，申请人或管理者仍可撤销已批准的许可。重用原别名不会将许可转移给另一台主机。
- 创建运行、外发前、核对远端状态、恢复以及封存结果时按适用阶段复查当前权限、版本、审批和硬性条件。新执行器应在外部副作用前调用 `await request.authorize?.()`。不可撤回已经被远端收到的数据或操作。最终事务仍会拒绝迟到、取消、过期租约、失效授权及冲突的结果。
- 确认规则与发布事务使用相同的项目锁。已通过的版本保存当时的规则 ID 与修订。领域执行器还可以用 `evidenceInputs` 指定最终报告需要重新核验的中间测量版本。普通文件分支不会推断每个引用都是测量值。查看[来源图](provenance.md)时，请区分原始检查记录和当前规则。
- 这些规则保护 Reading 受控的项目运行、项目产物和相关编辑。独立 Workbench 的工具有自己的受信宿主和权限。普通文献上传、用户私笔记和绕过平台直接操作的主机文件不会自动变为经过工程认证的结果。

参考[规则实现](../server/constraints/rules.ts)、[限值测试](../tests/research/constraints.test.ts)、[真实数据库并发与撤权测试](../tests/research/constraint-project.test.mjs)、[审批撤销](../tests/workflow/approval-revocation.test.mjs)和[外部文件建议](external-agents.md)。

## 一次确认多组不同的参数

项目管理者可以一次审阅本人提出的 2 至 5 个具体操作。先将各组参数分别保存成不可变输入，再使用原有 `client.approvals.request` 逐项申请。审批前向用户展示每项申请的版本、程序、环境、用途和策略。批量批准不提交任务。

```ts
// reviewed 是用户刚刚逐一核对过的待审申请。仅在本人点击确认后调用。
const { items } = await client.approvals.approveBatch({
  ids: reviewed.map(item => item.id),
  reason: '比较以下五组固定尺寸，每组仅求解一次',
  expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
})
```

`POST /api/v1/projects/{projectId}/run-approvals/approve-batch` 按提交顺序返回许可。只接受同一项目、程序、版本、环境、输出类型、相同输入项数和不同的有序输入版本组合。每个许可各自绑定一项操作，用原有 `approval_id` 提交，额度固定为一次，可单独撤销。仅允许另存新产物。外部客户端或其他用户的申请、覆盖原文件、改变过的规则、已失效的环境、已处理的申请都不能混入。

项目要求逐次审批时，整批返回 `409 approval_each_required`，需打开具体申请逐项确认。任一检查失败时整批批准与其事件一起回滚，原申请和已经保存的输入仍然保留。审批与运行分开。若在收到批准回执前断线，先按原申请编号查审计状态。任务开始后有独立的成功、失败和取消记录，已经发布的版本不会随另一项失败而撤销。见[真实并发与回滚测试](../tests/domain/batch-approvals.test.ts)。
