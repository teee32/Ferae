# Ferae Agent Workbench 开发指南

Workbench 是独立的 HTTP 服务，使用专用工作区、Bearer 和 SQLite。接口版本为 `/api/v1`。下面的 CLI 示例保存两版 Markdown，要求工具基于第二版生成候选，再拒绝两份建议并下载原稿。服务不挂载产品界面。

## 只启动工作台

需要 Node 24。独立进程会调用共享编辑保护模块，用到仓库根目录的 `jsonc-parser`、`remark-parse` 和 `unified`。在仓库根目录安装并启动，无须初始化 Ferae、PostgreSQL、SSH 或模型。

```sh
npm ci
npm run workbench
# 在另一终端调用真实 HTTP 接口，创建一个独立演示工作区
node workbench/smoke.mjs
```

也可以从仓库根目录运行 `npm ci --prefix server/workbench && npm start --prefix server/workbench`，仍须保留根依赖。API 默认监听 `http://127.0.0.1:4370/api/v1`。服务终端只提示私有令牌文件路径，默认是 `work/agent-workbench/access.key`。本地 CLI 自动读取。不要将令牌放入 URL、日志、配置清单或前端构建变量。须保护整个数据目录，包括 SQLite 文件。单实例、小团队开发时按工作区授权，成员能读取该空间的任务和历史。

| 可选环境变量 | 使用方式 |
| --- | --- |
| `WORKBENCH_HOME`、`WORKBENCH_PORT` | 使用专属绝对目录、修改环回监听端口。CLI 也读取它们。 |
| `WORKBENCH_ACCOUNTS` | 服务端私有 JSON 文件路径，权限 0600。键为账户 ID，值为互不相同的随机令牌，建议至少 32 个随机字节转为 base64url。CLI 可通过 `WORKBENCH_TOKEN` 在进程内提供自己的令牌。 |
| `WORKBENCH_EXTENSIONS` | 逗号分隔的启用列表，如 `writing,context`。默认包含 circuits、writing、environment、syntax、context。重启时移除扩展，历史文件仍可读。 |
| `WORKBENCH_MODEL_URL`、`WORKBENCH_MODEL`、`WORKBENCH_MODEL_KEY` | 管理员配置 OpenAI Chat Completions 兼容服务根地址（含 /v1）、模型名与可选服务密钥。仅允许 HTTPS 或本机 HTTP。独立服务使用部署级模型授权，空间内的用户能消耗这份额度。 |

不配置模型时，电路规格由单位解析器处理。支持一阶 RC 低通与 Hz、kHz、MHz，可指定 pF、nF、μF。写作扩展提供明确标记的离线结构练习。配置模型后，人物卡可生成待审章节，续写会两次提交作者要求、正文和可选人物卡。手稿和人物卡必须是 UTF-8 编码。模型只提供新增段落，由工具把原文字节对应的文本放在开头。两版相同、完整回显长原文或连续重复多行等明显异常会使任务失败，保留手稿。文字质量仍由作者判断。通用 `agent` 模板需要模型支持工具调用。

## 如何接入自己的工具

可运行的最小例子在 [syntax.ts](../server/workbench/examples/syntax.ts)。它使用 Node 自带的解析器检查 main.mjs，产出 syntax.json，不执行上传的模块。可按下文的版本协议导入 main.mjs 并提交检查。下面是新增一个类似领域的实际改动。

1. 在 `server/workbench/extensions/<domain>.ts` 导出 [Extension](../server/workbench/sdk.ts)。设置唯一 id、version、formats，声明输入与输出的逻辑文件名及媒体类型。校验器同时检查人工保存和工具发布。升级语义时递增 version，旧断点不会静默切换实现。
2. 用 `tool({name,description,schema,reads,writes,run})` 创建工具。schema 使用严格 Zod 对象。只从 ctx.read 读取已固定的输入，返回 summary、validation、files。可用 observation 将计算结果交给下一次模型调用，该字段不写事件日志。外部程序要加入 requires，用 ctx.execute 传固定 program、argv、输入字节和输出文件名。仅需要纯文本处理时可以完全不调用环境。
3. 用 `sequence('check','示例目标','my_tool')` 声明顺序模板。要根据真实结果分支时，实现 decide，检查 steps 的最后一项，再返回 `{tool,args}` 或 `{done}`。需要人选择时返回 human 且每个文件设置 proposal。若有多个候选，用户一次选一份或全部拒绝。
4. 在 `server/workbench/registry.ts` 加入扩展，或由自己的服务在 createWorkbench 时传入 extensions。添加 `tests/workbench/<domain>.test.ts`。无需改 Engine、数据库或 Ferae 项目路由。若新增系统程序，还要在目标执行器注册可信程序映射。本机执行器没有沙箱，拒绝把任意用户命令、模型参数或不受信插件直接交给操作系统。
5. 在独立客户端提供专用视图，按 `GET /api/v1/extensions` 的 formats 选择预览器，按 `GET /api/v1/catalog` 的实时结果显示可运行工具。登记清单也包括当前机器缺依赖的扩展。

## 如何换前端，让 Agent 读取刚刚保存的版本

参考 [纯 HTTP 客户端](../workbench/smoke.mjs)、[测试页](../tests/workbench/fixtures/client/app.js)和[生成类型](../workbench/api.d.ts)。请求统一添加 `Authorization: Bearer <token>`。自建网页建议同源代理 /api/v1，避免向其他站点开放含凭据的跨域请求。只需 CLI 时用下面的脚本，需 jq。工作台已启动，脚本不修改原工作区。

```sh
set -eu
workbench_api() { node workbench/cli.mjs "$@"; }
workbench_api /catalog | jq '.templates'
space=$(workbench_api /workspaces '{"title":"写作验收"}' | jq -r .id)
root="/workspaces/$space"
session=$(workbench_api "$root/sessions" '{"title":"第一章"}' | jq -r .id)
original=$(workbench_api "$root/versions" '{"name":"chapter.md","media":"text/markdown","base":null,"content":"我走了。"}' | jq -r .id)
edited=$(jq -nc --arg base "$original" '{name:"chapter.md",media:"text/markdown",base:$base,content:"我留下，等潮水退去。"}' | workbench_api "$root/versions" - | jq -r .id)
job=$(jq -nc --arg session "$session" --arg edit "$edited" '{session:$session,goal:"基于末句试写两个收尾",template:"outline",tools:["outline_endings"],inputs:[$edit]}' | workbench_api "$root/tasks" - | jq -r .id)
workbench_api "$root/tasks/$job/events?after=0"
result=$(workbench_api "$root/tasks/$job")
echo "$result" | jq -e --arg v "$edited" '.steps[0].inputs == [$v] and .status == "waiting"'
candidate=$(echo "$result" | jq -r '.steps[0].outputs[0]')
workbench_api "$root/versions/$edited/diff/$candidate"
workbench_api "$root/tasks/$job/review" '{"choice":null}'
workbench_api "$root/versions/$edited/content" > "chapter-$edited.md"
```

保存返回的 `id` 是新版本。把这个值放进 inputs，不能用会话摘要、旧的 head 或最近一次模型输出替代。客户端可从 `GET /workspaces/{space}` 获取 heads、revisions、sessions 与 tasks。用 `POST .../tasks/{task}/continue` 传完整新请求，在原会话创建带父任务的新任务。如要换会话，在同一工作区新建 session，再以所选版本创建任务。模型不会自动收到另一个会话的聊天记录。

任务 inputs 固定用户选定的版本。tool_started 的 inputs 表示工具获准访问的附件。每个步骤首次读取某一版本时发出 input_read 事件，只含 tool 和 version。步骤的 inputs 与产物的 sources 按实际读取顺序记录，未打开的附件不列入。

使用外部执行环境的任务先记录 `execution_started`，其中的 `detail.run` 供后续事件关联。只有收到 `execution_submitted` 时执行环境才已确认该 ID，适合查询状态。提交期间取消的任务可能只记录请求和取消。此时执行环境迟到的确认仍会触发取消，不能发布结果。独立宿主的 Web 前端和读取事件的 SDK 客户端应忽略未识别的事件种类。

用上述工作区、会话和 `workbench_api` 运行内置语法检查即可观察这一顺序。示例文件只做语法检查。

```sh
source_id=$(workbench_api "$root/versions" '{"name":"main.mjs","media":"text/javascript","base":null,"content":"export const value = 1"}' | jq -r .id)
run_id=$(jq -nc --arg session "$session" --arg source "$source_id" '{session:$session,goal:"检查 JavaScript 语法",template:"syntax",tools:["check_javascript"],inputs:[$source]}' | workbench_api "$root/tasks" - | jq -r .id)
workbench_api "$root/tasks/$run_id/events?after=0"
```

成功提交时的两个事件共享同一个运行 ID。节选如下。

```text
data: {"seq":5,"kind":"execution_started","time":1760000000000,"detail":{"environment":"local","run":"<run UUID>","program":"node"}}

data: {"seq":6,"kind":"execution_submitted","time":1760000000001,"detail":{"environment":"local","run":"<run UUID>","program":"node"}}
```

SSE 逐行发送 UTF-8 文本。下例的序号和 UUID 为示意，实际响应的 data 为 JSON。遇到断线带上 `Last-Event-ID` 或 `?after=`，再取任务快照。等待人工选择或到达终态后流关闭。

```text
id: 17
data: {"seq":17,"kind":"step","time":1760000000000,"detail":{"tool":"outline_endings","inputs":["<edited>"],"outputs":["<a>","<b>"],"validation":"human"}}

id: 18
data: {"seq":18,"kind":"waiting","time":1760000000001,"detail":{}}

```

| 操作 | 行为 |
| --- | --- |
| 人工采纳 | review 传 `{"choice":"<候选版本 UUID>"}`，返回新 accepted 版本。若正文已变化，409 version_conflict，读取新版后重新提议。 |
| 编辑保护 | 工作区所有者根据当前版本选择整份文件、唯一段落、章节或 JSON 字段。大于 2 MiB 或二进制文件只能整份保护。手动保存仍可用。 |
| 受保护的提案 | 工具写入和采纳都检查最新规则，命中时返回 409 edit_blocked，头版本不变。可独立拆分的提案可选择不冲突的段落。候选原件须经过 review，直接 restore 返回 409 review_required。详见[工作台契约](../workbench/openapi.json)。 |
| 只重算一部分 | simulate 只读取指定的 circuit.json。retune 先重选电阻再把新的 JSON 版本交给模拟器。旧版仿真结果可在版本历史查看。 |
| 从旧版本继续 | 只读计算直接传旧版本。要让旧稿替换当前正文，先 restore 并传当前 base，再用返回的 id。恢复也创建新版。 |
| 差异与导出 | 版本内容响应为附件，字节不经重编码。文本和 JSON 提供有时间上限的行差异，过大或二进制文件返回哈希及 lines=null。单文件最多 8 MiB，二进制提交用标准 base64 和 encoding=base64。 |
| 暂停与取消 | 等待选择为 waiting。取消用 POST .../cancel 加空对象。迟到结果不能发布。到期租约会变为 interrupted，不自动重复外部调用。 |
| 断点恢复 | 原作者 POST .../resume 传 `{"confirmRetry":true}`，确认未完成步骤可能重复。重用已完成步骤和输入输出，校验版本、扩展和工具定义；计划变化时返回 plan_changed。开放式 agent 任务用 continue 明确提供新上下文。 |
| 工具与预算 | 仅授权 tools 列表中的工具，模型执行时再校验参数。budget 的 calls、models、seconds 默认 8、4、90。墙钟时间按尝试计算。任务的 succeeded 表示执行结束，是否达标看各步 validation。 |
| 缺失与撤权 | 扩展停用返回 409 extension_unavailable；工具未授权为 403 tool_denied。缺少程序会被目录过滤，执行时缺失记为 program_unavailable。撤权使旧任务、版本链接和新会话请求返回 404。 |

## 验证、复现和领域边界

- 电路示例先生成 1 kHz 设计，保存 22 nF。仅仿真可查看偏差，再重选电阻。网表只由有限数值生成。ngspice 在目标上下各扫两十倍频程，测量 -3.0103 dB 两侧采样点并在对数频率轴插值。相对偏差 ≤1% 为 passed。扫描不完整、频率不符或无交点时失败，不发布测量报告。可导出网表、401 点 CSV、双曲线 SVG 与测量 JSON。没有 ngspice 时仍可编辑参数。
- 写作的 human 需要人作决定。pending 表示尚未验证。脚本语法通过只证明 Node 能解析，不能证明程序行为正确。工具抛错时不会发布半套文件。
- 在测试页验证环境时可以从模板开始，用「加上 JupyterLab、ngspice 和绘图工具」追加建议，比较后采纳，修改 JSON 并保存。执行验证会在选中环境运行固定的版本检查和实际绘图。全部通过时下载 environment.lock.json，到另一工作区用「导入清单」保存并重新执行。缺少工具或版本不符会标出失败。清单只描述意图和验证，不包含任意安装命令。实际安装由管理员或 Linux 服务审核执行。
- 独立宿主支持单层逻辑文件名、Markdown、JSON 和任意二进制字节。Notebook、STEP 和网格可存取。CAD/有限元、KiCad、Lean、双链笔记、统计 Notebook、结构视图与 GIS 仍需各自的扩展、验证器和预览器。这些方向仅为扩展建议。
- Ferae 项目服务使用 PostgreSQL 和项目会话。研究任务经 `server/research/task.ts` 复用执行循环并保留 TaskLedger 预算、租约、密钥授权、工具网关和证据发布。`server/research/workbench-adapter.ts` 在项目权限与原文锁下核验引文。独立 Workbench 有自己的工作区、版本、历史和访问控制。跨宿主移动内容须在两端分别授权并显式导出、导入。

## 集成边界

- 单独进程的 `GET /api/v1/openapi.json` 与 `workbench/{openapi.json,api.d.ts}` 由 `npm run workbench:api` 生成。Ferae 项目的 OpenAPI 单独生成。集成挂载时保留产品路由，避免直接合并两个根路径。
- 示例服务由 Store 创建 workspace UUID，等价于该宿主的项目。已有项目宿主可传入自己的项目 UUID。Engine 创建 task UUID，作为运行 ID。Workspace.write 首次按项目和文件名分配 artifactId，每次保存分配版本 id。传播引用时传项目、artifactId 和版本 id。不要解析文件路径或仅传文件名。输入版本按所属工作区校验。另一个宿主不能直接用独立服务的令牌读取 Ferae 项目。跨宿主接入时请分别使用各自的项目、运行和版本标识，勿双写不同账本。
- `POST /api/v1/workspaces/{space}/versions` 中 base 必填，新文件使用 null。旧版读取走 `GET .../versions/{id}/content`。旧版恢复用 `POST .../versions/{id}/restore` 传当前 base。发生竞态返回 409 version_conflict。
- `GET /api/v1/catalog` 发现模板、工具和环境。任务必须传 session、goal、template、tools 和选定的 inputs 版本数组。取消用 POST .../tasks/{id}/cancel。events 用 SSE，断线以 Last-Event-ID 或 after 续读。禁用扩展后重跑返回 409 extension_unavailable。删除授权后旧链接返回 404。运行时工具缺失会留下失败状态。配置 WORKBENCH_ACCOUNTS 指向权限为 0600 的 JSON 文件，键为账户 ID，值为各自独立随机令牌。工作区所有者通过 POST .../access 传 actor 和 allow 控制编辑者权限。
- 服务端组合入口为 server/workbench/registry.ts。Environment 契约在 server/workbench/environment.ts，共用验收函数为 tests/workbench/environment-contract.ts。远端传入已授权的 Environment 和环境 ID。当前本机运行支持已注册的可信工具，不能用作不受信的代码沙箱。

## Linux 执行契约

`server/workbench/linux.ts` 的 LinuxEnvironment 使用[项目执行 API](openapi.json)。构造参数依次为项目 UUID、带当前用户授权的请求函数和由环境 UUID 索引的已应用清单。请求函数接收站内路径和可选 POST 对象，返回 Fetch Response。每次都走对方的项目和所有者检查。每个用户、项目独立构造适配器，切勿跨租户共享请求函数。能力来自环境列表、主机目录与固定清单的交集，提交时对方再次核对整个清单。每次外部调用使用独立 UUID，记录在步骤 runs 中。传输使用固定 Python 启动器、argv 和数据文件，编码后超过 800000 字节的输入提前拒绝。支持私有下载，不自动发布项目副本。环境创建、安装、SSH 密钥、主机指纹、Jupyter 会话和回收归执行服务管理。

每次派发都用新的运行 UUID。执行端应允许对同一 ID 重复取消。若取消时还没收到提交回执，工作台会先尝试取消，并在成功回执迟到时再次取消。已明确拒绝的冲突提交不会取消原任务。网络中断或权限撤销可能让远端无法立即停止，工作台会拦截迟到的发布。SSE 的 `execution_started` 表示已发起提交，`execution_submitted` 表示执行端已接收，`execution_finished` 表示已拿到输出。这三个事件以 `detail.run` 关联。执行端确认接收后再用此 ID 查询。

使用独立的临时数据库和测试镜像运行以下测试。Docker 仅用作隔离的测试宿主，容器内的执行服务使用普通 scientist 账号和 workspace 模式，没有 Docker socket、sudo、KVM 或网络。此测试不证明远程 SSH 连通。

```sh
npm ci
node scripts/test-database.mjs
export FERAE_TEST_WORKBENCH_IMAGE="workbench-contract:$(id -u)-$$"
docker build -t "$FERAE_TEST_WORKBENCH_IMAGE" tests/workbench
node --env-file=work/database-tests/.env --import tsx --test tests/workbench/linux.integration.ts
# 仅清理由上面的命令创建、已独占的临时测试库
node scripts/test-database.mjs --down
```

执行服务另有 `execution/check-workbench.mjs`。使用具备 Node 的专用测试主机和临时环境，在已配置执行服务的机器上运行 `FERAE_EXECUTION_SOCKET=/path/to/test.sock node --import tsx execution/check-workbench.mjs "$TEST_OWNER_UUID" "$TEST_TARGET" workspace`。脚本使用当前目标上的新随机环境，测试结束时删除该环境。

上面的 linux.integration.ts 测试从空 PostgreSQL schema 开始，启动真实执行服务，经 Fastify 会话创建并配置环境，执行共享的幂等、冲突、取消、二进制取回契约，读取 22 nF 电路，重选电阻、运行 ngspice、核验数据，再注销授权并确认无法下载。

同进程可显式注入 `readingEnvironment(user, projectId, selected)`，每次调用重新检查项目和环境所有者并查询实际程序。独立进程可使用 HTTP 适配器。`tests/workbench/linux.integration.ts` 同时检查这两种连接。默认启动只启用本机执行环境，不持有项目会话。

## 浏览器

开发者可在独立站点通过受信反向代理接入。`tests/workbench/browser.ts` 才会临时挂载[测试页面](../tests/workbench/fixtures/client/)，使用内存账号和独立服务。页面支持电路调谐、手稿草稿、环境清单、精确版本差异及导出。不要把测试资源、自动登录或原始令牌配置进线上应用。

## 可复现的测试命令

从完整检出使用仓库根目录锁文件。工作台单测使用内存或随机临时目录。示例客户端会在指定服务创建演示空间，测试请使用专用 WORKBENCH_HOME。

```sh
npm ci
npm run workbench:api
git diff --exit-code -- workbench/openapi.json workbench/api.d.ts
npx --no-install tsc -p tests/workbench
npm run test:workbench
npx --no-install playwright install chromium
node --import tsx tests/workbench/browser.ts
```

跨进程验收同时安装根目录和独立包依赖。测试使用临时目录、随机端口和两份临时授权。第一轮隐藏求解器，确认在重选电阻后失败。第二轮恢复 ngspice 并用同一任务 ID 从仿真续跑，核对仿真只读取上一步输出，验证锁文件跨工作区复用、过期采纳与撤权。第三轮停用电路包并核对旧图字节和重跑错误。Linux 下确保 ngspice 在 PATH 中。

```sh
npm ci
npm ci --prefix server/workbench
node --test tests/workbench/restart.mjs
# 若同时装有 JupyterLab 和 Matplotlib，增加真实进程取消与三种工具的版本复核
WORKBENCH_TEST_LAB=1 node --test tests/workbench/restart.mjs
```

真实模型另测。可直接使用支持工具调用的服务运行 `node --import tsx tests/workbench/live-model.ts`。脚本先写入站台 1，然后手工保存一个随机四位数，要求模型从两个工具中选择并回答，断言精确读取新版和返回正确数字。测试模型可能重复调用或不按格式作答，预算会终止循环。

在 Linux x64 上按[本地推理准备步骤](agent-harness.md#验证模型和兼容性)安装隔离依赖、核对 Qwen2.5-1.5B-Instruct Q4_K_M 的摘要，并在第一个终端启动 `tests/workbench/local-inference.mjs`。该示例将端口设为 47110。本地测试适配器使用 JSON 语法约束，把小模型的选择翻译成工具调用，并在收到观测后明确提示只返回答案。它只适配文档中的合成数据测试。不要向测试端点提供凭据和真实用户文件。

```sh
# 第二个终端
export WORKBENCH_MODEL_URL=http://127.0.0.1:47110/v1
export WORKBENCH_MODEL=Qwen2.5-1.5B-Instruct
node --import tsx tests/workbench/live-model.ts
# 可选。另执行两次真实续写请求，验证从网页采纳后导出
node --import tsx tests/workbench/browser.ts --live
export WORKBENCH_HOME="$PWD/work/test-workbench"
npm run workbench
# 第三个终端
export WORKBENCH_HOME="$PWD/work/test-workbench"
node workbench/smoke.mjs
```

Ferae 项目侧的独立消费者验收见[客户端测试矩阵](frontend/testing.md)和[客户端接入边界](architecture/client-handoff.md)。
