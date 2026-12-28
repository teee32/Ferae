# 从空目录开发领域包

使用 Node.js 24 和 npm，推荐 Linux。请在与目标 Ferae 实例匹配的源码检出根目录执行命令。应用方只使用[公开 SDK](frontend/sdk.md)与[插件宿主](frontend/extension-host.md)即可接入。

| 要使用的宿主 | 初始化命令 | 如何运行 |
| --- | --- | --- |
| Ferae 项目的独立客户端 | `npm run domain -- init my-notes --reading` | 打包后由管理员审阅、授权和启用独立 Worker。`--reading` 选择项目工作台模板 |
| 本机临时开发宿主 | `npm run domain -- init my-chapters --name my-chapters` | 用 `dev` 打开 HTML 页面，用 `smoke` 检查本机工具 |

## 在独立客户端打开项目工作台

从[隔离写作示例](../domain-sdk/examples/isolated-writing)生成一个可编辑 Markdown 的工作台。以下步骤只需开发依赖，无需模型或额外执行环境。

```sh
npm ci
mkdir -p work
npm run domain -- init work/my-notes --reading
npm run domain -- check work/my-notes
npm run domain -- pack work/my-notes --out work/my-notes.zip
```

`--reading` 仅用于 `init`。隔离 Worker 模式默认用目录名作为包名，HTML 模式默认用 `my-domain`，两者都可通过 `--name my-notes` 指定包名。包名限 1 至 64 个小写英文字母、数字或连字符，首尾须为字母或数字，不能有连续连字符。两种模式都接受新目录或空目录，拒绝以符号链接作为目标目录。修改后重新执行 `check` 和 `pack`，输出 ZIP 须使用新路径。

1. 在 `plugin.json` 修改描述和版本，在 `ui/main.js` 编写界面。生成的包只有这两个文件。Worker 通过预置的 `Ferae` 访问获准的版本。可直接安装初始包，也可以先参考[前端 SDK](plugin-frontend-sdk.md#编写插件)调整控件和交互。
2. 在开启插件的实例上按[插件开发指南](plugins/README.md)上传 ZIP、检查包和入口摘要、暂存并授予领域和隔离前端权限，核对实际目录后显式启用。已有发行物见[插件升级说明](plugins/README.md#升级已有插件)。
3. 独立应用使用[隔离宿主](frontend/extension-host.md)在可写项目挂载 `my-notes`。示例 Worker 提供「保存 Markdown」与「打开 Markdown 版本」。请在宿主核对、确认保存，并回读固定版本。

`check` 检查包结构和声明的依赖。实际显示、选取文件和保存都需要在独立宿主中验证。本机 `dev` 和 `smoke` 适用于下面的 HTML 示例。

## 第一次调用

在包含领域开发工具的仓库根目录执行。已有项目只需连接现行服务时，按[独立前端指南](agent-capabilities.md#在独立前端使用浏览器-sdk)安装公有接口包。下列步骤会启动专供本机使用的页面开发服务。写作和电路 HTML 示例共用一个 HTTP 客户端，首次运行无需数据库、模型或 ngspice。发布领域声明不会把 HTML 挂载到 Ferae。项目工作台需要上面的 Worker 入口。

```sh
npm ci
demo=$(mktemp -d)
npm run domain -- init "$demo" --name my-chapters
npm run domain -- check "$demo"
npm run domain -- smoke "$demo"
npm run domain -- pack "$demo" --out "$demo.zip"
npm run domain -- dev "$demo" domain-sdk/examples/circuit
```

`init` 只写空目录。若当前目录就是新包，用 `npm --prefix /path/to/ferae run domain -- init "$PWD"`，后续同样传绝对路径。`smoke` 注册工具、装入包、启动临时 HTTP 服务、选定输入版本、调用 text_stats、等到终态并读取 JSON。默认按声明顺序选择首个可用工具，可以用 `--tool 名称` 指定。终端会显示 running、succeeded 和字符数、行数。这里的字符按 Unicode 码点计，尾部换行产生一个空行。

`dev` 只监听 127.0.0.1，可用 `--port 4179` 固定端口。打开两条启动链接。第一页修改章节并保存，切回 v1 查看和统计原文。第二页修改分压器阻值，保存后运行 ngspice，原始文本直接显示在右侧。没有可用依赖时仅禁用仿真。按 Ctrl+C 结束，临时项目随进程清空。修改包内文件后重启。启动链接只用于本地合成数据，请勿分享。只运行自己信任的前端与宿主模块。

## 包中有什么

```text
my-chapters/
├── plugin.json
├── sample/chapter.md
└── ui/
    ├── index.html
    └── main.js
```

[写作包](../domain-sdk/examples/writing)和[电路包](../domain-sdk/examples/circuit)都能直接 check、dev 和 pack。无界面包可省略 frontend 和 ui。无 sample 时默认输入名是 `<包名>.input`，开发服务为它创建一个空版本。多个包在同一 Workbench 中可以分别声明各自的格式。最小声明只需 plugin.json。开发器接受一个 UTF-8 样本，以 inputs 第一项作为类型。两个示例都按 MIME 和当前版本打开输入，可直接换成自己的章节或网表文件名。pack 只打包 plugin.json、ui、sample、skills、mcp.json 和 LICENSE，跳过隐藏文件并拒绝符号链接。样本也会被打包，请使用合成数据，不要放入密钥或私人资料。

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "my-chapters",
  "version": "1.0.0",
  "extensions": {
    "ferae-domain": {
      "schema_version": 1,
      "api_versions": [1],
      "inputs": ["text/markdown"],
      "outputs": ["application/json"],
      "tools": [{ "name": "text_stats", "required": true }],
      "capabilities": [{ "name": "text.revisions", "required": true }],
      "frontend": "ui/index.html"
    }
  }
}
```

沿用 Agent Plugins 的 name 作为包标识，version 标明发行版。schema_version 约束声明结构，api_versions 列出能使用的 API 主版本，当前必须含 1。输入输出是 MIME 列表，Workbench v1 每个类型最长 100 字符，含斜线。机械、数学、笔记与数据分析包可替换成自己的类型和 UI。二进制用 save 的 base64 和 download。内置单输入工具只接收 UTF-8。处理多输入或二进制算法时使用 Workbench 的 `Tool` 和 `start`。

## 接入自己的前端

本节使用独立开发宿主的 HTML 入口。开发 Ferae 项目工作台时请使用[隔离前端 SDK](plugin-frontend-sdk.md)。

用自选框架构建静态页面到 ui，入口设置为 ui/index.html，脚本使用相对路径。开发服务器限制脚本和网络到同源，禁止内联脚本。将下面的代码放入外部 ES 模块。开发页只从 /sdk.js 导入，独立应用使用 [`@ferae/client/client`](sdk/README.md)，类型来自 [生成的 Workbench 契约](../domain-sdk/generated.d.ts)和 Ferae 的 DomainManifest，无需导入 React、服务端文件或内部状态。

```js
import { launch } from '/sdk.js'
const sdk = await launch()
const project = await sdk.project()
const chapter = project.revisions.find(v => v.media === 'text/markdown' && v.id === project.heads[v.name])
if (!chapter) throw new Error('找不到 Markdown 章节')
const old = await sdk.read(chapter)
const saved = await sdk.commit(old, old.text + '\n第二段。')
const task = await sdk.run('text_stats', saved)
for await (const state of sdk.subscribe(task.id)) {
  if (state.status === 'succeeded') console.log((await sdk.artifact(task.id)).text)
  if (state.status === 'failed') console.error(state.reason)
}
```

独立 Workbench 中改用 `connect({ api, space, session, headers, environment })`。api 为以 /api/v1 结尾的绝对地址，space 和 session 分别来自已有工作区和会话。headers 由宿主在内存提供当前用户的 Authorization，不能把真实令牌写入 URL、源码、localStorage 或日志。environment 缺省为 local，使用 catalog() 列出的环境。浏览器需同源代理或宿主提供的授权桥。不要把长期令牌发给第三方页面。

- 用 `await sdk.extensions()` 获取 Workbench 的包标识、版本、formats、tools 和 templates。开发宿主只返回当前已启用包。localExtension 会将唯一确定的 MIME 绑定到文件名。多种候选格式由工具根据实际版本检查。
- 版本选择器显示 project.revisions，使用 heads[name] 标出当前版本。长期引用保留 space、artifactId、版本 id。read 和 download 先核对版本所属产物。新建文件用 `sdk.save({name:'note.md', media:'text/markdown', content:'# Note', encoding:'utf8', base:null})`，后续提交携带读取时的 base。
- run 用同名的单工具模板。已有复杂模板用 `sdk.start({template, goal, tools, inputs:[version.id]})`。工具名来自 catalog()，依赖声明不自动取得执行权限。任务 id 由 Engine 创建。artifact(task.id, index) 读取最后一步的第 index 个文本结果，跨步骤用 steps[].outputs 中的版本 ID。下载二进制应调用 download。
- subscribe 轮询状态快照，自动停在非 queued/running 状态。传 AbortSignal 仅停止订阅。取消任务用 `await sdk.cancel(task.id)`。持久 Workbench 另提供 `sdk.events(task.id, after, signal)`，断线重连把最后消费的 seq 传回 after。开发宿主仅提供快照。执行事件中， `execution_started` 表示发起提交，`execution_submitted` 才表示执行端已确认接收，`execution_finished` 表示拿到输出。三者使用同一个 `detail.run`。通过 SDK 取消任务时传 task.id，不能把该执行编号当成任务 ID。
- 手工保存和发布前核对基准版本。收到 409 version_conflict 后保留草稿并重新读取，不能静默覆盖。跨项目、撤权后的旧链接返回 404。禁用后历史仍由项目权限控制，重跑返回 409 extension_unavailable。开发宿主同时拒绝从已禁用的页面保存。未授权工具为 403 tool_denied。已取消任务为 cancelled，迟到结果不能发布。

二进制示例中的 encoded 是文件内容的标准 Base64 字符串，不带 data URL 前缀。新建文件时使用 base 为 null，修改已有文件时传入读取到的版本 id。工具只需要接收已存储的版本引用。

```js
const part = await sdk.save({
  name: 'housing.stl', media: 'model/stl', encoding: 'base64', content: encoded, base: null
})
const bytes = new Uint8Array(await sdk.download(part))
```

[跨格式测试](../tests/domain/workbench.test.ts)在同一 Workbench 加载机械、数学、笔记和数据表的最小声明，验证一个会话保存的字节能由另一个会话按原版本读回。测试只检查传输和身份，不判断模型或公式是否正确。

## 注册自己的工具

以下命令在完成前面的 init 后运行。宿主模块与分发包分离。只有操作者显式传入 --tools 才会导入本机代码，模块拥有当前进程权限。不要将陌生包中的脚本作为 --tools 运行。

```sh
cat > "$demo.mjs" <<'JS'
export default function register(registry, defineTool) {
  registry.register(defineTool('heading_count', 'Count Markdown headings', async ({ signal }, input) => {
    signal.throwIfAborted()
    const count = input.text.split('\n').filter(line => /^#{1,6} /.test(line)).length
    return { media: 'application/json', text: JSON.stringify({ count }) }
  }))
}
JS
node --input-type=module - "$demo/plugin.json" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
const path = process.argv[2]
const pkg = JSON.parse(readFileSync(path, 'utf8'))
pkg.extensions['ferae-domain'].tools.push({name:'heading_count', required:true})
writeFileSync(path, JSON.stringify(pkg, null, 2))
JS
npm run domain -- check "$demo" --tools "$demo.mjs"
npm run domain -- smoke "$demo" --tools "$demo.mjs" --tool heading_count
```

预期输出 `{"count":1}`。前端用同一个 run 调用 heading_count。Workbench 工具名为小写字母开头的小写字母、数字或下划线，最长 64 字符。单工具适配器为每个工具注册同名模板，请避开框架的保留模板名 `agent`。在宿主用 [ToolRegistry 和 asExtension](../domain-sdk/tools.ts) 将已审核的 handler 注册为框架 Extension，加入 createWorkbench 的 extensions。每个全局工具名注册一次。把本机示例工具接入 Workbench 时，使用 [localExtension](../domain-sdk/dev/tools.ts) 限定为 local 工作区，拒绝在用户选了远端时回退到本机。适配器只读指定名称的输入，把结果保存为工具名加 .output 的同一产物的新版本；输出类型必须在声明中且不超过 1 MiB。执行成功只表示拿到结果，领域判定保持 pending。

`check` 指出依赖在清单中的数组位置。必需依赖缺失时退出非零；可选依赖只给警告，UI 应依据 catalog().tools 控制按钮。Linux 上安装系统 ngspice 和 bubblewrap 并开启用户命名空间。也可用 FERAE_DOMAIN_NGSPICE_ROOT 指向专用的受信安装目录，须有 bin/ngspice，整个目录会以只读形式提供给沙箱。探针也在沙箱运行。网表只作为数据文件传递，不会退回无隔离运行。终端 JSON 记录包、工作区、任务、输入版本和状态。smoke 单独显示产物。开发宿主默认等待 30 秒，异步处理超时会报告 tool_timeout 并丢弃迟到的返回值。请在工具内响应 signal 和终止子进程，SDK 无法中断阻塞事件循环的同步代码。不要把含私人数据的 smoke 输出上传。

## 对接 Ferae 的持久项目

[Ferae 项目 API](openapi.json)提供 `/runs` 和产物版本接口。独立的领域包开发服务器不提供这些接口。独立前端以[当前用户的 SDK 实例](frontend/sdk.md)创建 `const sdk = client.project(project_id)`，让授权绑定随会话过期。切换身份后重建。工作区、项目和登录态由各自宿主提供。不要同时向两个服务写入或自行生成产物、版本、运行 ID。

工具由部署者通过 `createApp` 的 `executors` 注册。`sdk_character_count` 是[数据库联测](../tests/domain/reading.test.ts)中注册的确定性示例，部署时改选实际存在的工具及对应输入和输出类型。`catalog()` 给出工具、版本和运行环境的绑定。

```js
const project = await sdk.project()
const binding = (await sdk.catalog()).items.find(t => t.tool === 'sdk_character_count')
if (!binding) throw new Error('此项目缺少统计工具')
const input = await sdk.save({ kind: 'markdown' }, '# 示例')
const run = await sdk.run(binding, { kind: 'stats', input_version_ids: [input.id] })
for await (const state of sdk.subscribe(run.id)) {
  if (state.status === 'succeeded') {
    if (!state.result) throw new Error('任务没有返回产物版本')
    const bytes = await sdk.download(state.result.version_id)
    console.log(project.id, state.result.artifact_id, new TextDecoder().decode(bytes))
  }
}
```

- 用 `await sdk.head(artifact_id)` 精确取得该产物当前的已发布版本。`sdk.artifacts()` 只列出项目中最近的 200 项。头版本可能随时前进，不能悄悄用它替换用户打开的编辑基线。比较差异后再由用户决定是否基于新版本提交。
- 项目 API 使用原始 project_id、artifact_id、版本 id 和 run.id。提交修订用 `sdk.commit(input, text)`，输出 v2 时传 `base: await sdk.version(v1.result.version_id)` 给 run 的第二个参数。编辑被拒时读取最新头版本并由用户决定如何合并。提交用户修改时，parent_id 记录前一版本，input_version_ids 保留原来引用的输入。用户明确改选数据来源时，用 save 显式传入 base 和新的 input_version_ids。历史下载不依赖生成工具仍然启用。
- 写入可传字符串或 Uint8Array，按服务端 chunk_bytes 分块。save、commit、run 的第三个参数是可选幂等键。网络结果不明时，原样重发同一请求和键。每个新动作换键。subscribe 第二个参数是服务器的 event_cursor 字符串。取消走原有 jobs 权限。工具停用返回 409 tool_unavailable，跨项目请求和旧链接在失去项目访问权时返回 404。
- 公共 Executor 和已授权的插件属于不同授权层。声明工具不会安装或开启执行器。项目宿主在调度和发布时须复查项目、插件和环境权限。SDK 客户端本身不能替代服务端检查。

### 从另一个前端接手项目

以下示例需要已提供项目交接 API 的 Ferae 服务。界面让用户核对图表和版本后再执行保存。这里的 chart 是用户明确选定的版本，由 sdk.version 返回。每个产物只能选一个已发布版本。以下调用使用SDK 当前绑定的用户会话。

```js
const previous = await sdk.handoff()
const saved = await sdk.saveHandoff({
  version: previous.version,
  decisions: '采用更正后的读数',
  selected: [{ artifact_id: chart.artifact_id, version_id: chart.id }],
  todos: '核对单位',
  suggestions: ['考虑补充误差范围']
})
console.log(saved.version)
```

saveHandoff 替换当前内容并追加版本。用 `await sdk.handoff(1)` 读取第一次保存的交接。不存在的历史版本返回 404 handoff_not_found。遇到 409 version_conflict，需要重新读取并由用户确认。suggestions 仅展示为未确认的 Agent 建议。新会话可在没有旧聊天记录的情况下打开用户选定的图和源数据。

```js
const thread = await sdk.newThread('继续项目')
const record = await sdk.resume(thread.id)
for (const pin of record.selected) {
  const version = await sdk.version(pin.version_id)
  if (pin.artifact_id !== version.artifact_id) throw new Error('产物不匹配')
  const data = await sdk.download(version.id)
  console.log(record.decisions, record.todos, data.byteLength, version.input_version_ids)
}
```

[完整示例及断言](../tests/domain/handoff.test.ts)从空项目开始，用 plot_csv 生成 SVG，再用 markdown_note 固定 CSV 和图表的首个版本。修正后选择新版本，重新登录创建空线程。停用 csv-charts 后仍可下载旧产物并继续写笔记。撤权后旧下载链接和新会话均不可读。交接与 Markdown 都只保存服务端分配的标识，无需共享文件路径。

### 在授权 Linux 环境中运行

部署者可以通过 [FERAE_EXECUTION_TOOLS_FILE](../execution/README.md#公共运行与产物) 注册，也可以在持久运行宿主显式注入 linuxExecutor。参考 [SSH 联测](../tests/domain/ssh.test.ts) 中的固定配置。binding 限定 user_id 和 project_id。environmentId 是执行服务已授权的个人环境，environment 是目录中的公开别名。程序、参数、输入文件名、inputKinds、输出名称及版本由服务端固定。前端只在 sdk.catalog() 返回值中选择三元组，再传入已保存的输入版本。SSH 密钥、命令和远端路径都不进入领域包。工具或程序改变应注册新版本。

示例用 ngspice 的批处理模式将结果写入 result.log，kind 为 log。用户提交的网表可以包含仿真器命令。普通 SSH 工作区拥有目标账号的权限，仅用来处理可信输入。对外部输入需要由部署者提供独立隔离环境。缺少授权或程序时保留编辑能力，不能静默改用本地账号。工作区回收后，只要项目权限仍有效就可以下载已发布版本。

## 安装、升级和协作分工

Ferae 管理员按[审核流程](plugins/README.md)上传 ZIP、暂存、授予领域声明权限并启用。同名新包须重新审核，确认替换后旧版原子停用。仅授权领域声明只能发现清单。显示工作台还须按[隔离前端授权说明](plugin-frontend-sdk.md#授权和传输)另行批准 Worker 和所需工具。技能、远程工具和密钥各有独立授权。

有登录态的独立 Ferae 前端可用 `await sdk.workspaceDomains()` 发现已启用并获授权的领域声明。返回数组中的 slug 是包名，id 指安装，package_id 指不可变包，grant_revision 标记授权修订，domain 是声明。管理员也只看到可用项。若后台返回 409 plugins_disabled，则隐藏插件发现入口。工作区声明与项目可运行工具分别查询。比如安装了 circuit，并不保证当前项目已绑定 ngspice。界面可先按 domain.inputs 过滤包，再以 `sdk.catalog()` 返回的实际绑定控制执行按钮。不能将包内 frontend 路径直接拼接到主站 URL。

`PUT /api/v1/plugins/{id}/grant` 接受可选的 `domain` 权限。示例请求体 `{"version":1,"skills":[],"domain":true}`，成功响应含 `{"version":2,"state":"ready","permissions":{"domain":true,"skills":[],"servers":{}}}` 和实际 catalog_digest。保存是替换操作，省略 domain 会清除它。GET /api/v1/plugins 向成员展示已启用且获准的声明，管理者也能审阅停用版本。完整可执行请求与响应断言在 [安装测试](../tests/plugins/domain-install.test.ts)。

| 边界 | 标识与接口 | 宿主职责 |
| --- | --- | --- |
| 声明与独立前端 | plugin.json、domain、grant_revision | 本机开发宿主提供受信 HTML。项目客户端在明确授权后挂载隔离 Worker |
| 工作区、运行、文件 | workspace、task、artifactId 和版本 id | [独立 Workbench](agent-workbench.md)管理 SQLite 存储、HTTP 和 SSE。临时开发服务只实现其内存子集 |
| Ferae 项目和产物 | Project.id、work_artifacts.id、work_versions.id、run.id | [项目 API](frontend/agents.md)提供持久运行和只读版本，导入其他宿主时重新授权 |
| 工具和环境 | Catalog、Environment、执行任务与环境引用 | [执行适配器](agent-linux.md)按用户和项目固定执行环境。Workbench 另有 LinuxEnvironment |
| 模板 | /projects/{projectId}/workflows、document_id、revision_id | 按模板版本和参数预览绑定，不自动转换其他存储的文件 |
| 编辑保护 | edit-context、edit-proposals、accept | 先读保护范围，再按原修订提案，禁止以用户 commit 绕过 |
| 原生接力 | /native-sources/{id}/handoffs 和 /{session}/return | 公共产物与私有源文件分开，编辑器由受信本机宿主运行 |
| 交接 | 项目授权、版本和用户待办 | 使用项目与线程的 /handoff，按目录选择 plot_csv、markdown_note |

### 接入可选能力

先查[公开契约](openapi.json)和 `client.capabilities({ projectId })`。路由缺失或收到 403 时隐藏不可用操作并停止，不自动改用其他写入路径。

**项目模板**使用当前登录态读取 `GET /api/v1/projects/{projectId}/workflows`。下例中的 template 是返回的 items 中经用户选定的条目，targetId 是目标项目。跨项目先预览可用工具和待重新选择的文件，确认后再复制。

```js
const base = '/api/v1/projects/' + project.id + '/workflows/templates/' + template.id
const binding = client.bindSession()
const preview = await binding.request(base + '/preview', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ version: template.version, target_project_id: targetId })
})
const { tools, bindings } = await preview.json()
binding.signal.throwIfAborted()
console.log(tools.filter(t => !t.available), bindings)
```

复制用同样的请求体提交到 `/copy`。调用目标项目的 `POST /api/v1/projects/{projectId}/workflows/runs` 时发送 Idempotency-Key 和 `{template_id, version, parameters}`。文件参数为目标项目的 `{document_id, revision_id}`，不能把 work_versions 的 UUID 填入 revision_id。版本和任务由工作流服务生成，完整示例见[工作流模板](workflow-templates.md)。

**编辑保护**用于 Ferae 资料，先请求 `GET /api/v1/documents/{id}/edit-context?path=chapter.md`。保留 revision_id 和 objects 中的 kind、object_id。将 `{revision_id, groups:[{id:'draft', changes:[{path, kind, object_id, replacement}]}]}` 提交给 `POST /api/v1/documents/{id}/edit-proposals`。展示每组冲突，由用户在 `POST /api/v1/documents/{id}/edit-proposals/{proposalId}/accept` 发送 `{"groups":["draft"]}`。不要替用户接受冲突组。

公共产物保护通过 `GET /api/v1/artifacts/{id}/edit-context` 读取。比对 artifact_id、version_id，遇到 needs_confirmation 时先让用户重新定位。409 edit_blocked 时保留草稿。发布时的保护检查与各存储的联测见[编辑保护](agent-edit-boundaries.md)。

**原生编辑器**通过 `scripts/native-project.mjs` 接回公共产物版本。在独立的受信终端进程内提供 `FERAE_ORIGIN` 和 `FERAE_SESSION_FILE`，后者指向仅本用户可读的临时会话值文件。若需指定受信公开源，另设 `FERAE_PUBLIC_ORIGIN`。旧变量 `VIBE_ORIGIN`、`VIBE_SESSION` 仍兼容，禁止把会话写进命令或日志。将 VERSION_ID 设为用户选中的 Markdown 版本 UUID。

```sh
folder="$(mktemp -d)/note"
node --import tsx scripts/native-project.mjs checkout "$VERSION_ID" "$folder"
vi "$folder/source.md"
node --import tsx scripts/native-project.mjs return "$folder"
```

保留目录内的 handoff.json，它记录基线、指纹和交接编号，不含会话令牌。发生并发修改时，命令以 2 退出，保留本地稿和服务端版本，等待人工合并。私有源文件走 `/api/v1/native-sources/{id}/handoffs` 和 `/{session}/return`，使用该服务的数字版本号和私有版本 UUID。两种路径不自动双写。详见[原生编辑指南](native-editor.md)。

## 复验

只使用临时数据库。[CLI 用例](../tests/plugins/domain-cli.test.ts)检查两种模板、目录保护和打包结果。启用数据库集成后还会通过正式接口安装生成的 Worker、授权、启用并核对项目读取到的源码。Chromium 使用 Playwright 安装的版本或指定 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH。

先在干净检出安装根、Workbench、两个 SDK 与 Vue 示例依赖。以下命令会重建并核对公开类型。后两条集成命令需要 Docker Compose，浏览器模式还需要 Chromium。工具会使用一次性的独立 PostgreSQL 实例，确认监听端口空闲。

```sh
npm run api:verify
npm run client:build
npm run build
npm run test:integration -- --db-port 55463
npm run test:integration -- --browser --db-port 55464
```

[浏览器专项](architecture/platform-validation.md)包含插件上传、审核、授权、启用和撤权。独立 Workbench 的 HTTP 和 SSE 测试另行运行。

```sh
npm run test:workbench
NODE_ENV=test node --import tsx --test tests/domain/workbench.test.ts
```

若只运行下列单项联测，请按[平台验收准备](architecture/platform-validation.md)单独创建测试数据库与 `work/database-tests/.env`。前文的自动集成命令退出时已清理其专属实例。

```sh
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test tests/domain/reading.test.ts
```

项目交接联测使用 PostgreSQL、真实工具和测试账号，无需外部模型。

```sh
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 tests/domain/handoff.test.ts tests/reading/handoff.test.mjs
```

原生编辑器测试需要 vi。临时测试库配置中的 `PUBLIC_ORIGIN` 必须是带空闲端口的本机 HTTP 地址。测试核对父版本、输入引用、过期写入、编辑保护、跨会话读取和撤权。

```sh
FERAE_INTEGRATION_TESTS=1 FERAE_DOMAIN_EDITOR_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test tests/domain/handoff.test.ts
```

Linux 适配器的回环 SSH 联测另需一次性非 root 测试账号、OpenSSH 客户端、`/usr/sbin/sshd`、Python 3.11+（含 venv 和 ensurepip）及 `/usr/bin/ngspice` 或已设置的 `FERAE_DOMAIN_NGSPICE_ROOT`。使用新临时密钥和固定主机指纹，仅运行合成网表，结束时清理。

```sh
FERAE_INTEGRATION_TESTS=1 FERAE_DOMAIN_SSH_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test tests/domain/ssh.test.ts
```
