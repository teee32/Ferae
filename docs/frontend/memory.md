# 给当前用户接入长期记忆

[开发者指南](README.md) · [已有应用升级](memory-changes.md) · [独立示例](../../examples/browser/README.md) · [接口目录](../api/operations.md) · [记忆字段索引](../api/fields.md#个人记忆)

长期记忆保存本人可以检查和撤销的偏好、目标、决策和做事经验。它跟随登录账号和工作空间，换浏览器、重新登录、重启服务或新建会话后仍能使用。界面可以从一个开关和一页待确认列表开始。只需要原有阅读、问答、Agent 和工作流的应用，可直接保留原来的调用。

服务初始关闭记忆。升级、登录、查看设置、开启功能都不会扫描旧对话。手动管理一直可用。**启用记忆、许可数据发往某个模型、授予模型执行权是三个独立决定。** 暂停保留数据、历史和分享设置，不会撤销已经发出的内容。需要停止项目访问时单独撤回分享，需要删除时执行遗忘。

要看两个用户如何分别确认偏好、在同项目共享经验再撤回，可运行[独立浏览器工程“札记”](../../examples/memory-notebook/README.md)。它附带 19 组端到端用例，使用公开包中的 SDK 和 OpenAPI 文件。

## 先跑通一个无模型示例

按[浏览器示例](../../examples/browser/README.md)安装本次开发包中的 SDK 和示例包，打开 `http://localhost:4334/` 注册或登录。再打开同站的 [memory.html](../../examples/browser/public/memory.html)，从服务器运行页面，直接双击本地文件无法加载模块。页面的全部逻辑见 [memory.js](../../examples/browser/public/memory.js)。

1. 使用没有模型许可的新测试账号。核实登录人和当前设置，点击“开启记忆”。在其它网页打开的旧账号内容也要随会话更换清空。
2. 添加“我偏好先给出结论，再解释推导”，先预览“如何解释推导”，待确认内容不会命中。确认后再预览，核对命中原因。
3. 更正偏好，重新读取检查内容和版本。点击“整理一批”，查看任务 ID 和状态。最后选择“遗忘这条”，重载后验证无法再召回。

以下 TypeScript 片段可以顺序放在同一个浏览器 ES 模块中，默认同源。函数由相应用户操作触发。跨源参数及注册方法见[身份认证](authentication.md)。直接使用 HTTP 时所有记忆路径以 `/api/v1/memory` 开始，使用正式会话 Cookie 并带当前会话的 `X-CSRF-Token`，包括读取。JSON 请求设置 `Content-Type: application/json`，有请求体的 DELETE 也一样。不能通过插件令牌、外部代理 Bearer 或 Workbench 登录访问个人记忆。可从[按路由列出的 JSON 示例](../api/requests.md)取请求体。样例互相独立，必须替换成实际展示的 ID、版本和设置。

```ts
import { createFeraeClient, type MemoryItem, type MemorySettings,
  type MemoryJob, type MemoryChange, type MemoryReview } from '@ferae/client'

const client = createFeraeClient()
const m = client.memory

async function openPanel() {
  const { user } = await client.auth.me()
  if (!user || !m || !(await client.capabilities()).memory?.available) return null
  const settings = await m.settings()
  const pending = await m.search({ status: 'pending' })
  return { user, settings, pending }
}

async function enableLocally(shown: MemorySettings) {
  // 首次启用。已有配置需逐项展示，由本人决定保留哪些选项。
  if (shown.version !== 0) throw new Error('请核对已有设置')
  return m.configure({ expected_version: shown.version, enabled: true })
}

async function allowModel(shown: MemorySettings, revisionId: string) {
  // 仅在用户确认过目的地与完整列表之后调用。数组整体替换。
  return m.configure({
    expected_version: shown.version,
    provider_revision_ids: [...new Set([...shown.provider_revision_ids, revisionId])]
  })
}
```

`capabilities()` 表示支持此模块。读取 `settings()` 判断本人是否允许使用。首次读取为 `version: 0`。PATCH 只发送要改的字段和 `expected_version`，使用返回的新版本作为下次依据。设置变更会取消按旧设置安排的未完成整理，重看任务列表。登录、切换会话和退出都要重新检查，在旧会话终止时中断订阅、清除正文、模型列表、草稿与旧确认。SDK 的 `client.bindSession().signal` 可绑定页面资源。不要把记忆、导出包、会话或密钥写入网址、遥测、错误日志或 localStorage。

| 选项 | 含义 |
| --- | --- |
| `enabled` | 允许召回及符合条件的新处理。关掉后仍可查看、更正、导出和遗忘 |
| `auto_capture` | 仅从新成功问答开头的本人陈述提议候选。适用的聊天修订也要在许可列表中 |
| `across_projects` | 允许无项目的个人或 Agent 记忆进入自己可访问的活动项目。独属某项目的记录仍留在原项目 |
| `include_shared` | 接受其他成员主动共享给当前项目的记忆参与召回。管理页的共享清单可单独查看 |
| `background` | 同意工作进程空闲时分批进行本地整理。仅勾选它不会调用模型 |
| `learn_from_tasks` | 与 `enabled`、`background` 同时开启，才会从此设置之后新建且符合条件的任务收集结构化终态 |
| `token_budget` | 估计上限 64 至 2048，默认 512。服务还会扣除系统、资料、问题、历史和输出预留 |
| `provider_revision_ids` | 允许使用记忆的具体聊天或嵌入模型修订 UUID，最多 32 个，默认空。来自 `GET /api/v1/providers` 的 `revision_id`，与 `provider_id`、`grant_id` 分开 |

更换模型、基础地址或密钥会产生新修订。先给本人展示模型名、用途、接收地址、修订、项目与风险，再单独征求许可并按[模型执行授权](vault-and-credentials.md)操作。Strict 模式仍在客户端执行，不因记忆设置获得服务端调用权。不要为消除报错自动申请 Full、解锁保险箱或把旧许可转给新修订。

## 范围、稳定身份与列表

`search` 和 `stats` 都查询**指定的单个范围**。检索管理记录与实际模型选用有不同用途。省略范围时只查无项目、无 Agent 的个人记录。会话和运行的短期历史由原接口维护，未自动升级为长期记忆。

| 请求字段 | 结果或用途 |
| --- | --- |
| `{}` | 本人的全局记录，`scope=user` |
| `{ agent_id }` | 本人的独立 Agent，`scope=agent` |
| `{ project_id }` | 本人在该活动项目的私有记录，`scope=project` |
| `{ project_id, agent_id }` | 本人的这个 Agent 在这个项目中的记录，`scope=agent_project` |
| `{ project_id, shared: true }` | 其他成员明确分享给项目的当前可见记录，仅查询，`scope=shared` |

列表支持 `q`、`category`、`status`、`expired`、`offset` 和 `limit`。默认每页 20 条，最多 50 条，`has_more` 表示可继续请求。并发变更后从首页重读，按 ID 去重。`stats` 在相同筛选下返回全范围计数，`pending`、`expired`、`indexed` 可能重叠。`ownership(after?)` 分页返回本人未遗忘的 ID 和版本，每页最多 100 个，使用 `next_after` 续取。即使来源已失去访问权也可凭此删除。界面应明确说明无法查看内容的原因，并单独确认删除，不尝试推测来源或代为恢复。

```ts
async function createReader(project_id: string) {
  const reader = await m.createAgent({ name: '读文献', role: '研究助手', template_key: 'review' })
  const candidate = await m.create({
    project_id, agent_id: reader.id, category: 'preference', slot: 'format',
    content: '我喜欢先看结论，再核对原文。'
  })
  return { reader, candidate }
}

async function listReader(project_id: string, agent_id: string) {
  const query = { project_id, agent_id, limit: 20 }
  const [page, totals] = await Promise.all([m.search(query), m.stats(query)])
  return { page, totals }
}
```

从 `agents().items` 选择身份。`updateAgent(id, {expected_version, name, template_version})` 可以在已有模板标识的身份上升级，保留原记忆。新建时的 `copy_from: {id, version}` 只复制角色和模板元数据。新 ID 不继承旧条目。`deleteAgent({id,version})` 同时遗忘该身份的各项目记忆，应先说明影响。模板名、模型名、任务图键、角色名、工作台 ID 和运行 ID 都不能代替 `agent_id`。

## 来源、纠正和遗忘

`create` 默认生成 `pending`。仅本人明确确认的普通手动条目可在创建时传 `confirmed: true`，服务仍可能返回待确认。正文为 1 至 2000 字符。`importance` 为 1 至 5，`expires_at` 是带时区的未来时间或 null。`slot` 是同一范围内互斥的选择，例如 `language`、`tone`、`format`，最多 48 个字符，以字母开头，可用小写字母、数字、点、连字符和下划线。省略时服务会尝试为偏好识别常用槽位，显式 null 表示不使用。自由文本矛盾仍需人判断。

- `origin` 解释为何保存，`source` 给出来源类型及可用的定位依据。`manual` 是本人录入，`explicit` 是“请记住”一类明确陈述，`inferred` 是识别出的长期偏好或纠正，`agent` 与 `import` 是工具和导入候选。`source` 表示基于原文块或知识条目，`outcome` 来自任务终态。置信度与次数供复核，不能充当研究证据。
- `auto` 允许按需匹配，`selected` 只在逐条选择后使用，`local` 只供本人在本服务内管理。来源材料、导入、工具和假设受更严格限制。服务可能拒绝疑似凭据或越权指令，或将敏感内容限制为 `local`。录入前仍要自行排除密钥、会话值及第三方隐私。
- 自动提议仅看新成功问答中开头的简短第一人称陈述。“这一次”“假设”“不要记”等提示会抑制提议。不会把模型回答、网页、工具输出或历史消息批量提升为个人规则。候选先复核，重复出现也不会自动批准。
- 原文来源在 `create` 中传 `project_id` 与 `source: {kind:'block',document_id,revision_id,source_block_id}`。知识来源传 `source: {kind:'knowledge',entry_id,version,content_hash}`。保留服务返回的修订和定位，查看结论时[重新请求原文和引用](search.md)。模型回答中的正式引用必须来自该次实际检索的原文块。

```ts
async function inspect(id: string) {
  const current = await m.get(id)
  const prior = current.conflict ? await m.get(current.conflict.id) : null
  const versions = current.scope === 'shared' ? null : await m.versions(id)
  return { current, prior, versions }
}

async function acceptReviewed(current: MemoryItem, prior: MemoryItem | null) {
  if (current.status !== 'pending' || current.expired ||
      current.conflict?.id !== prior?.id || current.conflict?.version !== prior?.version) {
    throw new Error('请重新核对两条记录')
  }
  // 由本人对比新旧原文后点击确认。两端都使用实际展示的版本。
  return m.confirm(current, prior ?? undefined)
}

function correct(shown: MemoryItem, content: string) {
  return m.edit(shown.id, { expected_version: shown.version, content })
}
```

- `expired: true` 表示已过期，不能用作本轮背景。整理前本人仍可能查到有权读取的旧正文。若同槽候选带 `conflict`，照常展示旧值与到期标记，核对两个版本再确认。后台整理若先一步停用了旧值，刷新候选后再决定。
- 同一槽位的旧来源已无法核验时，服务不再显示它的标识或内容。此时 `conflict` 为空，新值仍需本人确认。确认会同时停用已不可读的旧值，`replaces` 留空。若旧来源在确认前恢复，会返回 409，刷新后对照两条再决定。
- `confirm` 后新条目可能通过 `replaces` 指向已被取代的旧记录。`superseded` 退出召回。`reject(current)` 拒绝待确认项，`forget(current)` 遗忘自己的记录。修改身份或项目要在目标范围单独创建并确认，原条目不会因编辑自动迁移。
- 以返回值为准，编辑后可能重新进入待确认，旧分享和索引也会失效。`versions(id, before?)` 按历史版本回看。遗忘或拒绝会清除正文、历史版本和投影，保留阻止重放所需的删除标记。来源原件、独立历史、用户导出、外部已接收内容和部署备份有各自的保留周期。
- 依赖旧版本的回答、会话消息、检查点、回放和 Agent 结果在失效时可能隐藏、标记 `unavailable` 或返回空结果。此时清空 UI 缓存，重新读取，不以旧文本填补。撤权后无法访问来源时，使用 `ownership` 处理自己的遗忘请求。

已过期或失去来源的旧记录不会让同文的新问答消失。重复提议也不会恢复旧正文。可见的同文记录会保留原来的遗忘依赖。原有来源不可见时，管理页可以按所有权清单执行遗忘。

## 自动提问、逐条指定和临时会话

除设置外，还需可用的已解析文档、能命中的问题和服务端聊天授权。见[基础问答](conversations.md)。`project.ask`、`client.conversation`、`project.sendMessage` 接受相同的可选 `memory`。项目由业务请求或线程决定，不能另传用户、工作空间、正文或其他项目。已许可时省略此字段即可自动选择。`agent_id` 将本人的指定 Agent 纳入本次任务。

如需稳定的默认语言，使用 `preference` 类别和 `language` 槽位，清楚写出“我偏好用中文回答。”或 “I prefer answers in German.”。本人确认后，服务可在预算内附上语言提示。现支持对部分中英文整句识别中文、英文、日文、德文、法文和西班牙文。无需增加请求参数。临时要求直接写进当前问题。送达回执能确认条目被使用，无法保证每种模型都会遵循。

`document_ids` 限定本轮检索原文的资料集。记忆按项目、身份、来源权限和模型修订另外核对。本次选中的资料只有甲时，仍可显式选择来自同项目可读资料乙的个人背景。若用户希望只使用甲，先开新线程，逐轮关闭记忆或只选择本人审核过的允许项。正式引用仍须命中本轮检索的原文块。

```ts
async function askWithSelection(project_id: string, document_id: string, provider_id: string,
                                question: string, shown: MemoryItem[], agent_id?: string) {
  const answer = await client.project(project_id).ask(question, {
    document_ids: [document_id], provider_id, memory: m.select(shown, agent_id)
  })
  const receipt = await m.uses('conversation', answer.id)
  return { answer, receipt }
}

function askOnceWithoutMemory(project_id: string, document_id: string,
                              provider_id: string, question: string) {
  return client.project(project_id).ask(question, {
    document_ids: [document_id], provider_id, memory: { mode: 'off' }
  })
}
```

- **预览**用 `m.recall({ q, project_id, agent_id })`。`items` 中每项含 `item`、理由 `reason` 和估算 `tokens`。全文模式不会调用嵌入模型，预览不会增加实际采用次数。全局偏好、项目和 Agent 专属记录可在许可内组合，每次最多 8 条。若多条不同笔记只能凭相同关键词匹配，自动问答会舍弃难以区分的笔记，管理页仍可逐条审核和指定。模型实际上下文、剩余空间、目的地和授权会进一步限制选择。
- **指定**用 `m.select([shown], agent_id)` 构造 `{mode:'selected', items:[{id,version}], agent_id}`。先核对内容。条目必须已确认、可用且在范围内，版本唯一且无同槽位冲突。无法完整放入预算会失败。要预览指定组合，向 `recall` 提交 `q` 和同一组 `items`，省略 `mode`。研究线程中仍有原有历史和来源依赖，需要隔离历史时开新线程。
- **临时**用 `{mode:'off'}`，不带任何 ID。它只管本次请求。整场临时研究在每次发言、重试和手动压缩 `project.compactThread(id,{memory:{mode:'off'}})` 都要传。还要在每个 Agent 模型节点传相同选项。服务不会在该请求中采用长期记忆或生成新候选，依赖记忆的旧内容不会作为背景发送。原业务仍会保存通常的问答或任务历史。手动压缩只处理所选历史，不单独检索新记忆。
- **回执**用 `m.uses(kind, id)`。普通问答与流式 `complete` 的 `data.id` 用 `conversation`，研究会话的消息 ID 用 `message`，检查点 ID 用 `checkpoint`，Agent 节点的 `run_id` 用 `agent_job`。返回 `items`，`direct` 表示直接作为本轮背景，`inherited` 是历史依赖，`capture` 是本轮候选来源。后两类不计作新的直接注入。`reason`、`position`、`tokens` 解释选用顺序与开销。回执不含正文，显示前调用 `get(id)` 重新校验版本和权限。无可见回执时显示空列表。依赖失效会隐藏整组回执，已发出的失败调用也可能没有可见记录。费用以用量记录和提供商账单为准。回执无法证明模型采纳了某个偏好。
- **任务详情**用 `project.agents.show(id, { includeMemory: true })`，对应 `GET /api/v1/agent-groups/{id}?include_memory=true`。节点的可选 `memory` 表示提交时的要求，只含模式、身份和条目版本等选择信息。创建、动作和普通详情沿用原有响应结构。要知道实际采用的背景，请用节点的 `run_id` 查回执。
- **协作**在 `POST /api/v1/projects/{projectId}/agent-groups` 的 `tasks[i].memory` 或添加节点的 `task.memory` 逐个指定。只有新建的单节点静态、独立纯文本模型回复可隐式自动使用。多节点需要逐个选择。不得向下游 `share_from` 传出有记忆的结果，`depends_on` 仅控制顺序。规划、工具、Skill、编辑、自动发布、动态编排、外部委派和扩展不接收这段上下文。授权失效时任务状态可能仍在，`result` 可以为空。

`document_ids` 限制用于回答和引用的检索资料。记忆按本人、项目、Agent 和发送许可另行检查。即便只选一篇论文，本人仍可明确附带同项目另一篇可读资料派生的记忆。若要只讨论本篇而不带长期记忆，打开新会话，在每一轮传 `memory:{mode:'off'}` 并限定文档。用户把偏好和研究问题分成两句时，若完整问题未命中，服务可用后半句在原范围补做一次本地全文检索。发送给模型的原问题保持完整。

### 核对同一线程的三轮使用记录

以下示例会发起三次问答。只在本人明确同意测试和相应费用后运行。传入该项目内一条已确认、适用 `auto` 的普通手动记录。例如放入一条关于制图颜色的方法记录，问题只问论文中测得的温度。第一轮明确选择，第二轮通常通过历史继承，第三轮临时关闭。若条目也匹配第二轮问题，服务可能再次直接采用，以实际回执为准。

```ts
async function threeTurns(project_id: string, document_id: string, provider_id: string,
                          shown: MemoryItem, question: string, signal: AbortSignal) {
  if (shown.scope !== 'project' || shown.project_id !== project_id ||
      shown.status !== 'confirmed' || shown.expired || shown.policy !== 'auto') {
    throw new Error('请重新选择这个项目中允许自动召回的记录')
  }
  const p = client.project(project_id, signal)
  const thread = await p.newThread('核对三轮背景')
  const receipts = []
  for (const memory of [m.select([shown]), undefined, { mode: 'off' } as const]) {
    const key = crypto.randomUUID()
    const request = { question, provider_id, document_ids: [document_id],
      retrieval_mode: 'fulltext' as const, memory }
    // 网络中断时用同一 key 和同一 request 恢复这次提交。
    const turn = await p.sendMessage(thread.id, request, key)
    const deadline = Date.now() + 180_000
    for (;;) {
      signal.throwIfAborted()
      const page = await p.thread(thread.id)
      const message = page.messages.find(row => row.id === turn.id)
      if (message?.unavailable || message?.stale) throw new Error('请刷新资料与权限')
      if (message?.status === 'succeeded') break
      if (message && message.status !== 'running') throw new Error(message.error_code ?? message.status)
      if (Date.now() >= deadline) throw new Error('请按原消息 ID 继续查询')
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    const { items } = await m.uses('message', turn.id, signal)
    receipts.push({ message_id: turn.id, items })
  }
  return { thread_id: thread.id, receipts }
}
```

不要在界面里把第一轮回执复制到以后各轮。使用相同身份和模型时，撤回、过期、来源变更也可能使旧记录不可用。第三轮应返回空列表，关闭长期记忆不会清空普通研究历史。需要中途退出时按[会话指南](conversations.md)先取消并核收终态。

## 共享与来源失效

同一个项目里的私人条目默认相互隔离。要让别人使用一条经验，由作者先在目标项目内手工整理可公开的内容，审核通过后再分享。全局、Agent、材料派生、自动候选、任务提炼、导入及本地限定内容不能直接分享。本人必须是有写权限的活动成员。对来源受限的笔记要重新核实分享权，不可将其自动转抄成普通手动条目。

```ts
function shareInsideProject(shown: MemoryItem) {
  return m.share(shown, []) // 项目可读，不允许其他成员转发给模型
}
function removeSharing(shown: MemoryItem) {
  return m.withdraw(shown)
}
async function sharedWithMe(project_id: string) {
  return m.search({ project_id, shared: true })
}
```

展示并保存服务返回的新条目。`share`、`withdraw` 都同时核对 `version` 与 `sharing_version`，HTTP 客户端提交 `expected_version`、`expected_sharing_version`。即使正文没变，撤回后也要重新读取。改变许可先撤回，再由本人确认新的分享。允许共享给模型需传具体工作空间模型修订数组。接收者也需要当前项目读权、`enabled`、`include_shared`、同一修订许可与自己的有效执行授权。接收者不能替作者改写条目或查看旧版。

每次获取时依据当前项目、来源、分享和账号权限。撤回、改版、过期、移除资料、更换修订或失去来源权限后，先移除客户端显示和下载入口，再重查当前条目、历史与任务。不要用搜索快照、摘要、离线副本或导出的文件绕过判定。已经发送给模型或他人的信息无法远程收回。

## 整理、任务回执和显式语义检索

自动整理遇到暂时无法读取的项目或来源时，会把对应条目搁置。权限恢复后可手动运行一次 `organize` 复查，单批最多处理 32 项。有新修改时按新版本正常排队，遗忘则移除待处理项。没有授权时不会因为重试而展示关联。`processed` 记录本批检查过的工作数，包括仍不可见的条目，不保证这些条目都已建立关联。

记忆任务有独立的状态、取消与 SSE 地址。`POST /memory/jobs` 要求 `Idempotency-Key`，SDK 默认生成。若有重试需要，第一次提交前为这组输入保存随机键，重试原样使用。`GET /memory/jobs` 返回最近最多 50 项，`GET /memory/jobs/{id}` 恢复快照，`POST /memory/jobs/{id}/cancel` 以 `{}` 取消。需要工作进程消费任务。

```ts
function startOneBatch(key: string) {
  return m.organize({ key }) // 一个本地批次，最多 32 次变更
}
async function watchBatch(id: string, apply: (snapshot: MemoryJob) => void,
                          signal: AbortSignal, cursor?: string) {
  for await (const row of m.jobEvents(id, { signal, cursor })) {
    apply(row)
    // 确认快照已应用后，按账号和任务保留 row.event_cursor 字符串。
    if (['succeeded', 'failed', 'cancelled'].includes(row.status)) return row
  }
  return m.job(id, signal)
}
```

`GET /memory/jobs/{id}/events` 传 `Last-Event-ID` 或 `?cursor=`，接收 `memory_job` 快照和 `complete` 或 `error`。光标保留为字符串，终态可重播，允许中间阶段合并。SDK 只需终态可用 `m.waitForJob(id,{signal})`，断线先读 `m.job(id)` 再续订。中止本地等待不会取消后台工作。`m.cancelJob(id)` 后核实状态。`error_code` 表示失败原因，已发送而结果未知的外部处理请先查账，不能盲目重发。

经验来自本人的可验证任务终态。明确选取时调用 `m.experience({project_id,job_id,event_cursor})`，使用任务真实终态的字符串游标。审核合并后的成功方法与失败教训。`m.reflect(id)` 查看相似、冲突、相关版本和 `can_propose`。同一成功方法在候选中有至少两份有效回执并经确认后，可通过 `m.proposal(item)` 获取 `skill_draft` 检查清单及可空的 `workflow` 草稿。核实参数、输入与作用范围后再使用既有[工作流接口](workflows.md)保存、审批和运行。不会自动安装工具、发放权限或发布。

```ts
function indexBatch(shown: MemoryItem[], provider_revision_id: string, grant_id: string, key: string) {
  return m.schedule({
    kind: 'index', provider_revision_id, grant_id,
    items: shown.map(({ id, version }) => ({ id, version }))
  }, { key })
}
function previewSemantic(q: string, provider_revision_id: string, project_id?: string) {
  return m.recall({ q, mode: 'semantic', provider_revision_id, project_id })
}
```

**索引会把条目内容发到嵌入模型，语义查询会发送查询文本，可能产生费用。** 单条 `m.index(item, revisionId)` 和批量 `indexBatch` 需本人确认的有效 `auto` 条目、许可的嵌入修订及有效授权。同批最多 16 项，使用相同项目范围。语义查询使用相同修订和向量空间，没有可用索引时 `semantic` 报错，`hybrid` 可以在缺少索引时回退全文，检查响应 `mode`。`semantic` 只按向量通道命中，逐条原因也是 `semantic`。混合模式中，只有同时匹配词面和向量的记录才标为 `hybrid`，其他记录显示实际命中原因。不要用关键词或向量相似性替代事实核验。预览可能含不相关结果，逐条核对后可把选择传给问答。常规自动问答不会为记忆自行调用嵌入服务。

## 工具与迁移个人资料

工具入口仅供登录的可信宿主按当前任务范围调用。宿主绑定本人的 `agent_id`、活动项目和允许的工具清单，逐项检查模型提议。不要让模型、插件、外部代理或 iframe 接触会话、任意 URL、SDK 实例或批准函数。

| `m.tool` 的 `tool` | 还需提供 | 返回和确认 |
| --- | --- | --- |
| `retain` | `content, category` | 本人待确认的 Agent 候选，返回 ID 与版本 |
| `recall` | `q`，可选 `limit, token_budget` | 按配置返回 ID、版本及原因，不提供正文 |
| `reflect` | `item: {id,version}` | 同一身份和项目内的重复、关联与冲突计数 |
| `update_memory` | `item, content` | 预览，需本人比较原文和新文本 |
| `forget` | `item` | 预览，需本人明确同意删除 |

```ts
async function ownerDecision(request: MemoryChange, reviewInTrustedUI: (view: MemoryReview) => Promise<boolean>) {
  // 在可信页面展示 current、request、身份和作用域，取消时返回 false。
  return m.approveTool(request, reviewInTrustedUI)
}
```

`approveTool` 仅在回调明确返回 true 后才提交本人操作。HTTP 客户端先 `POST /memory/tools` 取得 `approval_required` 和 `settings_version`，核对本人看到的条目版本，再向 `POST /memory/tools/approve` 提交 `{request,settings_version,approved:true}`。服务重查身份、配置和版本。此确认只允许这一次变更。批准更正后再次读取 `m.get(request.item.id)`。若仍为 `pending`，先向本人展示修改并重新确认，才能继续作为已确认条目使用。模型执行与项目发布另需各自的授权。

用户主动导出时 `m.export({project_id,agent_id,after})` 支持单个范围每页最多 50 条。保留 `bundle` 并按 `next_after` 续取。仅导出可携带的已确认手动或导入内容，不包含来源派生记录、模型许可、执行授权、向量或他人记录。导出包含明文，要单独保护。选择非空页后 `m.import({bundle,agent_id})` 在原项目范围重新核权，Agent 包必须指定本人现有目标身份，其他包省略 `agent_id`。检查 `created` 和 `duplicates`。导入一律待确认，正常情况下只允许逐条选择，敏感内容仍可被拒绝或限于本地。

## 故障处理和双人验收

| 错误或现象 | 界面动作 |
| --- | --- |
| 400 `invalid_memory`、`unsafe_memory` | 核对字段、范围、内容和凭据风险，不回显拦截的敏感字符串 |
| 401、`SESSION_CHANGED` | 终止旧订阅与待批动作，清空本人文稿和结果，重新确认身份 |
| 403、404、`memory_not_found` | 清空失效项。避免向用户推断其他账号或来源是否存在 |
| 409 `memory_disabled`、`memory_unavailable` | 重查启用状态、修订许可、分享和来源。显式选择失败不能静默改为自动 |
| 409 `memory_conflict`、`memory_duplicate` | 刷新当前条目、候选、对应旧条目和设置，展示差异后重新征得本人决定。完全相同的内容仍受去重约束，原来源无权读取时也可能报重复。先恢复授权或凭已知的原记录 ID 操作，避免根据陌生的遗忘句柄猜测内容 |
| 409 `memory_budget`、`memory_index_missing` | 减少条目或先征得索引许可，展示真实检索模式 |
| 409 `memory_outcome_unavailable`、`memory_job_active`、`idempotency_conflict` | 核查任务、终态和已处理记录。不要为同一操作另造新键 |
| 429 `memory_queue_full`、调用中断、上游失败 | 先查看任务列表与状态，再决定等待、取消或由用户重试 |
| 任务失败 `memory_delivery_unknown` | 已进入发送阶段，无法确定提供商是否处理或计费。保留任务 ID 供核对，不要自动再发。再次发送前须由本人确认 |
| 任务失败 `memory_retry_limit` | 本地尝试已达三次上限，任务没有进入外发阶段。检查服务和数据库后，由本人决定是否另行提交 |

用两个独立浏览器上下文分别注册 A 与 B，同一模板、同一项目、不同身份，写入可辨认的偏好。核对各自列表、`recall`、真实问答 `uses`、新线程和重新登录后的结果。B 即使是管理员也不能取得 A 的私人正文或版本。A 分享一条另行审核的项目手动记录，B 仅在该项目见到它，撤回后清空。再测试并行更正的 409、过期、遗忘、临时请求、取消整理和重新订阅。不要仅凭回答语气判断权限或采用情况。见[验收流程](testing.md)。
