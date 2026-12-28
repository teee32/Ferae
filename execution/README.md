# Ferae 的 Linux 科研执行服务

Fastify 只访问私有 Unix socket。执行服务使用 Python 3.11+ 标准库、OpenSSH 客户端，按所选运行方式使用 Docker 或 QEMU。业务应用不挂载 Docker socket，不接收私钥。默认未启用。

[容器资源检查](OPERATIONS.md#核对容器限额和线程设置) · [部署、运行方式、HTTP 请求与响应](OPERATIONS.md) · [可移植模板](examples/fem.json) · [本机普通账号示例](examples/local.json)

## 快速验证

从仓库根目录执行。使用独立的测试账号和干净的终端环境，不加载部署配置、真实数据库地址、主密钥或执行服务套接字。第一条命令只需要 Linux、Python、venv 和 ssh-keygen。后续命令还需 Node、npm 与 Docker Compose。请使用一次性测试库，并确认没有继承[旧配置](../docs/migration/branding.md)。容器测试自行创建专用套接字。

```sh
python3 -B -m unittest discover -s execution -v
npm ci
docker build -t ferae-linux:1 execution
node scripts/test-database.mjs
FERAE_TEST_EXECUTION_IMAGE=ferae-linux:1 FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 tests/database/execution-upgrade.test.mjs tests/execution/execution.test.ts
```

加 `FERAE_TEST_LINUX_FEM=1` 会在临时数据库里启动真实 HTTP 服务和空容器，运行拉杆 Notebook，核对发布及环境删除后的读取。需要访问 PyPI 和 Debian 下载源，或配置本地包缓存。只使用专用的测试镜像与临时项目。

```sh
FERAE_TEST_LINUX_FEM=1 FERAE_TEST_EXECUTION_IMAGE=ferae-linux:1 FERAE_INTEGRATION_TESTS=1 \
  node --env-file=work/database-tests/.env --import tsx --test tests/execution/execution.test.ts
```

如果不再运行其他数据库用例，用 `node scripts/test-database.mjs --down` 关闭并清理上述临时数据库。

在执行服务一侧也可独立验收。用测试服务的套接字设置 `SOCKET`，用绑定文件的路径设置 `BINDINGS`，用测试用户 UUID 设置 `OWNER`。下例的 `desktop` 和 `personal` 必须已向该用户授权。每次指定全新的输出目录。不传 --id 就会创建新环境。用户提供和管理主机，脚本不会申请云资源。需要重新连接时传 --id 环境 UUID 及可选的 --config 原配置任务 UUID。脚本不会删除远端项目数据。

```sh
python3 execution/accept.py "$SOCKET" "$OWNER" desktop container work/docker --release
python3 execution/accept_ssh.py "$BINDINGS" "$OWNER" personal work/remote
python3 execution/accept.py "$SOCKET" "$OWNER" personal workspace work/replay --release
python3 execution/verify.py work/docker work/remote work/replay
python3 execution/accept.py "$SOCKET" "$OWNER" desktop vm work/vm --release
# 仅用于刚刚完成实验的专用测试 VM，会暂停、开关机并取回相同任务的结果
python3 execution/accept_vm.py "$BINDINGS" "$OWNER" desktop work/vm
```

accept_ssh.py 只在执行端运行，要求 procps 的 ps。它用部署配置创建自己的临时服务和独立进程组，等待实际 SSH 客户端发起查询后强制终止该组，启动新服务并按相同任务 ID 恢复。其他服务、来宾 sshd 与业务会话不受影响。完成后可离线运行 verify.py，检查清单里的工具模块、启动次数、文件 SHA256、Notebook 执行记录与求解器原始输出。

### 新隧道和交互式内核

在执行服务主机上，用新启动的执行服务接入上一步的普通 SSH 测试工作区。它需要相同的 owner、target 和 SSH 部署绑定。请确认这个临时环境没有正在使用的 Lab。以下测试会启动 Lab、核对旧 Notebook 的单元、拒绝匿名访问、建立 WebSocket 并让新内核读取原结果。结束时关闭新内核和 Lab，原任务和文件保留。只有这个附加验证脚本需要 websocket-client。

```sh
python3 -m venv work/verify-client
work/verify-client/bin/python -m pip install websocket-client==1.9.2
work/verify-client/bin/python execution/reopen.py "$SOCKET" "$OWNER" personal work/remote work/reopen.json
```

## 绑定主机

复制 [bindings.json](examples/bindings.json) 到执行服务独占的目录。将 `owner` 换成实际的 Ferae 用户 UUID。删除不用的目标和模式。hosts 是连接表，targets 将个人主机引用绑定到允许的运行方式。SSH 主机也可直接是现有虚拟机。凭据表只在执行服务上，键是凭据引用，值为只读密钥文件的位置。可以用 systemd LoadCredential 挂载 0400 文件。knownHosts 文件只放一条由管理员带外核实的 OpenSSH 记录，非标准端口用 [host]:port。用 ssh-keygen -lf 文件确认 SHA256 指纹。禁止接受未知主机。密钥需要能在 BatchMode 下使用。

```sh
python3 -B execution/service.py /etc/ferae-execution/bindings.json /run/ferae-execution/service.sock
# 在另一个终端中设置，供同机的业务服务和 Worker 使用
export FERAE_EXECUTION_SOCKET=/run/ferae-execution/service.sock
```

以上路径适用于按[新装示例](OPERATIONS.md#ssh-部署示例)准备了运行目录和凭据的主机。使用 systemd 管理时由单元启动进程，无需再手动运行。已有主机保留原服务账号、凭据和实际目录。Compose 部署需分别核对宿主目录和容器内套接字。

套接字由执行服务创建。父目录应只允许执行服务写入，业务应用通过专用组获得 socket 读写权。不要直接暴露到网络。所有可写入者均被信任为业务服务。给不同信任主体使用不同账号和独立主机。普通工作区与用户在该账号运行的任意命令权限相同。需要强隔离时部署专属虚拟机并要求 requireMode 为 vm。容器用户应为非 root，镜像需要 Python 3、venv、可写 /project 和持续运行的入口。QEMU 的磁盘、系统、SSH 用户和网络由部署者提供，参考 [qemu.json](examples/qemu.json)。

客户端按[项目执行流程](../docs/frontend/extensions.md)查询目录、探测目标并创建环境，选择有限元模板或从空白清单添加模块。显示完整命令，经用户核准后提交 `apply`，等待验证完成，启动 Lab 或运行算例。[无界面示例](OPERATIONS.md#通过项目-api-复跑)可以直接使用项目 API。打开 Lab 的链接指向执行服务机器的回环地址，异机浏览器需另外转发相同端口。链接内含会话 token，不要复制到日志或共享记录。

## 从模板组合工具

本地生成的 JSON 可以纳入版本控制。以下命令只读取仓库里的模板并输出清单，不会执行安装。审核标准错误中的命令差异后，将清单放在 `kind: "apply"` 请求的 `manifest` 字段。也可以从 `--template blank` 起步。

```sh
python3 execution/manifest.py --template fem --mode workspace > original.json
python3 execution/manifest.py --base original.json --add pandas matplotlib --diff > proposed.json
python3 execution/manifest.py --template plot --mode container > plot.json
python3 execution/manifest.py --base original.json --suggest '再加 pandas 和绘图工具' --diff > review.json
```

--suggest 仅匹配现有模块名及 [别名](examples/hints.json)，用于建议新增工具。结果不代表用户已授权安装。客户端可以将 JSON 读入本地草稿。审阅变化后再提交到项目。Agent 也可直接使用 --add 指定精确的名称。配置文件的运行方式须与目标一致，不会自动降低隔离级别。

新增模块时，在 `execution/examples/modules/`（首次添加时新建目录）添加单个含 name、version、install、verify 的 JSON 对象。新增示例时，参考 [绘图配方](examples/recipes/plot.json) 添加 `examples/recipes/<id>.json`，把示例输入文件放在 `examples/`。每个示例按 modules 数组顺序组装配置。主机绑定与私钥不得写入这些文件。安装命令和示例程序均须通过代码审查，复制或加载模板不会自动执行它。

## 接入项目执行 API

前缀为 /api/v1/projects/{project}/execution。project 沿用现有项目 UUID。GET /catalog 返回主机引用与可移植清单。POST /probe 接收 target 和可选的 directory。POST /environments 接收客户端生成的 id、target、mode 和可选的 directory。运行时按环境 ID 查找，客户端不传主机、凭据或引擎参数。

在 /environments/{id} 下 POST /actions/{attach|lab|stopLab|stop|release|delete}。删除必须传入同值 confirm。删除会清除该环境的项目目录、数据库中的个人命令、输入和清单历史，保留 ID 占位及已发布的项目副本。POST /tasks 使用新的请求 UUID 作为任务 ID，传入 kind=apply 或 submit、manifest，提交实验时另传 command 和可选文本 files。GET /tasks/{task} 返回 state、log、artifacts。POST /tasks/{task}/cancel 和 /retry 取消或重投。GET /tasks/{task}/artifacts/{name} 下载，POST 同路径加 /publish 发布不可覆盖的项目副本。已发布的文件通过前缀下 /published/{task}/{name} 读取。项目读写和任务所有者在业务服务检查，已发布文件按当前项目读权限读取。

个人任务 ID 标识执行尝试，文件名和 SHA-256 标识输出。跨领域公共运行与版本 ID 应由公共运行与产物服务签发。请勿把文件名当作公共版本 ID。

## 接入 Agent Workbench

在 Ferae 主服务中，向可信工具注入 `readingEnvironment(user, projectId, selectedEnvironmentId)`（server/execution/reading.ts）。只传当前用户明确授权的执行环境。它实现 server/workbench/environment.ts 的 Environment 结构。每次操作根据当前用户和项目重新解析授权，独立 Workbench 的令牌不能代替 Ferae 会话。相同账号下的命令均能访问该账号的文件，请勿将任意插件代码注册为可信工具。

- 上层 Engine 生成运行 ID，支持 UUID 和 Engine 原有的 UUID-step-index 形式。Linux 端按环境和原运行 ID 去重，任务目录与项目执行 API 的交互实验分开，重启服务仍能 collect。输入为二进制，按原名写入，程序和参数分开传给进程。只收集 stdout 和声明的输出。每个文件上限 8 MiB，编码后的请求上限 2 MiB。
- capabilities 返回真实安装的 node、python、ngspice、jupyterlab、gmsh、calculix 子集。只接受内置程序标识，拒绝绝对路径与任意程序名。CLI 参数属于受信任服务端工具，不能直接接收前端模型输入。状态为 running、succeeded、failed、cancelled。输入冲突返回 run_conflict，工具缺失返回 program_unavailable，未成功收集返回 run_incomplete。
- collect 返回字节供上层 Workspace.write 或公共产物服务在当前授权和版本条件下发布，执行层不生成第二套公共产物或版本 ID。个人执行接口上的显式发布是项目内副本，不能直接用作跨包引用。
- Workbench 的 format=1 是工具和验证意图。这里的 schema=1 包含安装命令。用 `python3 execution/manifest.py --workbench environment.json --base original.json --diff > review.json` 导入经过审批的工具意图。只按名称使用可信目录中的模块，不支持的工具、版本冲突及额外的可执行字段会被拒绝。安装前还须审阅实际清单。
- `check-plan.mjs` 用真实的 Workbench configure、review、verify 和临时内存存储完成一轮接力。固定测试目标为「再加 pandas 和绘图工具」。Workbench 生成绘图验证意图，清单工具同时从请求匹配 pandas。测试代码代替人工点击审批，核对完整命令来自目录后在新环境安装五个模块，最后由 Workbench 在该环境实际渲染并核对锁定版本。测试不调用语言模型。
- 共享契约实测命令如下。仅使用带 Node 的专用测试目标，该脚本创建随机环境并在结束时删除它。

```sh
npm ci --prefix server/workbench
FERAE_EXECUTION_SOCKET="${TEST_EXECUTION_SOCKET:?请指定测试服务的套接字}" node --import tsx execution/check-workbench.mjs "$TEST_OWNER_UUID" "$TEST_TARGET" workspace
# 这条另用支持有限元模板的测试容器
FERAE_TEST_LINUX_FEM=1 FERAE_EXECUTION_SOCKET="${TEST_EXECUTION_SOCKET:?请指定测试服务的套接字}" \
  node --import tsx execution/check-plan.mjs "$TEST_OWNER_UUID" "$CONTAINER_TARGET" container
```

## 公共运行与产物

内置项目工具可直接使用。Linux 工具需要部署者显式注册。先用目标用户在项目内创建个人环境，确认执行服务的目标授权和运行方式。将[注册示例](examples/tools.json)复制到业务服务独占、执行账号和项目用户不可修改的目录，替换 `binding.user_id`、`binding.project_id`、`environmentId` 为真实 UUID。按[部署手册](../docs/deployment.md)准备数据库、认证配置和已构建的主服务，再给所有执行相关进程设置相同的绑定。下例在业务进程内启动 Worker。

```sh
export RUN_WORKER=true
export FERAE_EXECUTION_SOCKET=/run/ferae-execution/service.sock
export FERAE_EXECUTION_TOOLS_FILE=/etc/ferae/tools.json
npm start
```

服务启动时载入该 JSON 数组。未设置文件时只保留内置工具。同一用户、项目下的 `tool`、`version` 和 `environment` 组合必须唯一。适配器在注册时复制并固定环境 UUID、运行方式、程序、参数、输入文件名、输入类型、输出文件名和输出类型。这些字段共同决定服务端配置摘要。修改其中任一项时注册新版本，避免在途运行被重定向到其他程序或主机。停用时将 `enabled` 改成 false 并重启，保留原注册项以便处理取消和在途运行。启停开关不改变配置摘要。自定义宿主也可通过 `createApp({ executors: [linuxExecutor(definition)] })` 注入相同的绑定，见 [runs.ts](../server/execution/runs.ts)。不要从上传包、客户端或模型载入执行命令。

前端使用当前会话查询 `GET /api/v1/run-tools?project_id=UUID`，只看到此账号和项目已绑定的公开三元组。示例用固定 Python 程序统计 UTF-8 CSV 的数据行数，首行为列名。在[客户端 SDK](../docs/frontend/sdk.md)中用 `const sdk = client.project(project_id)` 取得项目接口。将 `kind: 'csv'` 的版本对象保存在 `csv` 变量中，把版本 ID 传给工具。下例适用于已获准执行的项目。遇到 `approval_required` 时按[项目审批流程](../docs/project-constraints.md)办理。订阅结束时若任务仍未终结，先按原运行 ID 查状态，不重复提交。

```js
const tool = (await sdk.catalog()).items.find(t =>
  t.tool === 'csv_rows' && t.version === '1' && t.environment === 'personal')
if (!tool) throw new Error('请检查账号、项目和个人环境授权')
let run = await sdk.run(tool, { kind: 'json', input_version_ids: [csv.id] })
const done = () => ['succeeded', 'failed', 'cancelled'].includes(run.status)
if (!done()) {
  for await (const event of sdk.subscribe(run.id)) {
    run = event
    if (done()) break
  }
}
if (!done()) run = await sdk.task(run.id)
if (run.status !== 'succeeded' || !run.result) throw new Error(run.error_code ?? run.status)
console.log(new TextDecoder().decode(await sdk.download(run.result.version_id)))
```

提交和封存均在项目写权限检查后锁定当前用户、项目与环境的绑定。环境删除后，目录隐藏相应工具，新请求返回 409，迟到结果不能推进版本头。已成功发布的版本仍按当前项目权限读取。

公共运行适配器在准备好输入、解析完个人环境后，通过任务系统的 `handle.authorize()` 复核授权。发送命令、查询状态、逐个取回输出都会复核。直接调用这个适配器的 `submit` 或 `lookup` 必须提供任务系统的回调。其他受信任的服务端适配器可复用 `linuxRunEnvironment(handle, target, beforeSend)`，由 `beforeSend` 调用 `handle.authorize()` 并核对工具是否仍启用。现有 Workbench 调用 `readingEnvironment(user, projectId, selectedEnvironmentId)` 的方式保持不变。

已预留派发的任务若被取消，或因撤权、审批失效、派发被拒而失败，后台仍可请求停止原任务。服务端的 `cancelLinuxRun(handle, target)` 只向原账号、项目和环境发送原任务 ID 的取消指令，不恢复项目成员资格，也不能借此提交命令或下载文件。升级前未记录环境 UUID 的旧任务按原绑定匹配，请保留旧版注册。执行服务拒绝、离线或未确认任务已停止时，后台保留未确认状态并退避重试。此时应在原主机核对进程，不能凭平台任务失败推断远端已经停止。

- POST /api/v1/runs 接受现有 project_id、tool、version、environment、kind 与 input_version_ids。更新时同时传 artifact_id 和 expected_version_id。沿用 Idempotency-Key。运行 ID 由公共后端创建，作为执行任务 ID 原样传递，内部目录前缀仅用于区分可信工具与交互式脚本。
- 适配器通过 request.read 读取已绑定版本，合计最多 1,500,000 字节。固定命令通过 argv 启动，直接返回一个文件及其字节数与 SHA-256。公共后端负责版本冲突、租约、取消和原子发布，Linux 服务不写公共版本表。重连先 lookup，未找到才重投。无法判断时返回 unknown。取消先到时也在执行端留下取消标记。
- 公共 /runs 路径与独立 /execution 路径用途不同。跨领域调用走前者，引用 result.artifact_id 和 result.version_id。停用后提交返回 409 tool_unavailable，版本冲突为 409 version_conflict，撤权后旧下载返回 404。个人环境未授权会在派发时阻止执行。
- LinuxTool 可指定 requireMode。例如仅限独立虚拟机的工具将其设为 vm。绑定的环境不符合要求时运行失败，执行端不会收到任务。不会降级到普通工作区。

组合测试通过临时 schema、真实 HTTP 会话和无特权 Linux 工作区完成两版 CSV → SVG，核对公共产物、父版本与运行 ID、重复提交、丢失回执后的恢复、取消、撤权和清除工作区后读取。另一个私有项目验证输入准备后撤回批准或停用工具会阻止进程启动，已启动的任务在成员被移除后仍会收到取消指令。最后一次制图在接收完整输出后删除环境，验证迟到结果无法发布。测试图表程序是固定的服务端 Python 工具，未模拟执行服务。加 `FERAE_TEST_HANDOFF=1`，可进一步连接真实 Markdown 工具、空白新会话和交接记录。该脚本不测试浏览器页面或领域包上传。

```sh
node scripts/test-database.mjs
node --env-file=work/database-tests/.env --import tsx --test execution/check-runs.mjs
# 同时检查项目交接
FERAE_TEST_HANDOFF=1 node --env-file=work/database-tests/.env --import tsx --test execution/check-runs.mjs
node scripts/test-database.mjs --down
```

本机普通账号可使用独立单用户进程，在唯一 local 目标的 modes 下配置 `"workspace":{"account":"self","base":"~/research"}`，不需要 sudo。self 禁止 root、SSH 主机和凭据表。该账号应专供执行服务使用。多用户部署用单独的低权限账号，例如 `"workspace":{"account":"scientist","home":"/home/scientist","base":"~/research"}`，服务需要有权 runuser。SSH 普通账号直接以登录用户执行，完全不调用 runuser。
