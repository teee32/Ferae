# 用现有项目做一次悬臂梁有限元计算

这个应用展示如何把一个固定程序、可信校验和文件版本接到已有项目。使用者可以在「项目交接 → 梁计算」选择材料、试验质量和尺寸。默认不启用梁计算。已保存的文件、来源和旧报告始终按当前项目权限读取。

## 五分钟体验

开发自己的前端时，可以从[独立宽度对比页面](../examples/beam-study/web/README.md)开始。它可在开发服务器直接打开，也能编译为同源静态文件。

只想尝试一个无数据库的程序时，在根目录使用 Python 3 标准库即可。结果是未发布的 JSON，**这条本地命令没有项目权限、审批或限值检查**。

```sh
printf '%s\n' '{"material":"6061-T6","length_mm":500,"width_mm":40,"height_mm":50,"payload":{"value":5,"unit":"kg"}}' |
  python3 -I -S server/engineering/beam.py
```

命令行和项目服务接受同样的梁尺寸和试验质量。长、宽、高各为 1–20000 mm，长度至少为高度的十倍。试验质量为 0.001–10000 kg。只填写示例中的字段，模型最大 4096 字节。施加力、承载要求等其他物理量不能直接写进这个质量字段。

在仓库根目录运行 `python3 -I -S tests/domain/check_beam.py -v` 可复核 11 个算例和 14 组无效输入。测试用 N、mm、kg 直接计算有理数参考值，逐点比较位移，再用位移差分核算固定端剪力、力矩、斜率和自由端力矩。求解器内部用 SI 单位。两个程序都只依赖 Python 3 标准库。

需要版本、权限、撤销、任务或报告时，使用 V2 服务。首次开发可按[空库启动步骤](agent-capabilities-v2.md#从空库启动-ferae)配置数据库与登录。开发环境在后端终端执行 `VIBE_BEAM_ENABLED=true npm run dev:server`，另一个终端执行 `npm run dev:web -- --host localhost --port 5173 --strictPort`。本机执行器只在 `/usr/bin:/bin` 中查找 `python3`，请用 `PATH=/usr/bin:/bin python3 --version` 在实际运行环境确认。无需 LLM、MCP、额外数据库或可视化编辑器。`plot_csv` 仍由项目交接提供。

默认 `RUN_WORKER=true`，同一服务提供目录、任务提交和执行。多副本部署时，在所有 API 和工作者进程设置 `VIBE_BEAM_ENABLED=true`，注册同一版本的梁验证器。默认入口的 `RUN_WORKER=false` 副本会校验手动提交的结果，但没有执行器目录。请把工具查询、运行申请和依赖这些工具的工作流提交路由到安装了相应执行器且启用工作者的实例。

按[部署手册](deployment.md)使用 Compose 时，在部署配置里设置 `VIBE_BEAM_ENABLED=true`，然后按原部署流程重新构建并更新 `app`。该参数同时控制镜像中的 Python 3 安装和进程中的执行器注册。默认镜像省略解释器。把 `beam-analysis` 加入 `VIBE_DISABLED_DOMAIN_PACKAGES` 可停用工具，已封存的历史版本仍可按权限访问。

要在全新测试环境里验证整条路径，可用仓库的测试数据库。该命令使用 Node 24、Docker 与空闲端口，应用直接调用随机回环端口上的真实服务。只在独立测试检出执行。

```sh
npm ci
export COMPOSE_PROJECT_NAME=beam-example VIBE_TEST_DB_PORT=47811 VIBE_TEST_APP_PORT=47812
node scripts/test-v2-db.mjs
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx --test tests/domain/engineering.test.ts
node scripts/test-v2-db.mjs --down
```

## 两个方案和一个只改报告的操作

同源已登录的前端可以直接使用下列代码。`project_id` 是当前 Reading 项目的 UUID。保留 `report.id` 后，即使项目头已改变，仍可精确打开之前的版本。

```ts
import { connectReading } from './domain-sdk/reading.js'
import {
  analyzeBeam, sampleBeam, openBeamStudy, regenerateBeamReport,
} from './domain-sdk/engineering.js'

const client = connectReading({ project_id })
const a = await analyzeBeam(client, sampleBeam)
const b = await analyzeBeam(client, { ...sampleBeam, width_mm: 44 }, { previous: a })
const c = await regenerateBeamReport(client, b)
const original = await openBeamStudy(client, a.report.id)
const bytes = await client.download(c.report.id)
```

[独立 TypeScript 客户端](../examples/beam-study/run.ts) 从可信终端连接同一服务。通过受保护的进程环境提供 `VIBE_ORIGIN`（精确的 HTTPS 源或回环 HTTP 源）、`VIBE_PROJECT` 及当前用户的 `VIBE_SESSION`。代理层不同源时另设可信的 `VIBE_PUBLIC_ORIGIN`。不要把登录 Cookie 交给外部 Agent。受限客户端使用[外部授权](external-agents.md)。

```sh
node --import tsx examples/beam-study/run.ts
VIBE_WIDTH_MM=42 node --import tsx examples/beam-study/run.ts
VIBE_REPORT=指定的报告版本UUID node --import tsx examples/beam-study/run.ts
VIBE_MODEL_VERSION=指定的模型版本UUID node --import tsx examples/beam-study/run.ts
```

- 初次计算按顺序保存 `beam-model`、`beam-result`、CSV、SVG、Markdown。每份报告含四个固定输入版本和 SHA-256。重算使用每个文件自己的预期头，冲突返回 `version_conflict`。每步独立持久化，失败前的已封存输入和中间结果仍可查看。缺少最终报告时不能视为整套方案已通过。
- 可在「历史模型与报告」旁点击「更早的报告」翻页。在「项目产物」打开对应版本，沿「查看上一版本」或「引用的输入版本」选择历史模型或报告，点击「在梁计算中选择此版本」后「读取所选版本」。选择本身不会运行程序。
- 指定 `{ version_id }` 会读取该模型的原字节，建立独立的结果链。不会把当前头替换成历史输入。只重生成报告时只提交一个新任务，复核先前计算、CSV、图表与现行限制。旧检查记录保持原样。
- 客户端可传 `{ key, signal, detach, onProgress }`。用同一请求键重连原操作，改变输入后应使用新键。切换同一交接页的标签时计算会继续。离开交接页时中止 `detach`，停止观察与后续步骤，已经提交的任务仍在服务器上执行，可在任务页查看。只有主动点击「取消分析」中止 `signal` 时才请求取消当前未完成的运行。
- 若某步要求审批，SDK 抛出 `BeamApprovalRequired`，`error.operation` 是待审查的完整目标。调用 `client.approvals.request(error.operation)`，由有权人员审阅。批准后用原 `key` 重试，保留此前各步的批准 ID 并设置 `approvals[error.operation.kind]`。界面可检查真实输入并明确批准本步一次，或等项目负责人审批。归档、撤权、过期、输入改变及额度用尽都会使不适用的批准失效。

### 一次核对多组宽度

项目管理者在「梁计算」中选定材料、长度、高度和试验质量，点「比较多组宽度」。若已固定历史模型，先点「复制参数并编辑」。输入 2 至 5 个不同宽度，例如 40、41、42、43、44 mm。点「保存模型并提交申请」后，每组都有独立的模型版本和待审记录。此时还没有求解任务。

下载并核对每组模型，填写本批许可依据，再点「批准并求解」。同一批只批准列出的输入，每份限用一次，15 分钟内有效。若任一项要求逐次人工审批，整批都不会获批。可在「找回审批中的分析」中逐一核对申请。选中「仅求解这一组」，可单独继续尚未使用的授权或审批一份待审申请。未勾选时沿用单组分析，会继续制表、绘图和生成报告。

本批按顺序执行 `beam.solve`，每组只生成一份 `beam-result`。比较表列出质量、端部挠度、根部应力和结果版本。点版本可查看计算结果和固定输入。每个结果发布前仍须满足当时有效的全部刚性约束。遇到错误停止后续提交，已经保存的版本可以在「项目产物」中打开。单独完成求解不能视为已发布报告。

「停止本批」会请求取消当前未完成的求解，并停止后续提交。离开项目交接页只停止观察和后续提交。若准备期间中断，已保存的模型和已发出的申请仍然保留。中断后请先核对「后台任务」和「项目知识 → 操作审批」。未使用的许可可单独撤销，页面不会自动补交任务。

在同源页面复用上面的 `client` 和 `sampleBeam`。从当前登录会话取得 `userId`。仅在用户核对 `rows` 中的参数、版本和执行范围并填写理由后，才从确认按钮调用 `approveWidths`。

```ts
import { requestBeamWidths, solveBeamApproval } from './domain-sdk/engineering.js'

const rows = await requestBeamWidths(client, userId, sampleBeam, [40, 42, 44])
const stop = new AbortController()
async function approveWidths(reason: string) {
  stop.signal.throwIfAborted()
  await client.approvals.approveBatch({
    ids: rows.map(row => row.request.id), reason,
    expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
  })
  for (const row of rows) {
    const { metrics, result } = await solveBeamApproval(client, row.request, { signal: stop.signal })
    console.log(row.parameters.width_mm, metrics, result.id)
  }
}
```

### 切换项目页面或刷新后继续审批

1. 在「项目交接 → 梁计算」点「申请执行本步」。可以留在本页等待，也可以到「项目知识 → 操作审批」核对输入、填写理由并审批。
2. 返回「梁计算」后点「找回审批中的分析」，按日期和申请编号找到本人的记录，点「核对申请」。审批列表可以翻页。查看申请不会消耗执行许可。
3. 核对程序、运行环境、固定输入和写入目标。未批准时可等负责人审批，有权审批的用户也可以直接批准一次。已批准时点「检查许可并继续」。服务端在提交、派发和保存时继续检查当前权限与约束。

恢复依据是服务器的项目审批记录。浏览器不持久化许可、凭据或文件内容。求解步骤读取原模型，CSV 步骤沿用已有求解结果，绘图步骤沿 CSV 反查模型和结果，报告步骤直接使用原来的模型、结果、CSV、图表四个版本。程序版本和来源链必须匹配。恢复点保留申请中的目标和预期版本，后续步骤若没有已确定的写入目标，会另存新产物。遇到新的审批要求时须再申请。

外部客户端和其他成员的许可不能在此接续。失效或已使用的许可不会发起新的运行。已经提交的任务请从「后台任务」或「历史模型与报告」查看。尚未提交申请就关闭页面的表单没有服务器记录可供找回。

在 TypeScript 中可用现有 Reading 客户端重新打开并核对指定申请。以下代码放在已登录的同源项目页面中，`userId` 从当前会话 `/auth/me` 读取，`id` 由用户明确选定。只有用户确认本次操作后才调用恢复函数。

```ts
import { inspectBeamApproval, isBeamRequest, resumeBeamApproval } from './domain-sdk/engineering.js'

const { items } = await client.approvals.list({ id })
const row = items.find(entry => entry.id === id)
if (row && isBeamRequest(row, project_id, userId)) {
  const { request } = await inspectBeamApproval(client, row)
  if (request.status === 'approved' && window.confirm(JSON.stringify(request.operation, null, 2))) {
    const study = await resumeBeamApproval(client, request)
    console.log(study.report.id)
  }
}
```

界面对照本次与上次的材料、几何尺寸和试验质量，并用两次计算的原始数值计算结果的相对变化。输入发生变化、尚未得到新结果时，会提示下方仍显示上次完成的方案。只重建报告时继续使用原方案保存的输入。

## 算例、限值与适用范围

[求解器](../server/engineering/beam.py) 将长为 L 的矩形等截面悬臂梁离散为 16 个双节点 Euler–Bernoulli 梁单元。每个节点有挠度、转角两个自由度。组装 34 × 34 刚度矩阵，固定左端两个自由度，用带部分主元选择的消元法求解其余 32 个自由度，并计算根部反力矩。输出端部位移、根部弯曲正应力幅值及全部 17 个节点的位移。

[独立的 TypeScript 检查](../server/engineering/beam.ts) 对照 `I = b h³/12`、`w(x) = F x² (3L − x) / (6 E I)`、`σ = F L h / (2 I)` 和 `m = ρ L b h`。内部为 SI，位移按向下为正。校验每个样点的横坐标、挠度、总质量和根部应力。数值复核容差为 `1e-10 + 1e-7 × |参考值|`。限值比较使用独立计算的量，不使用容差放宽界限。原始数值和展示用的舍入值分开处理。

下表取 L = 500 mm，h = 50 mm，6061-T6，E = 68.9 GPa，ρ = 2700 kg/m³。5 kg 是自由端施加的**试验质量**，按 9.80665 m/s² 换算为 49.03325 N。指定「梁质量上限 3 kg」并确认生效后再比较。

| 宽度 | 梁质量 | 端部挠度约值 | 处理 |
| --- | ---: | ---: | --- |
| 40 mm | 2.700 kg | 0.07116582 mm | 通过，根部应力约 1.4709975 MPa |
| 44 mm | 2.970 kg | 0.06469620 mm | 通过，保留 40 mm 的全部版本 |
| 46 mm | 3.105 kg | 0.06188332 mm | 超过批准的质量限值，阻止结果发布 |

另一个项目单独检验质量边界。500 × 100 × 50 mm 的 6061-T6 矩形梁理论质量恰为 6750 g，上限为 6750 g 时通过，改为 6749 g 后拒绝新结果。Python 用分数计算体积，服务端验证器将毫米尺寸、密度与单位系数按十进制相乘后直接与约束比较。展示值的舍入与数值解的容许误差不参与这项判定。

若项目只接受 6061-T6，另在 `beam-result` 作用域给第 0 个输入的 `material` 增加枚举限制。可选 S235 使用例值 E = 210 GPa、ρ = 7850 kg/m³。几何、材料常数均为演示数据。忽略自重、剪切变形、非线性、局部应力、塑性及失稳，长高比至少 10。挠度较大时应核对小挠度假设。**一次试验荷载不能证明最低承载能力**。没有单元收敛研究、规范验算、疲劳寿命或实际安全认证结论。

长高比按输入的十进制值比较。跨度 271.7 mm、高度 27.17 mm 恰好等于 10，可以计算。梁挠度图显示两端和中间三个位置，横轴用毫米，节点的原始数值保存在 CSV。旧图表可能将刻度截到六个字符，重生成报告时会用原绘图算法核对旧图字节、来源版本和运行标识，并提示以 CSV 为准。重新绘图会生成新版本，保留原图。

## 让 Agent 组织计算

可以把 `analyzeBeam` 包在应用自己的工具处理函数里，用户先选择一个不可变版本，模型只选择是否请求分析。下列函数只暴露一个由宿主确定的操作，不让模型提供令牌、命令或文件路径。

```ts
import { openBeamModel, beamTool } from './domain-sdk/engineering.js'
const { model } = await openBeamModel(client, selectedVersion)
const request = { kind: 'beam-result', input_version_ids: [model.id] }
const submitSelected = (key: string) => client.run(beamTool, request, key)
```

[可运行的 Agent 示例](../examples/beam-study/agent.ts)使用现有 `drive` 和 `invoke`。在可信终端配置上文的项目会话和 `VIBE_MODEL_VERSION`，后者取用户明确选中的 `beam-model` 版本。设置 `WORKBENCH_MODEL_URL` 与 `WORKBENCH_MODEL`，指向支持 Chat Completions 工具调用的服务。密钥仅由受信进程提供。运行

```sh
node --import tsx examples/beam-study/agent.ts
```

程序只把固定任务描述和一个无参数工具交给模型。模型最多请求一次分析，返回其他工具、尝试传入新版本、批量调用或只给自然语言结论都会停止。宿主按用户所选版本依次完成有限元求解、CSV、图表和报告。返回值取自服务验证并封存的版本。重新连接时同一次操作使用首次打印的 `VIBE_REQUEST_KEY`。审批未完成时由宿主处理 `BeamApprovalRequired`，不要把批准凭据传给模型。直接运行的确定性示例不需要这些模型配置。

需要外部客户端独立组织计算时，签发 `run.submit`、`run.read`、`file.read`，工具只选 `beam.solve / 1 / local`，输入只选这个模型版本，输出只选 `beam-result`。可以另勾选 `approval.request`。每次调用仍受项目刚性约束。使用[真实 Linux 与 SSH 的 Agent 客户端](agent-linux.md)时切换为该工作区准确的工具三元组。需要流程图时将一个「产物版本」连到「执行程序」，指定同一个工具、绑定和输出类型。项目服务不会把新输出自动加入受限客户端的输入白名单。
