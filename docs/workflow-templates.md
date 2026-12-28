# 从一次成功操作保存个人模板

Ferae 线性模板从已经成功的步骤提取输入和依赖。用户在独立应用中选择步骤、保存模板、预览跨项目复制，再为目标项目重新选择文件。需要画布和人工复核时，另见[可视工作流](visual-workflows.md)。首版升级基线为 `c1a9360752fca8a096d10a9dcf28b7240635b0e2`，升级前停止旧 worker。[迁移 036](../server/migrations/036-workflow-templates.sql) 新增个人模板版本表，扩展作业类型和文件格式约束。该制图示例不需要模型、SSH、插件授权或外发预算。

## 在两个测试项目间复制模板

1. 在项目 A 上传 `one.csv`，填写横轴 x、纵轴 y。列名区分大小写。运行成功后可查看每步的实际输入、文件修订、表格或 SVG。
2. 由用户选择要保留的步骤、填写名称和调整说明。把输入 CSV 和两个列名设为每次填写，也可把图表类型和最多绘制行数设为参数。若只保留绘图，给 `s3_data` 传一个两列数据 CSV 的修订，第一列作为类别，第二列作为数值。
3. 保存后先预览复制到项目 B 所需的工具、环境和参数。用户确认后再复制。在 B 上传 `two.csv`，填写 month、count。新图应含 Feb 89，回到 A 的运行记录仍可下载包含 B 27 的原图。
4. 使用不存在的列名时，第二步会指出缺列。第一步的表格仍可查。将 `FERAE_DISABLED_WORKFLOW_TOOLS=chart.plot` 同时应用到 API 与 worker 可停用新制图，旧图仍可读。当前用户失去资料或项目权限后，原链接也会被拒绝。

在空的临时目录中准备数据，或直接用下一节的内存示例。

```sh
printf 'x,y\nA,11\nB,27\n' >one.csv
printf 'month,count\nJan,52\nFeb,89\n' >two.csv
```

输入为 UTF-8 CSV，支持引号、BOM 和 CRLF。每份最多 512 KiB、64 列、5000 行、5 万个数据单元格，单条记录最多 32768 个字符，列名不重复且最多 200 字符。图表按原行序绘制前 1–2000 行，横轴为等距类别，纵轴为有限数值。上传会把文件加入项目，模板和作业按用户私有。客户端展示步骤时区分本次填写的值、固定值和上游产物。模板更新后仍可读取原运行的模板版本，重新填写参数后再次运行。

## API

在已通过[公开 SDK](frontend/sdk.md)登录的浏览器 ES 模块中运行。此处 `client` 为已登录的 `FeraeClient`。修改 A、B 为两个允许本人上传资料和写入的测试项目 UUID。使用合成文件，示例会在两项目各创建一份资料、一项作业和一份模板，再给 A 的模板追加一版。下列相对路径都经 `call` 加上 `/api/v1`。字段见[公开 OpenAPI](openapi.json)。

```js
const A = '项目 A UUID', B = '项目 B UUID'
const http = client.bindSession()
async function call(path, data, key, method = data ? 'POST' : 'GET') {
  const headers = key ? {'Idempotency-Key': key} : {}
  const form = data instanceof FormData
  if (data && !form) headers['Content-Type'] = 'application/json'
  const r = await http.request('/api/v1' + path, {
    method, headers, body: form ? data : JSON.stringify(data),
  })
  const json = await r.json()
  http.signal.throwIfAborted()
  return json
}
async function upload(project, text) {
  const f = new FormData()
  f.append('project_id', project)
  f.append('file', new File([text], 'sample.csv', {type:'text/csv'}))
  const d = await call('/documents', f)
  return {document_id:d.id, revision_id:d.revision_id}
}
const base = p => '/projects/' + encodeURIComponent(p) + '/workflows'
async function inspect(id) {
  const job = await client.waitForJob(id, { signal: http.signal })
  http.signal.throwIfAborted()
  if (job.status !== 'succeeded') throw new Error(job.error_code ?? job.status)
  return (await call('/jobs/' + id + '/steps')).items
}
const first = await upload(A, 'x,y\nA,11\nB,27')
const starter = {file:first, x:'x', y:'y', style:'line', limit:100}
const key = crypto.randomUUID()
const job = await call(base(A) + '/runs', starter, key)
// 只在这个合成示例中主动验证重复提交，不自动重发其他操作。
const same = await call(base(A) + '/runs', starter, key)
if (same.id !== job.id) throw new Error('意外的重复任务')
console.log((await inspect(job.id))[2].output.points)
const draft = await call(base(A) + '/runs/' + job.id + '/draft')
draft.steps[0].inputs.file = {parameter:'s1_file'}
draft.steps[1].inputs.x = {parameter:'s2_x'}
draft.steps[1].inputs.y = {parameter:'s2_y'}
if (!window.confirm('确认保存这份测试模板？\n' + JSON.stringify(draft))) {
  throw new Error('未保存模板')
}
const t = await call(base(A) + '/templates', {...draft, name:'趋势', source_job_id:job.id})
const path = base(A) + '/templates/' + t.id
const target = {target_project_id:B, version:t.version}
const preview = await call(path + '/preview', target)
if (preview.tools.some(tool => !tool.available)) throw new Error('依赖不可用')
if (!window.confirm('复制到 ' + B + '？\n' + JSON.stringify(preview))) {
  throw new Error('未复制模板')
}
const copy = await call(path + '/copy', target)
const second = await upload(B, 'month,count\nJan,52\nFeb,89')
const secondKey = crypto.randomUUID()
const next = await call(base(B) + '/runs', {template_id:copy.id, version:copy.version,
  parameters:{s1_file:second,s2_x:'month',s2_y:'count'}}, secondKey)
console.log((await inspect(next.id))[2].output.points)
await call(path, {name:'新名称',steps:t.steps,version:t.version}, undefined, 'PUT')
console.log(await call(path + '?version=1'))
```

预期两次输出分别为 `[{"x":"A","y":11},{"x":"B","y":27}]` 和 `[{"x":"Jan","y":52},{"x":"Feb","y":89}]`。脱敏的 [模板定义](examples/workflow-chart.json) 可加上首个作业的 `source_job_id` 作为保存请求。服务器按本人作业的成功步骤核对来源，不能上传任意执行计划。

- 项目、文件和修订由现有项目与资料接口创建。作业由 `enqueueJob` 创建，返回 202。重复提交必须复用同一 `Idempotency-Key`。同键不同请求返回 409 `idempotency_conflict`。模板由服务端生成 UUID，版本从 1 追加，版本参数为 1 至 2147483647 的整数，超出范围返回 400。过时编辑返回 409 `version_conflict`。旧作业保留模板快照、参数和文件版本及摘要。
- 输入绑定三选一，分别为 `fixed`、`parameter` 和引用上游步骤 ID 的 `from`。每步一个输出。只允许原顺序和真实依赖，缺口返回 400 `missing_input`。参数名为步骤 ID 加下划线和字段名。复制只传名称、说明、结构、数字和选项。文件和自由文本改为参数，源作业、凭据、授权、会话及旧产物均不带走。请勿在名称与说明填写敏感信息。
- 通过 `GET /jobs/{id}/steps` 读取私有产物，按 `job_id,seq,attempt` 定位，不用文件路径。这些私有步骤不会自动创建公开产物。取消、重试、SSE 分别复用 `POST /jobs/{id}/cancel`、`POST /jobs/{id}/retry`、`GET /jobs/{id}/events`。取消状态为 cancelled。缺工具返回 409 `tool_unavailable`，执行中失效则作业失败。项目外文件返回 403 `workflow_file_denied`，不可见项目或作业返回 404。缺列作业状态 failed、错误码 `missing_column`，不覆盖已成功的产物。

## 扩展与验证

当前可提取 CSV 读取、选列、绘图，以及原研究任务中已成功的内置 `library.search`。每个模板上限 12 步，研究任务只展示前 12 个合格检索步骤。不推断模型回复、任意脚本、插件、草稿或远程会话之间的依赖。

新领域在 `server/research/workflows/definition.ts` 声明带版本的工具、字段、允许的上游类型和单一输出。在 `files.ts` 加入文件类型、版本与授权检查，在 `execute.ts` 通过 ToolGateway 调用已注册的幂等实现。新增来源须在 `store.ts` 明确限定成功记录和输入白名单。新输出补充详情渲染和脱敏测试。不能让客户端提供可执行代码、命令、路径或授权。已有工具行为不兼容时新增版本并保留旧版解释能力。

在仓库根目录用 Node.js 24 运行。先执行 `npm ci`。首行默认只做契约断言。第二行在已准备的独立临时库运行，严禁指向真实数据。若没有测试库，可改用 `npm run test:integration -- --db-port 55463`，由脚本创建和回收测试实例。

```sh
node --import tsx --test tests/v2/workflows.test.ts
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx --test --test-concurrency=1 tests/v2/workflows.test.ts tests/v2/research-task.test.ts
```

断言包括参数与依赖、跨项目复制、并发重放、失败步骤、停用工具与撤权。旧产品界面交互保留在 `31833182a68e2ae5123aac5ef394507264eea9f7:tests/v2/workflows.e2e.ts`。当前浏览器开发入口见[独立客户端工作流示例](frontend/workflows.md#从资料-csv-生成可复用模板)。
