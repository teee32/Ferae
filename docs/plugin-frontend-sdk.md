# Ferae 隔离插件前端 SDK v1

独立客户端通过[可选扩展宿主](frontend/extension-host.md)挂载已审核的第三方工作台。宿主管理登录、版本选择、审批和任务，插件通过专用 Worker 提交界面描述。完整类型见 [`@ferae/client/platform`](../sdk/client/src/domain/platform/index.ts)。`Vibe` 是 Worker 内的兼容协议对象。[本机 HTML 开发宿主](domain-sdk.md)与 Ferae 的会话、文件 ID 及授权相互独立。下文的操作名称来自示例 Worker。宿主确认、文件选择和离开提示由接入应用提供。

## 运行两个示例

使用 HTTPS 或 localhost，按[部署说明](deployment.md)准备实例。服务启用 `PLUGINS_ENABLED=true`，至少一台工作进程实例开启 `RUN_WORKER=true`。在项目检查 `plot_csv` 是否可用。从仓库根目录打包示例。

```sh
npm ci
npm ci --prefix server/workbench
mkdir -p work/ui-examples
npm run domain -- check domain-sdk/examples/isolated-csv domain-sdk/examples/isolated-writing
npm run domain -- pack domain-sdk/examples/isolated-csv --out work/ui-examples/csv.zip
npm run domain -- pack domain-sdk/examples/isolated-writing --out work/ui-examples/writing.zip
```

分发两份示例时，可以用 `node --import tsx scripts/platform-ui-kit/build.mjs work/ui-kit` 生成[离线包与本地目录](../scripts/platform-ui-kit/README.md)。请使用新的输出目录和干净检出。脚本使用 Domain 打包命令，逐项核对 Git 提交、归档字节、前端要求、相对路径和文件摘要。外层 ZIP 供传输，安装时使用里面的两份插件包。打包不会授权、运行插件或修改已配置的目录。

1. 管理员[审核安装](plugins/README.md)两个包，检查 `ui/main.js` 及摘要，批准领域和前端。CSV 只需 `plot_csv`，写作无需工具。启用后由独立客户端挂载对应工作台。本机 `check` 可能提示缺少可选工具，正式宿主以项目实际授权返回的工具为准。
2. 在 [isolated-csv](../domain-sdk/examples/isolated-csv) 中输入两列 CSV，例如首行 `day,count`，后两行 `Jan,12` 与 `Feb,18`。选择「生成 SVG」，在宿主内分别批准保存 CSV 和运行制图。查看固定版本的图表。没有可用绑定时仍可编辑 CSV。
3. 切换前先保存。打开 [isolated-writing](../domain-sdk/examples/isolated-writing)，填写 Markdown，点「引用 SVG 版本」并确认刚才的图表。检查正文和引用，在宿主确认结果包含工作台中全部修改后确认保存。版本元数据的 `input_version_ids` 保留所选 SVG 的准确 ID，正文同时记录引用。
4. 回到 CSV 工具，打开旧 CSV，修改数字后重跑。原报告及其图表保持不变。停用插件会阻止新调用，历史产物继续遵循项目和版本权限。撤销项目权限会同时阻止读取历史产物。

## 保留草稿再打开版本

CSV 制图、Markdown 写作、预算分配和情景分析四个示例会在打开版本前核对现有修改，包括只替换或移除图表的情况。选择「继续编辑」会返回原稿，不发起文件选择。选择「放弃修改并打开版本」后仍需在宿主确认版本，成功读取并解析后才替换草稿。在挂载与授权仍然有效时，取消选择、文件不符或读取失败会保留原稿。已保存的版本始终保留。统计示例则要求先保存有改动的 CSV。

浏览器文本框将 CRLF 和 CR 转为 LF。CSV 制图示例按显示文本核对修改，打开文件后直接制图仍引用原始版本。编辑后保存的文本采用 LF。正文相同且确认了原图的报告可以直接重开，新增、替换或移除引用都需要先处理未保存修改。

示例内的确认保护本次「打开版本」操作。切换工作台和离开页面由宿主单独保护。在写作示例中，新增、替换或移除引用，即使正文未改也会触发离开提醒。取消选图或重新确认同一张图不会触发新提醒。宿主使用 `onDirty` 追踪草稿。仅在 `confirmDraft` 允许且用户核实本次保存包含全部修改后才调用 `prompt.confirm(true)`。用户仅同意保存本次版本时用 `prompt.confirm(false)`，保留离开提醒。旧宿主不支持标记非文字修改时，示例允许重新确认原图和保存正文，隐藏修改引用的操作。

## 重开含图表的报告

写作示例支持一张 SVG。保存时工作台将 `SVG · <产物 ID> · <版本 ID>` 单独写到文末，并用同一个固定版本填写 `input_version_ids`。正文编辑框只放正文，引用在下方单独显示。`SVG ·` 是此示例的保留标记，手工粘贴到正文不能授予文件访问权限，须先移除并用图表按钮选择。

重开报告时，工作台仅读取刚授权的 Markdown。原图的两个 ID 来自报告文本，工作台会列出待确认引用。可以继续编辑正文，保存前须完成下列操作之一。

- 点击「重新确认原图」，在宿主选择原版本。用报告里的完整版本 ID 可以直接查找历史图表。产物与版本两个 ID 都要匹配。选错或取消时，工作台保留草稿和待确认引用，不读取所选图表。
- 点击「替换 SVG 版本」，明确选择新图。保存时正文和版本记录只包含新图。
- 点击「移除 SVG 引用」，保存不带图表的报告。原报告和原图的历史版本保留。

旧报告如果有多条标记，工作台会显示总数和前几条标记，需明确选择替换全部或移除全部。所有变化都要经过宿主审阅和确认保存。此示例仅管理上述 SVG 标记，无法从任意报告自动继承其他来源的授权或枚举其输入。协议测试可运行 `node --import tsx --test tests/domain/platform-csv.test.ts tests/domain/platform-writing.test.ts`。独立浏览器用例 [platform-extension-browser.mjs](../tests/v2/platform-extension-browser.mjs) 检查内容、父版本、固定引用和撤权。历史用例见 `079661574794a3fff9b2910374d75deadf1de40f:tests/v2/platform-frontend.e2e.ts`。

## 调用包内离线程序

[统计示例](../domain-sdk/examples/isolated-statistics)将同一包里的工作台和 Python 程序分别声明在 `vibe-domain` 与 `vibe-execution` 下。请按[同包程序打包与安装指引](plugin-frontend-program.md#安装与运行)在 `check` 和 `pack` 时都加上 `--programs`。工具名 `csv_summary` 需要同时出现在批准的前端和执行工具列表里，还要授权具体环境。只勾选其中一项时，工作台不会收到该工具。同包程序与内置工具重名时，该名称留给同包程序。停用或撤销授权不会触发内置工具回退。

从 `context.tools` 获取当前绑定，传给 `Vibe.run`，用 `Vibe.subscribe(run.id)` 查看状态。版本字段为安装包内容摘要，环境为获批的本机沙箱或当前用户在本项目的 Linux 环境 ID。必须指定用户已选择的固定输入和包内声明的单一文件输出类型，`base_id` 必须为空。MCP stdio、多输出、覆盖原件与自由命令不通过此接口派发。每次运行仍由宿主向用户确认。

程序使用 Ferae 的 Agent 队列，留下任务组、私有回执和产物。工作台只得到本次任务的状态、事件游标和结果 ID，无法取得 stdout、stderr、其他工作台或同账号另行发起的运行。打开新工作台前先从任务组找回已生成的版本，再重新选择。

## 用 Vue 组件渲染专业工具

[Vue RC 示例](../examples/vue-rc/README.md)用 Vue 3.5.48 的 `createRenderer` 连接协议 v1。Vue 的组件、计算属性、列表更新和生命周期都在 Worker 内运行。叶节点是 SDK 的 `Block`，宿主图表必须来自授权的 SVG 版本。自定义渲染器没有 DOM、网络或额外的执行权限。其他框架可以通过同一协议提交组件列表，不能原样加载依赖任意网页环境的模板。

可在上文安装好根目录和 Workbench 依赖后独立打包。Vue 依赖只在示例目录中安装。

```sh
npm ci --prefix examples/vue-rc --ignore-scripts
npx --no-install tsc -p examples/vue-rc
node --import tsx --import ./scripts/env-development.mjs examples/vue-rc/build.mjs --out work/ui-examples/rc.zip
```

授权领域、隔离工作台和可选的 `plot_csv`。在可写项目选择 `vue-rc-filter`，计算频响后依次确认保存电路参数、导出 CSV 和生成增益图。修改参数时必须先保存新基线。工作台可读写独立 Workbench 电路工具产生的规范 `circuit.json`，通过导出、上传交换内容。文件本身不能授予跨宿主访问权。

[独立浏览器验收](../tests/v2/platform-extension-browser.mjs)执行真实安装、修订、制图和 401 个频点核对。旧页面的交互检查见 `079661574794a3fff9b2910374d75deadf1de40f:tests/v2/platform-vue.e2e.ts`。插件使用理想传递函数。[独立仿真核对](../examples/vue-rc/verify-spice.mjs)由本地 Workbench 执行 ngspice。

## 复用第三方 TypeScript 计算模块

[Scenario Modeler 适配器](../domain-sdk/adapters/scenario)提供一条从现有 TypeScript 前端到单文件 Worker 的开发路径。它保留 [MCP Apps 示例](https://github.com/modelcontextprotocol/ext-apps/tree/28501ce9f6db6f3adf170915ebdbb2dac6915da3/examples/scenario-modeler-server) 的原始[计算模块](../domain-sdk/adapters/scenario/upstream/lib/calculations.ts)与[类型](../domain-sdk/adapters/scenario/upstream/types.ts)，替换依赖 React DOM、外层应用和服务端的部分。原始路径及许可证见[来源说明](../domain-sdk/adapters/scenario/NOTICE.txt)。在自己控制的开发工作树中完成打包。

```sh
npm ci
mkdir -p work/ui-examples
npm run plugin:scenario -- --out work/ui-examples/scenario.zip
```

该命令只构建仓库中固定的示例。构建前校验两个上游源码文件和许可的 SHA-256。esbuild 使用固定构建参数，只接受单个无外部导入的经典 Worker 输出。打包器使用领域 SDK 重新检查公开文件，打印归档与 Worker 摘要。输出路径必须尚未存在。任何新的上游代码均应先逐文件审阅。勿使用开发构建命令处理来历不明的项目。

1. 由管理员上传 ZIP，核对 `NOTICE.txt`、`UPSTREAM-LICENSE.txt`、`plugin.json` 和 `ui/main.js`。仅批准领域与工作台。该示例不请求外部执行、模型、工具或网络。
2. 在可写项目打开 `isolated-scenario`，调整参数并点击「测算 12 个月」。月收入按每月新增率减流失率逐月复利，首行已计入首月增长。毛利润扣除每月固定成本得到净利润。数值以美元展示至分。预测是基于输入假设的计算。
3. 点击「保存参数版本」，核对并确认 JSON。点击「导出预测 CSV」，确认来源是刚才保存的参数版本，记下 CSV 版本 ID。参数有变化时先保存新版。可以重新载入旧版，基线过期时可另存副本。
4. 在插件之外，由用户确认 CSV 版本后通过[项目 Agent](frontend/agents.md)提交 `plot_csv`。内置 `plot_csv` 读取所选的完整五列 CSV，取前两列 `month` 和 `mrr` 制图。无需另存两列或给情景工作台授权工具。SVG 固定引用该 CSV，CSV 固定引用导出时的参数 JSON。更新参数或停用插件都不会改变历史引用。
5. 开发自己的适配器时，从 [worker.ts](../domain-sdk/adapters/scenario/worker.ts) 和 [build.mjs](../domain-sdk/adapters/scenario/build.mjs) 开始。保留纯计算模块，只让声明式界面处理用户操作。工具链在开发机运行，安装和升级阶段只校验归档。完整的 MCP Apps HTML、`ui://` 资源和服务端会话不在这个适配范围内。

## 编写插件

`plugin.json` 中 `extensions.vibe-domain` 的 `schema_version` 为 1，`api_versions` 包含 1，`frontend` 指向包内单个无 BOM 的 UTF-8 `.js` 文件，上限 512 KiB。参考示例的 `inputs`、`outputs`、`tools` 和 `capabilities`。必需工具都要获批，当前不接受额外的必需宿主能力。打包时请生成单文件经典 Worker，包含所需依赖。可以在 JavaScript 中使用预置的 `Vibe`，TypeScript 项目可把下列入口和 `connect` 打进同一包。

```ts
import { connect } from '@ferae/client/platform';

const ui = connect();
ui.ready.then(({ protocol }) => {
  if (protocol !== 1) return;
  ui.render([{ type: 'button', id: 'open', label: '打开已授权的 Markdown' }]);
  ui.onAction(async ({ id }) => {
    if (id !== 'open') return;
    try {
      const file = await ui.pick(['markdown']);
      const { text } = await ui.read(file.id);
      ui.render([{ type: 'code', text }]);
    } catch (error) {
      ui.render([{ type: 'status', text: String(error) }]);
    }
  });
});
```

只允许声明式控件。可用任意能够产出经典 Worker 的语言工具链和状态管理库。依赖 DOM、任意 HTML、外链脚本或 CSS 的现成 Web 应用需要适配。旧版领域包的 HTML 入口不能直接在正式宿主中执行。该协议没有实现 MCP Apps 的整套消息格式。

| 方法 | 合约与用途 |
| --- | --- |
| `ready`、`onContext(fn)` | 首次获得 `protocol`、`theme`、`locale`、`width`、`canWrite`、可用工具绑定和输入输出 MIME。尺寸、主题和语言变动时接收新值。监听函数返回取消订阅函数。 |
| `render(blocks)` | 替换视图。允许 title、text、code、status、input、textarea、select、button、table、figure。文本按纯文本展示。重新渲染时应保留用户草稿与字段 ID。 |
| `onAction(fn)` | 真正点击按钮后收到 `{id,fields}`，包括当前视图的全部字段值。按钮和字段 ID 以英文字母开头，仅使用字母、数字、下划线或短横线，至多 64 字符。 |
| `markDraftChanged(action)` | v1 可选扩展。使用 `onAction` 收到的原始对象，向可信渲染器申请离开提醒。仅能置为有修改，不授予文件权限、发起保存或撤销提醒。 |
| `pick(kinds?)` | 由用户在独立客户端选择固定版本。只返回所选版本的 `id`、`artifact_id`、`kind`、`byte_size`、`sha256`。插件无法枚举项目。 |
| `read(version_id)` | 下载并校验当前挂载已获准的 UTF-8 文本，返回 `{version,text}`。图表通过读取 SVG 后使用 `figure.version_id` 展示，宿主仅缓存最近 8 份图像。 |
| `save({kind,text,base_id?,input_version_ids?})` | 预览原文和修改后请求确认。无基线时新建项目产物，有基线时用其作为期望头版本。引用和内容分开记录。 |
| `run({tool,version,environment,kind,input_version_ids,base_id?})` | 从 `context.tools` 选择完整绑定。确认后派发 Ferae 后台任务。输入顺序遵守该工具契约。 |
| `task(id)`、`cancel(id)` | 查询或请求取消本次挂载启动的任务。取消前需用户确认。 |
| `subscribe(id,signal?)` | 异步迭代任务快照，每 750 毫秒查询一次，仅在游标变化时交付。可能合并中间状态。AbortSignal 结束订阅，停止任务另调 `cancel`。 |

文件桥支持 csv、md、markdown、draft、txt、text、json、svg，须同时符合入口声明。读取和写入的每份文本上限 512 KiB，最多提供 64 个固定输入。若想读取运行结果，需在 `inputs` 也声明该 MIME。新授权请求需在最近一次真实按钮点击后的 120 秒内发起。选择、保存、执行、取消都由宿主独立确认。请串行调用。忙时返回 `busy`，拒绝返回 `user_denied`，越权返回 `version_denied`、`run_denied` 或 `tool_denied`。遇到 `version_conflict` 请保留草稿并让用户重新选择基线。保护范围、当前头与写权限在发布时再次检查。

## 草稿与消息限制

可信渲染器检测用户对 input 和 textarea 的修改。选择执行环境等 select 控件不会单独触发提示。宿主只接收是否存在未保存修改的信号，用户点击工作台按钮才将字段值交给 Worker。切换工作台、通过站内路由离开和关闭页面时，未保存的输入会触发确认。浏览器可能限制关闭页面时的提示。不会通过本地存储或服务端自动备份草稿。撤权、脚本异常及协议违规会直接关闭隔离环境。

对于引用、图表配置等没有直接改动文本框的操作，请先成功读取所选版本并核对变化，再调用 `markDraftChanged`，等待宿主接受后才修改工作台内部状态。以下片段假设界面已有替换图表按钮和一个已获授权的 `chart`。实际插件还需渲染新的视图。

```ts
ui.onAction(async action => {
  if (action.id !== 'replace' || !ui.markDraftChanged) return;
  try {
    const { version } = await ui.read((await ui.pick(['svg'])).id);
    if (chart?.id === version.id) return;
    await ui.markDraftChanged(action);
    chart = version;
  } catch {
    // 保留原有图表和草稿，提示用户重新操作。
  }
});
```

仅当前可写且可见的挂载接受此请求。必须传入最近一次真实点击的原始对象，副本或过期对象会得到 `gesture_required`。授权选择与读取期间仍计入 120 秒，超时或切换页面后需重新点击。只读挂载返回 `read_only`。标记成功会消耗这次点击。保存、运行及申请其他授权都需要新的点击。这次标记只在浏览器内部工作，仅向宿主传递是否存在修改，不附带图表 ID 或字段内容。

仅有文本编辑且保存内容与所改字段完全一致，或在原文后另起一行追加引用时，渲染器在宿主核验成功回执后清除提示。已主动标记的修改和计算表格等转换结果还需要用户在本次审阅中另行在宿主确认结果包含工作台中全部修改。拒绝、回执校验失败和提交后又有编辑均不会清除提示。即使插件自行撤销了非文字编辑或替换了草稿，提醒仍会保留，直到本次挂载结束或用户确认全部修改并成功保存。

从 `domain-sdk/platform` 导入 `frontendLimits` 可读取渲染器使用的 v1 限制。字节数按 UTF-8 计算。名称以 `Length` 结尾的上限按 UTF-16 代码单元计算，与 JavaScript 字符串的 `.length` 一致。

| 内容 | 上限 |
| --- | --- |
| 每个字段值或正文块 | 512 KiB |
| 表单全部字段值合计 | 1 MiB |
| 单条序列化 JSON 消息 | 3 MiB 加 16 KiB，计入字符转义及协议信封 |
| 每次渲染 | 100 个块、16 个字段，所有表格合计 3200 个单元格（`cells`，含每张表的表头） |
| 每张表 | 100 行数据（`tableRows`，不含表头）、32 列（`tableColumns`），每行列数须与表头一致 |
| 每个表头或数据单元格 | 长度 1024（`cellLength`） |
| 按钮和字段 | ID 最长 64（`idLength`），以英文字母开头，只含英文字母、数字、`_` 和 `-`，同次渲染中须唯一。标签长度 128（`labelLength`） |
| `input`、`textarea` | 占位文本长度 512（`placeholderLength`）。`textarea` 可见行数限制在 2 至 25 行（`textareaMinRows`、`textareaMaxRows`），省略或传入非整数时显示 6 行（`textareaDefaultRows`） |
| 每个 `select` | 128 个选项（`selectOptions`），每个选项的 `label` 和 `value` 长度各限 256（`optionLength`） |
| `figure` | 替代文本长度 256（`figureLabelLength`），每次挂载缓存 8 份 SVG（`cachedFigures`） |
| Worker 向渲染器发送消息 | 持续每秒 10 条和 4 MiB，突发最多 32 条和 16 MiB |

超限用户输入会留在编辑框中，并显示缩短内容的提示。来自包的超限消息、额外传输的端口或伪造的状态信号会终止会话。浏览器在派发消息前已处理结构化克隆，这些应用层限制无法保证浏览器进程的内存硬上限。

### 表格分页

单独渲染一张 32 列的表时，表头占 32 个单元格，还能显示 99 行数据，合计 `32 × (1 + 99) = 3200`。同页有多张表时，先从 `cells` 扣除其他表的表头和数据。下面的 Worker 把 200 行短文本分成 99、99、2 行三页。长文本还需核对每格长度和整条 JSON 消息的字节数。

```ts
import { connect, frontendLimits as limits } from '@ferae/client/platform';

const ui = connect();
ui.ready.then(() => {
  const headers = Array.from({ length: limits.tableColumns }, (_, i) => '列 ' + (i + 1));
  const rows = Array.from({ length: 200 }, (_, i) => headers.map(label => label + ' / 行 ' + (i + 1)));
  const pageSize = Math.min(limits.tableRows, Math.floor(limits.cells / headers.length) - 1);
  let start = 0;
  function showPage() {
    ui.render([
      { type: 'table', headers, rows: rows.slice(start, start + pageSize) },
      { type: 'button', id: 'prev', label: '上一页', disabled: start === 0 },
      { type: 'button', id: 'next', label: '下一页', disabled: start + pageSize >= rows.length },
    ]);
  }
  ui.onAction(({ id }) => {
    if (id === 'prev' && start > 0) start -= pageSize;
    if (id === 'next' && start + pageSize < rows.length) start += pageSize;
    showPage();
  });
  showPage();
});
```

## 授权和传输

正式 REST 入口均在 `/api/v1` 下，供受信宿主使用。严格校验安装 ID、包 ID、授权修订和脚本 SHA-256。更新或回滚后须重新复核资源与授权。

- `POST /plugin-packages` 上传包，`POST /plugins` 暂存安装。核对包内文件和摘要。管理员调用 `PUT /plugins/:id/grant`，CSV 示例的请求如下。将占位符替换成安装记录的当前数值版本和已审阅文件的 SHA-256。写作示例的 `tools` 为 `[]`。然后以最新 `version` 和 `catalog_digest` 调用 `POST /plugins/:id/enable`。
- `GET /projects/:projectId/plugins/:id/frontend` 返回通过校验的源码和能力。宿主在启动前再次计算 SHA-256。插件从未收到 Ferae 的 Cookie、访问令牌或数据库凭据。
- 同路径 `GET /status` 核对当前身份，`POST /invoke` 逐次验证项目、版本、授权和操作。保存与运行使用 `Idempotency-Key`。宿主在同一次挂载内对回执不明的相同请求复用该键。重新挂载前请先核对已发布结果。

```json
{
  "version": 1,
  "domain": true,
  "skills": [],
  "frontend": { "sha256": "<reviewed-ui-main-js-sha256>", "tools": ["plot_csv"] }
}
```

## 隔离边界与验证

受信渲染器位于仅有 `allow-scripts` 权限、使用不透明源的 iframe 中。宿主仅向该 iframe 传递一次专用 MessagePort。包代码只在单独的 Worker 中运行，无法直接控制窗口和导航。Worker 继承 iframe CSP，默认禁止外部资源和网络，图片与 Worker 仅允许本地 Blob。宿主只接受经过校验的消息及本次挂载授权的文件和任务 ID。严禁在插件输入口令、密钥或超出授权范围的资料。

协议违规、无响应或授权校验失败时关闭工作台。服务端逐次检查权限并在后台任务发布前检查授权。前端发起的工具任务在本进程停用插件时中止。执行器还在租约续期时复核项目写权限、插件版本和授权，长调用期间约每 500 ms 一次。已派发的任务由持久队列补送取消请求。断线的远端可能暂时继续计算，迟到输出不能绕过封存时的权限复核。

工作台载入时校验安装 ID、包 ID、入口摘要和授权修订。客户端应在切回工作台或手动刷新时重读列表，核对升级、停用和回退。旧版本即使再次启用，也需要重新明确选择。客户端应按需加载插件列表。

原有的 `GET /projects/{projectId}/plugins/{id}/frontend/status` 仍精确返回四个身份字段，旧宿主可以原样构造授权请求。新宿主获取 `/frontend` 时读取 `can_write`，之后用 `/frontend/status?access=1` 再次核对当前写权限。`can_write` 不属于身份字段，请勿传入 `/invoke`。旧服务器没有该字段时，界面保留现有项目权限信息。每次写操作都要由服务端按当前权限独立检查。

项目编辑权发生变化时，宿主关闭原工作台并丢弃待确认的交互。接入应用应响应 `onAccessChange`，重新取得项目权限。成功的只读调用只能说明当前请求获准，不能持续推迟写权限复核。标签页正常调度时，即使持续调用工具，下一次检查也会安排在上次状态核实后三秒以内。接口延迟和浏览器后台节流会影响界面关闭时间。

浏览器在聚焦、可见性改变和约每 1.5 秒复核安装状态。成功的 `/invoke` 已完成授权检查，可替代同一时段内一次后台复核，间隔从请求发出时计算。页面隐藏会使此前的点击标记失效。关闭时终止 Worker 和消息端口。切换项目或插件后旧授权集合失效。浏览器限制后台计时器时，撤权后界面移除可能延迟。只有显式保存的版本能恢复。浏览器隔离无法保证恶意计算的内存与 CPU 硬配额，也无法抹去之前已向用户展示的资料。

独立安全测试运行 `node --test tests/domain/platform-isolation.mjs`。它在真实 Chromium 中执行生产桥，身份、状态、保存回执和故意损坏的文件读取接口使用测试响应。测试覆盖 Worker 直连主站及外部地址、WebSocket、Cache Storage 和 IndexedDB 的访问限制，也检查摘要不匹配、消息洪泛、超限表单、只读和过期点击、重复标记、错误与迟到回执。独立站点联调请按[平台专项验收](architecture/platform-validation.md)准备临时数据库、Chromium、两个 SDK 和 Vue 示例。使用以下命令运行真实 API 验收，检查启用、权限切换、停用、CSV、报告、Vue 及情景分析。

```sh
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx --test tests/v2/platform-extension-browser.mjs
```
