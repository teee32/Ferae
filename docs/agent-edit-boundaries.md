# Agent 编辑保护

用户可以在[独立客户端](frontend/extensions.md)为自己可写的 Markdown 或 LaTeX 资料添加规则。先获取编辑上下文，请用户选择源码文件与对象，保存保护后再创建任务。默认研究任务只有检索和草稿权限。`edit_mode: 'review'` 会生成待审核提案，应用展示每组的前后差异、冲突与输入版本，再由用户选择准许的组。`apply` 需要用户另行确认，任何冲突都会拒绝整份自动写入。

资料保护默认适用于该资料的全部 Agent 任务。按任务追加规则时传 `job_id`。增加、重新定位或解除保护后，重新检查提案并清除未确认的旧选择。其他会话可能变更保护，接受时服务端仍核对最新状态。手动编辑沿用资料所有权和修订规则。普通项目编辑者不能修改他人的原件或解锁保护。人工改动受保护字段后，后续 Agent 必须保留当前值。

## 独立浏览器客户端

示例创建 Markdown、锁定开头、保存用户序言并提出两组修改。`client` 是[已登录的 Ferae 实例](frontend/sdk.md)。通过当前会话绑定请求，失权或切换账号后丢弃编辑页数据。请在自己的测试账号执行，示例会创建真实资料。

```js
const binding = client.bindSession()
async function request(path, method = 'GET', data) {
  const form = data instanceof FormData
  const r = await binding.request('/api/v1' + path, {
    method,
    headers: data && !form ? {'Content-Type':'application/json'} : {},
    body: form ? data : JSON.stringify(data)
  })
  const result = await r.json()
  binding.signal.throwIfAborted()
  return result
}
const path = 'chapter.md'
const manuscript = '# 第一章\n\n定稿。\n\n草稿。'
const form = new FormData()
form.append('file', new Blob([manuscript], {type:'text/markdown'}), path)
const doc = await request('/documents', 'POST', form)
const base = '/documents/' + doc.id
const context = await request(base + '/edit-context?path=' + path)
const [opening, draft] = context.objects.filter(item => item.kind === 'paragraph')
const target = ({kind,object_id}) => ({path,kind,object_id})
const rule = await request(base + '/edit-boundaries', 'POST', {
  revision_id:context.revision_id, target:target(opening)
})
const saved = await request(base + '/source', 'PUT', {
  path, revision_id:context.revision_id, content:'序言。\n\n' + manuscript
})
const proposal = await request(base + '/edit-proposals', 'POST', {
  revision_id:saved.revision_id, groups:[
    {id:'final',changes:[{...target(opening),replacement:'新开头。'}]},
    {id:'draft',changes:[{...target(draft),replacement:'修订后的草稿。'}]}
  ]
})
const review = base + '/edit-proposals/' + proposal.id
async function acceptDraft() {
  if (!proposal.groups.some(group => group.id === 'draft' && group.selectable)) {
    throw new Error('需要重新核对可接受的修改')
  }
  const applied = await request(review + '/accept','POST',{groups:['draft']})
  return request(base + '/source?path=' + path + '&revision_id=' + applied.revision_id)
}
```

在界面中按纯文本展示 `proposal.groups`。第一组的 `selectable` 为 false，`conflicts[0]` 指出 `boundary_id`、文件、对象和原因。第二组可选。用户确认接受第二组后才调用 `acceptDraft()`。新修订内容为 `序言。\n\n# 第一章\n\n定稿。\n\n修订后的草稿。`。接受请求只传组 ID，服务端重新加载已保存内容，不接受新的替换文本。需要多个对象同时生效时放进同一个 `changes` 数组，包括跨文件修改。选定的所有组用同一修订提交。第一次成功后关闭提案，历史保留 `accepted_groups` 和 `applied_revision_id`。可用 GET 读取 `review`，或 GET 资料下的 `/edit-proposals` 列出最近 100 份。

若删除或重写段落、出现多个相同段落，`GET /api/v1/documents/{id}/edit-context` 返回 `needs_confirmation`、原始 anchor 和当前候选 locations。在新的对象列表选择目标后 PUT 到 `base + '/edit-boundaries/' + rule.id`，请求体与创建相同，使用当前 revision_id 并明确作用范围。DELETE 同一路径解除。若多个对象的标识相同，须先手动区分重复内容，才可重新定位。选择文件后，已定位的规则显示当前内容，未定位时显示设置保护时的摘录。无法定位时拒绝写入该文件。若文件本身已不在归档内，在用户确认是否改名之前阻止自动修改整个项目。

## 后台任务与具名字段

源码项目 ZIP 可同时包含 main.tex、config.json 和二进制资源。以 `{"power":{"voltage":5},"connector":"A","encoding":"UTF-8"}` 为例，创建约束和后台任务的请求如下。复用上面的 request，传入源项目和有工具能力及执行授权的 provider UUID。

```js
async function editConfig(document_id, provider_id) {
  const root = '/documents/' + document_id
  const {revision_id} = await request(root + '/edit-context?path=config.json')
  await request(root + '/edit-boundaries','POST',{
    revision_id, target:{path:'config.json',kind:'field',object_id:'/power/voltage'}
  })
  return request('/jobs','POST',{
    kind:'research_task', document_id, revision_id, provider_id,
    payload:{edit_mode:'review', question:'请保留供电电压，将连接器型号改为 B。'}
  })
}
```

- POST /jobs 返回 202 和任务 id。GET /jobs/{id} 的 result.edit.proposal_id 指向提案。显式指定 `edit_mode: 'apply'` 时成功结果还包含新 revision_id 和解析 job_id。未提交修改时没有 edit。普通任务省略 edit_mode。
- 规则可带 job_id。GET /edit-context?job_id={id} 返回全局及该任务范围的规则。不带 job_id 时所有者能管理所有规则。任务的项目关联、调用者身份及访问权限会在读取、接受和发布时重新检查。
- 模型先调用 `edit_context({path:'.'})` 枚举文件，再读取每个目标文件。大文件按返回的 next_offset 调用 `edit_page({path,offset})`。用 `edit_propose({groups:JSON.stringify(groups)})` 提交一次分组修改，或 `edit_replace({path,content})` 暂存整文件。只有核心工具成功步骤能提供源码修改。远端工具输出、模型回答和 scratch.write 不会直接更新资料。
- 研究任务仍需真实原文引用。受保护内容可读，可能进入模型或用户已授权的外发工具上下文。编辑保护不提供保密隔离。
- 文件内容按 UTF-8 处理，每个可编辑文件最多 2 MiB。模型工具单次替换参数最多 24000 字符，单次上下文最多 60000 字节。遇到无法装入的保护信息，任务停止。API 每份提案最多 16 组、共 64 个非重叠目标，沿用服务端请求体大小限制。
- 同一版本上的保护变化按接受时的最新规则判断。手动保存或其他提案已推进头版本时返回 409 revision_conflict。受保护或无效组合返回 409 edit_blocked，已应用的提案返回 409 proposal_applied。项目关联失效的任务提案返回 404。后台失败从 job.error_code 获取原因。取消、失去租约、模型或插件授权撤销均不能发布新修订。

## 服务端入口

| 入口 | 写入规则 |
| --- | --- |
| server/research/task-input.ts 与 tool-gateway.ts | 所有者显式选择编辑模式。读取当前约束后才可提交，绑定任务的 document_id、revision_id 和核心步骤账本 |
| server/research/task-publication.ts → edits/tools.ts | 任务锁内重读数据库任务，在最终租约、取消、证据和权限检查的同一事务发布。失败回滚提案、头版本及解析任务 |
| server/edits/routes.ts → service.ts 的 accept | 服务端按组还原原始输入，检查定位与每组、组合后的真实文本差异。受保护字段被删除、改名、改值、重复或无法解析均会拦截 |
| server/edits/source.ts | 对文档加行锁，重新核实所有者和活动账户，比较当前修订。一次创建不可变修订和解析任务，失败清理生成文件 |
| server/research/latex.ts 的 putSource | 用户手动保存使用同一修订锁，允许修改保护内容。multipart、断点上传仍是用户入口。编译 PDF 和 Office 派生文件不推进源码头 |
| 项目产物 | [运行器](../server/runs/executor.ts)提供本次保护规则，[版本发布](../server/runs/versions.ts)复查替换条件和实际版本头 |
| 原生编辑器 | [原生源码库](../server/native-editor/store.ts)在锁内核对保护，人工保存沿用手动编辑路径 |
| 独立 Workbench | [工作台引擎](../server/workbench/engine.ts)按工作区、任务和写入目标加载规则。独立产物、原生编辑和远程环境均不能凭文件名继承其他资源的保护 |

## 扩展对象

在受信任的服务端领域包初始化处调用公开接口，API 进程和所有 worker 必须加载同一实现。不要执行上传包内的代码。框架只识别 kind、稳定 object_id 和源码范围。以下示例为项目 ZIP 注册一种新的 UTF-8 文本格式和编码字段。标准文本扩展名可省略 textSource。只有受信任的提供者可以为额外的路径明确开启文本编辑。

```ts
import { registerEditObjects } from './server/edits/objects.js'

registerEditObjects({
  kind: 'example.encoding',
  textSource: true,
  supports: path => path.endsWith('.settings'),
  *locate(_path, content) {
    for (const match of content.matchAll(/^encoding=(.+)$/gmu)) {
      yield { object_id: 'encoding', start: match.index + 9, end: match.index + match[0].length }
    }
  },
})
```

范围使用 UTF-16 半开区间，不得截断代理对。ID 在同一资料、路径、类型内唯一。重复 ID 视为定位不明，解析失败应抛出异常。不要把行号、数组下标或本次偏移当 ID。内置 Markdown 使用顶层段落的原文摘要和标题摘要，章节包含下级标题；TeX 根据分节命令和空行分段。JSON 字段采用 JSON Pointer 名称，数组整体保护。比较原始值片段以避免数字精度丢失，等值但不同拼写也会被拒绝。若提供者缺失，原规则继续阻止相关修改。

## 复验

在已安装根依赖、Docker Compose 的隔离测试机运行以下命令。集成模式会创建并清理专用测试库。端口须空闲。

```sh
npm ci
npm ci --prefix server/workbench
npm run test:integration -- --db-port 55463
npm run test:workbench
```

查看 [Agent 编辑用例](../tests/v2/agent-edits.test.ts)、[对象定位](../tests/v2/edit-objects.test.ts)、[研究任务](../tests/v2/research-task.test.ts)和[原生编辑回传](../tests/v2/native-roundtrip.test.ts)。模型端使用确定性协议夹具，任务租约、持久化和源码读取经过实际服务。旧版页面勾选及冲突展示见[历史客户端交接](architecture/client-handoff.md)，新客户端须自行验证。
