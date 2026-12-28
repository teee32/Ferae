# 给下一位前端开发者或 AI 编程代理

你的任务是独立实现 Ferae 客户端。Ferae 是可自托管的知识、研究和 AI 工作平台。服务端维护身份、权限、文件、索引、证据、历史、任务、执行许可、审批和版本。客户端负责交互、文件选择、阅读和定位、草稿与冲突处理、状态恢复、凭据的本机加解密以及用户确认。使用公开 HTTP 接口即可。客户端无需连接数据库、导入后端模块或安装原阅读器。

## 取得环境与协议

- 已有服务时，向运维确认 API origin、获准的应用 origin、登录或邀请方式和版本。使用专门的测试账号与项目。推荐同源代理 `/api/*` 和 `/health`。跨源须由后端在 `FERAE_CLIENT_ORIGINS` 逐个允许完整的应用 origin，协议相同，应用主机符合既有 WebAuthn RP ID，浏览器使用 `credentials: 'include'`。不要混用 `localhost` 和 `127.0.0.1`。部署用可信 HTTPS。
- 需要临时实例时，在 Linux 上安装 Node 24、Docker 和 Compose v2。在 [Ferae 检出](https://github.com/1GggG1/Ferae)根目录执行 `npm ci` 和 `npm run sandbox -- --fixture`。API 是 `http://localhost:4333`，你的页面使用 `http://localhost:4334`。终端只指示首次注册凭据的私有文件位置。夹具仅供协议验证。Ctrl+C 销毁此实例。[快速上手](quick-start.md)展示如何改用随包示例。
- 先读[对象关系](concepts.md)、[身份认证](authentication.md)和[兼容性](compatibility.md)。按[页面目录](README.md)查教程。阅读[接口目录](../api/operations.md)、[请求示例](../api/requests.md)、[字段字典](../api/fields.md)与[事件协议](../api/events.json)。获取[随包 OpenAPI](../openapi.json)，登录后用同一会话读取 `GET /api/v1/openapi.json` 与部署核对。使用其他语言时也能直接生成客户端。
- 在独立工程中安装维护者提供的 `npm install ./ferae-client-1.0.1.tgz`。可从 `@ferae/client` 导入 `paths`、`operations`、`components`。单独生成类型用 `npx --yes openapi-typescript@7.13.0 ./openapi.json -o ./ferae.d.ts`。没有打包器时一起部署包内 `dist/browser.js`、`hash-worker.js` 和 `THIRD_PARTY_NOTICES.txt`。按 [CSP 说明](sdk.md#页面和-worker-的-csp)设置页面和 Worker 的响应头。另有[原生 fetch 与 curl 示例](../../examples/browser/README.md)。
- 先读 `GET /health`、`GET /api/v1/system/status` 和 `GET /api/v1/system/capabilities`。本版产品 `1.0.1`、契约 `2.1.1`、路径 `/api/v1` 分别判断。没有支持的路径主版本时停止写入。可选功能以能力响应和资源权限为准。不要用 Git SHA、角色名称或历史界面猜测。

## 第一个可验证的功能

以下代码在同一个浏览器模块中运行。同源时可用 `createFeraeClient()`。首次打开和刷新先执行 `connect()`。没有用户时从用户点击事件调用 `firstOwner`、`join` 或 `login`，浏览器会要求使用 Passkey。已有账号用 `login`，仅空实例的首次注册可用 `firstOwner`。

```ts
import { createFeraeClient } from '@ferae/client'

const client = createFeraeClient({ baseUrl: 'http://localhost:4333', credentials: 'include' })

async function connect() {
  const info = await client.capabilities()
  if (info.product !== 'Ferae' || !info.api_versions?.includes('v1')) {
    throw new Error('请核实服务与 API 主版本')
  }
  return (await client.auth.me()).user
}
const firstOwner = (name: string, bootstrap_token: string) =>
  client.auth.register({ name, bootstrap_token })
const join = (name: string, invitation_token: string) =>
  client.auth.register({ name, invitation_token })
const login = () => client.auth.login()

async function newProject() {
  const { data } = await client.api.POST('/api/v1/projects', { body: { title: '观测记录' } })
  if (!data) throw new Error('请刷新项目列表，确认创建结果')
  return data.id
}
```

登录后调用一次 `newProject()`，保存返回的项目 ID。调用 `client.capabilities({ projectId })`，明确具有写权限后再运行 `addSource`。用 `remember` 在本地按服务和账号保存资料、修订与作业 ID，刷新后可只重跑 `readSource`。用自己的加载、超时或切换页面逻辑管理 `AbortController`。

```ts
type Saved = { id: string, revision_id: string, job_id?: string | null }

async function addSource(projectId: string, remember: (saved: Saved) => Promise<void>,
                         signal: AbortSignal) {
  const file = new File(['# 第一夜\n望远镜记录了 47 颗恒星。\n'], 'night.md',
    { type: 'text/markdown' })
  const { id, revision_id, job_id } = await client.upload(file, { project_id: projectId }, { signal })
  const saved = { id, revision_id, job_id }
  await remember(saved)
  return readSource(saved, signal)
}

async function readSource({ id, revision_id, job_id }: Saved, signal: AbortSignal) {
  const job = job_id ? await client.waitForJob(job_id, { signal }) : null
  const { data } = await client.api.GET('/api/v1/documents/{id}', {
    params: { path: { id } }, signal
  })
  const revision = data?.revisions.find(item => item.id === revision_id)
  if (!revision) throw new Error('原修订不可用')
  if (revision.parse_status !== 'ready') return { job, revision, blocks: null }
  const { data: blocks } = await client.api.GET('/api/v1/documents/{id}/blocks', {
    params: { path: { id }, query: { revision_id, offset: 0, limit: 50 } }, signal
  })
  if (!blocks || blocks.revision_id !== revision_id) throw new Error('原文修订不匹配')
  return { job, revision, blocks }
}
```

确认能从原文块读到“47 颗恒星”。`blocks === null` 时检查 `job.status`、`revision.error` 和重新解析权限。上传成功只代表原件已保存。刷新重查原修订，避免重复上传或把评论贴到新版本。按[上传与批次](uploads.md)实现暂停、继续、分页和异常恢复。用[阅读指南](reading.md)保存最新位置和标注，再做[全文检索与引用回跳](search.md)。展示原文时保留原始 `source_block_id`、`locator`、修订、索引指纹。摘要与原文分开展示。

## 接下来按业务组合

下列简写路径均相对于 `/api/v1`。

| 需求 | 调用和恢复规则 |
| --- | --- |
| [权限](permissions.md) | `GET /projects` → 项目详情和能力 → 资料的 `can_write`、`can_reparse`。使用 `can_manage` 判断项目管理动作。实例管理员、项目管理者、资料作者的权限各自独立。私人阅读、Agent 任务组、模型授权不能由管理员身份推导 |
| [模型与凭据](vault-and-credentials.md) | Passkey 登录、保险箱解锁、模型执行许可分开。核实用途、提供方修订和授权人。Strict 留在客户端，临时许可随进程或授权失效，Full 在服务端加密保留可执行副本直至撤销。PRF 输出留在本机。恢复账号不会自动解锁旧保险箱 |
| [问答](conversations.md) | `client.conversation(...)` 消费 `POST /conversations/stream`，阶段后才有校验完成的结果。中断不可续读，不自动重发。多轮用线程和带幂等键的消息，轮询恢复。只用返回的可验证引用定位原文 |
| [任务与事件](events-and-streaming.md) | 先取详情，再用 `client.jobEvents(id, { cursor, signal })`。Job、Run 是快照，Agent 是有序历史。按身份、通道、资源保存字符串游标，在应用事件后推进。`Last-Event-ID` 优先。断线退避后重新同步。停止观察、请求取消、实际结束是三个时刻 |
| [Agent 和多 Agent](agents.md) | `const project = client.project(projectId)` → `project.agents.options()` → `project.agents.start(...)`。单节点或依赖图共用任务组。核对工具、安装、环境、预算和输入版本。保存组 ID、任务键、修订、Run ID 和游标。要显示记忆选择时用 `project.agents.show(id, { includeMemory: true })`，实际采用查 `client.memory.uses('agent_job', run_id)`。区分计划确认、项目执行审批和发布，不自动重放外部动作 |
| [工作流](workflows.md) | 模板和版本 → 节点绑定 → `project.workflows.start(...)` → 保存 Job ID 并订阅。`queued` 时检查 `progress.stage`，可能在等待审批或已暂停。只确认用户核对过的最新预览和操作摘要。子作业单独跟踪，重新运行要核对新输入 |
| [科研和编辑](research.md) | 从不可变版本打开，保存草稿时提交预期版本。发布后按版本下载和校验摘要。工具输出、人工修改、原始引用分别保留来源 |
| [扩展和外部执行](extensions.md) | 外部项目令牌只用于 `POST /external/call` 和 `POST /external/mcp`。独立 Workbench 有独立地址、空间、Bearer 和[契约](../../workbench/openapi.json)。容器、SSH、编译器、内部 Worker 均由运维管理。界面插件使用[独立宿主](extension-host.md) |

## 发布前检查

- SDK 管理 HttpOnly Cookie 对应会话和内存中 CSRF 值。不要把初始化凭据、邀请、密钥或会话写入源码、构建变量、日志或持久存储。登出、失权或切换账号时停止订阅并清除旧视图和私有缓存。
- 写入按契约使用 `version`、`revision`、`draft_version` 或 `expected_version_id`。支持幂等的操作在初次提交前产生键，只有同输入可复用。按[错误码](errors.md)处理。401 恢复会话，403/404 清除无权内容，409 保留草稿并取新版本让用户决定，429 尊重 `Retry-After`。单独展示 `partial`、`unknown` 和 `waiting_authorization`，不能虚构成功。
- 按[真实浏览器验收矩阵](testing.md)测试刷新、冲突、跨账号、撤权、审批、取消、断网和恢复。用[浏览器示例](../../examples/browser/public/flows.js)复核调用顺序。交付时报告服务版本、复现命令、已通过的场景、夹具范围和未验证项。
- 需要交互参考时，从[独立客户端](../../examples/acceptance/README.md)、[浏览器示例](../../examples/browser/README.md)和[记忆示例](../../examples/memory-notebook/README.md)读取当前实现。

## 本人记忆管理页面的交付标准

先读[变化清单](memory-changes.md)和[长期记忆指南](memory.md)。可直接运行[无模型示例](../../examples/browser/README.md)或参考[浏览器模块](../../examples/browser/public/memory.js)。使用当前登录会话的 `client.memory`。原来的 `client.project(id).memory` 仍管理工作流方法。

1. 登录后确认 `capabilities.memory?.available` 和 SDK 入口，缺失时隐藏管理区，保留原有阅读与问答。默认关闭。先读取设置再渲染，首次打开页面不写设置，不申请授权。用用户明确确认的模型修订数组整体更新许可。
2. 分开列出全局、我的 Agent、项目私有、Agent 在项目内和他人共享给项目的内容。读取本人身份清单。每次变更筛选都重置分页、详情和待确认内容。服务器决定可见性和实际召回，前端无需实现排序。
3. 详情展示来源、类别、状态、策略、到期时间、冲突条目和当前版本。正文按普通文本渲染。确认冲突时并列两个版本。处理过期、拒绝、撤回分享、删除和账号切换时清理旧文本与订阅。409 后重读，重做决定。
4. 问答、研究会话及模型节点提供可选的临时开关和逐条勾选。新会话不继承其他人的选择。解释回答时使用 `uses`，按 `direct`、`inherited`、`capture` 分别展示，不推断模型一定照做。研究引用单独核验原文。
5. 同意整理后使用独立的 `jobEvents` 和 `job` 恢复任务。仅限可信宿主处理工具修改审批。导出包只交给本人。让两个账号使用相同模板、不同偏好，在同一个项目验证开启、暂停、临时、撤权、重登和刷新。验证原客户端不发送新增字段仍能工作。
