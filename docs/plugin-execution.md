# 在 Ferae 运行插件工具

本页说明第三方程序的离线执行边界。文本技能与 HTTPS MCP 仍走[原有插件服务](plugin-loading.md)。第三方代码只在 Linux 沙箱内运行。安装预览仅解析清单、检查归档和计算摘要。 当前入口见[管理与执行](frontend/extensions.md)。本页中的既有样本、基准、失败和容器测量来自 `079661574794a3fff9b2910374d75deadf1de40f:docs/plugin-execution.md`。它们说明对应主机的行为，部署后仍要复验。

## 开启与停用

使用专用非 root 账号，在 Linux 上安装 Node 24、系统 Python 3.11+、bubblewrap、libseccomp2、util-linux 和 coreutils。需要可用的非特权用户命名空间，沙箱依赖 Debian 系的 `/usr/bin`、multiarch 动态库布局、`--disable-userns`、`--assert-userns-disabled` 和 `--json-status-fd`。执行器调用受信的 [runner.py](../server/platform/execution/runner.py)，构建部署时将它与编译后的执行模块放在同一目录。

在业务服务和 worker 使用相同配置并重启。默认不开启。

```sh
export PLUGINS_ENABLED=true
export FERAE_PLUGIN_SANDBOX=bubblewrap
# 先在将实际运行 worker 的系统账号和安全配置下验证
NODE_ENV=test DATA_DIR="$(mktemp -d)" VIBE_PLUGIN_REQUIRE_SANDBOX=1 \
  node --import tsx --test --test-concurrency=1 tests/v2/platform-execution*.test.ts
```

管理员通过 `GET /api/v1/plugin-capabilities` 核实环境和程序，审阅安装包中的脚本、固定参数、文件名、依赖、摘要和权限。执行授权由具体工具与环境构成，例如 `{"execution":{"tools":["generate_report"],"environments":["bubblewrap"]}}`。替换授权时连同安装版本和保留的技能授权一起提交。启用后，项目成员还须选择任务所需的输入版本与环境。停用或撤销授权会阻止后续执行与发布。已经发布的版本继续由当前项目权限控制。

本机能力探针在真实沙箱运行固定程序，检查非 root、宿主文件不可见和 socket 创建受阻。每次执行重建完整边界。启动失败时拒绝运行，不能通过选择其他名称降级到普通子进程。不要给 Ferae 添加 Docker socket、特权容器、宿主根目录或全局放宽安全策略。可将任务调度到支持此边界的专用主机。

能力列表表示当前 API 进程上的探测结果或已配置的科研环境。探针实际运行固定 Python 程序，对其他程序检查可执行文件。科研环境还需用户在项目中绑定目标，列表不创建远程作业。在每台实际 worker 和目标机器上，按所需的程序分别做一次带有合成输入的端到端验收。断线、缺少运行时或无法建立嵌套沙箱时，执行会被拒绝。

## 检查和打包

```sh
mkdir -p work/packages
npm run --silent domain -- check domain-sdk/examples/isolated-statistics --programs
npm run domain -- pack domain-sdk/examples/isolated-statistics --programs --out work/packages/statistics.zip
sha256sum work/packages/statistics.zip
```

`check --programs` 使用与打包相同的文件集合和解析器。每包输出一行 JSON，列出 ZIP 摘要、入口摘要、工具、文件名、依赖及不兼容诊断。用命令行结果的 `archive_sha256` 核对归档。Ferae 入库后另以规范化文件列表的内容摘要固定任务。这个静态检查不加载本地工具模块、不安装依赖、不执行程序，不能证明环境可用。示例的工作台授权与运行步骤见[统计示例](plugin-frontend-program.md)。

### 从审核过的发行包开始

- [PyPI 命令行工具](plugin-python-bundle.md) 支持纯 Python 的 `py3-none-any` wheel、声明式控制台入口及固定的输入、输出和参数。已在 Ferae 运行 Markdown 3.9 和 Pygments 2.19.2。
- [npm stdio 服务器](plugin-stdio-bundle.md) 支持纯 JavaScript 单一入口和可平铺的离线依赖。已在 Ferae 运行官方 MCP Memory 2.2.4。

两条打包路径均以用户或管理员预先核对的锁文件和本地归档为输入，输出仍须由管理员安装、复核和授权。

## 工具声明

在 Agent Plugins 根清单的 `extensions.vibe-execution` 下声明。完整例子见[报告包](../tests/fixtures/plugin-skill-report/plugin.json)。本扩展仅供 Vibe 使用，通用 Agent Plugins 规范没有授予脚本权限。

```json
{
  "schema_version": 1,
  "network": "none",
  "tools": [{
    "name": "generate_report",
    "runtime": "python",
    "entry": "scripts/generate_report.py",
    "args": ["/input/history.json", "-o", "/output/report.html"],
    "inputs": ["history.json"],
    "outputs": ["report.html"],
    "timeout_ms": 15000
  }]
}
```

| 运行方式 | 入口和限制 |
| --- | --- |
| `python` | 包内文件，由系统 Python 以 `-s -B -S -P` 执行。可导入包内模块和批准的纯 Python 依赖 |
| `node` | 包内脚本，独立 Node 进程和只读模块树。服务端 Node 的依赖和环境变量不共享 |
| `sh` | 包内文件，由系统 POSIX sh 执行，仅挂载指定的辅助程序 |
| `cli` | `entry` 只能是 cat、cut、head、sort、tail、tr、uniq、wc 或 sha256sum。若声明一个输出，将 stdout 保存到该文件 |
| `stdio: true` | 本机 Python、Node 或 sh 入口。无直接文件授权，参数和结果由 MCP 客户端处理 |

程序工作目录是只读 `/plugin`，固定输入在只读 `/input`。输出须按声明打开 `/output/<name>` 并覆盖写入。每个目标已预建，不能用重命名或链接替换。临时文件写到 `/tmp`，结束即销毁。运行参数由包固定，按 argv 传递，禁止密钥、用户给出的宿主路径和环境替换。不要在脚本、参数或技能正文里嵌入凭据。字段检查无法识别任意文本中的秘密。

离线依赖为每个工具的 `dependencies` 数组，每一项含 `name`、`version`、包内 `path`、归档字节的 `sha256`。在批准之后按归档安全规则解包并检查实际名称和版本。支持标记 `py3-none-any` 的纯 Python wheel 以及 `package/` 布局的 npm tarball。所有传递依赖需显式携带，只支持可平铺的版本组合。不会执行 setup.py、npm 生命周期脚本、在线安装、npx、uvx 或解析宿主配置。原生 wheel、.pth、额外安装目录和含嵌套 node_modules 的依赖不可用。

## MCP stdio

现有适配器归一化的本地服务器可以自动转换。支持固定的 python、python3、node 或 sh 命令，第一参数必须是归档内脚本。额外 env、动态绑定、非包根 cwd 和下载型启动器会报告 `stdio_requires_bundled_entry`。需要声明依赖时，使用上面的专用清单及 `stdio: true`。

宿主用官方 MCP Client 2.6.0 处理协商与工具协议。单次发现或调用独占一个受限进程，不继承 SDK 默认环境，不启动额外探测进程。每次调用先重新发现并核对已审阅的目录摘要、工具名和输入结构。无权反向请求采样、用户输入、文件根或宿主工具。只接受[现有受限 JSON Schema](../server/plugins/schema.ts)，不编译第三方 schema。不可用工具名列入 `unsupported`。结束关闭 stdin，超时、取消和撤权终止进程。依赖跨调用内存、交互登录或持久文件的服务不在此兼容范围。

在自己的客户端中保存本次目录请求和调用回执对应的任务组 ID。仅查询选项时不改变当前工作。切换项目或登录态后清空旧选择，切换工具时重新核对参数和授权。

## 权限、限额与恢复

- [宿主](../server/platform/environments.ts)负责校验登录、项目、安装、授权修订和环境归属。[执行器](../server/platform/execution/execute.ts)校验固定包目录与全部文件，执行前、依赖准备、运行中约每 200 ms 及收集后调用宿主授权检查。应同时传入撤权和租约失效信号。已有在途指令无法追回。
- 隔离使用 Bubblewrap 的用户、挂载、PID、网络、IPC 和 UTS 命名空间，丢弃能力，禁止嵌套用户命名空间，清空环境。seccomp 限制 socket、内核密钥环、调试和高风险内核调用。程序只能看到指定运行库、程序、虚拟设备、独立 proc、包、输入及输出。Python、Node、CLI 限制进程派生，允许线程。shell 最多 12 个进程或线程，其余最多 32 个。
- 默认总时限 15 秒，可声明 100 ms 至 60 秒。每个进程 CPU 秒数取声明时限向上取整。虚拟地址空间上限分别为 Node 2 GiB、Python 512 MiB、sh 64 MiB、CLI 128 MiB。打开文件上限 64，禁止 core dump。临时 tmpfs 16 MiB。进程限额和共享内核不能替代主机级 cgroup 总量控制或专属 VM。建议按租户信任边界配置账号、主机及 cgroup。
- 至多 16 个输入共 8 MiB，至多 8 个输出共 8 MiB。stdout 与 stderr 合计超过 256 KiB 时拒绝结果，stdio 协议另有 256 KiB 总字节和 512 条消息上限。每工具至多 16 个离线依赖，展开后合计 4,096 文件、32 MiB，每个归档另受原有检查。非零退出、缺少文件或超限都不能发布成果。
- 安装时检查固定参数与本地 MCP 启动参数，任务入队和执行前检查 stdio 参数。可识别的明文认证头、URL 账号密码、密钥查询参数及常见令牌会被拒绝。stdio 不从宿主读取或代填密钥。
- 读取完整 stdout、stderr 和 stdio 响应后，再截取下游任务摘要。成功任务的唯一文本结果、MCP 目录或调用结果出现明确凭据时返回 `plugin_sensitive_output`，不向下游传递结果。stderr、随文件返回的 stdout 和失败诊断若含凭据，整段显示隐藏标记，保留真实退出码及失败状态。检查包含相邻 MCP 文本块拼接的内容。
- 这些检查仅识别常见明文格式，无法识别全部自定义、分散或编码后的密钥。请勿在输入、脚本或参数中包含凭据。诊断隐藏不会改变授权文件的原始字节。原始执行文件仍受专用工作区的保留策略与权限约束。
- 插件不持有数据库、版本或编辑许可。返回字节和日志仍是非可信输入。HTML 只应作为附件处理。宿主须在发布事务中再次核验权限、租约、编辑保护和预期版本。执行器不直接写入公共版本表。
- 集成 Linux 执行服务后，可按需设置 `FERAE_PLUGIN_REMOTE_MODES=workspace,container,vm` 的受支持子集。复用已有 `readingEnvironment` 和用户自己的绑定。Linux 服务的账号、容器或 VM 内仍须满足相同 Bubblewrap 和 seccomp 策略。运行模式不符直接拒绝。此处的远程路径仅支持 Python 和 Node 脚本。必须有 Python，运行 Node 还要求环境显式公布 Node。远端 sh、CLI 和 stdio 均拒绝。打包后的输入字节在 base64 前合计至多 1,400,000。服务在自身受信目录保留接收的包和输入，按科研环境的数据保留策略清理。
- Ferae 和 worker 都应配置执行服务的私有 `FERAE_EXECUTION_SOCKET`。未配置时隐藏远端选项，拒绝新授权和新任务。配置了连接地址只表示启用该传输，管理员仍应在启用模式前验证目标环境。首次提交前无法取得运行能力会返回 `plugin_runner_unavailable`，不会发送用户文件。
-执行服务的 `FERAE_EXECUTION_TOOLS_FILE` 只用于注册部署者配置的受信工具。不要把插件入口写入该文件。插件路径还需启用 `FERAE_PLUGIN_REMOTE_MODES` 并批准具体插件、工具和模式。向 V1 提交的固定命令只运行本项目的监督程序，用户输入、第三方入口和参数均作为经过校验的文件提供。
- 若执行服务明确返回目标或运行模式已撤权的 `403 access_changed`，即使 Ferae 仍有环境绑定，执行器也会拒绝提交或交付回执。撤权与连接中断分开处理。运行期间撤掉 broker 目标也可能阻止关闭远端进程，管理员需按执行服务的保留和清理策略处理远端工作区。
- 提交后连接中断，或领取已执行任务的回执前暂时无法取得运行能力，返回 `plugin_execution_unknown`，必须按同一个运行 ID 核对。远端服务对相同输入去重，冲突输入返回 `run_conflict`。无法证明外部结果时不要换 ID 自动重跑。本机进程没有独立的持久任务库，恢复与发布去重由宿主任务账本负责。

## 本机暂存与执行器测量

本机通过专用文件描述符 3 把本次已验证的包、输入及依赖字节交给受信监督进程。文件按 `request.json` 中已校验的顺序和路径写入新的私有临时目录。每个文件以独占创建、拒绝符号链接、只读权限落盘。交接结束前再次检查授权，监督进程核对长度、提交标记及流结束位置，关闭描述符后才建立沙箱。传输截断、额外数据和取消均不能启动插件。MCP 继续使用独立的标准流。V1 远端继续用原有的具名输入协议。两个路径都重新验证包和依赖，运行间没有共享的第三方进程或模块树。

本机监督进程使用 Linux `PR_SET_PDEATHSIG`，注册后立即复核启动者 PID。Node worker 意外退出时，监督进程终止沙箱、回收子进程并移除本次私有目录中的请求、输入、日志和输出。撤销或终止只清理当前目录，绝不扫描或递归删除共享临时目录。远端作业不绑定提交进程的寿命，断线后仍按原运行 ID 核对。

若整个进程组同时遭 `SIGKILL`、主机崩溃，或 worker 恰在监督进程启动前或退出后失效，进程自身无法保证执行清理。部署时为每个实例设置独立、权限为 `0700` 且有配额的 `TMPDIR`，由服务管理器在该实例的进程组完全退出后回收。使用 systemd 时可配合实例独占的 `RuntimeDirectory`、`RuntimeDirectoryMode=0700` 和 `KillMode=control-group`。这些文件可能包含脱敏前的私有诊断信息，不得与其他账号或实例共享。

实测官方 Memory 样包每次暂存 2,274 个文件和一份请求元数据。原实现由 Node 逐个创建临时文件，再由监督进程逐个链接。改动消除了这一批中间文件和相应的异步文件系统请求。避免只比较宿主 CPU，因为实际创建最终文件的工作转移到了监督进程。

执行下节 Memory 样例生成已固定摘要的 ZIP 后，在独占测试窗口运行下列命令。前后对照可从 `2143513dda358453c4398567a0915b2785809163` 取包含同一测量代码的早期执行器。两次使用同一份 ZIP、相同的临时文件系统、CPU 和依赖配置。

```sh
VIBE_PLUGIN_MEMORY_ZIP="$PWD/work/platform-memory/memory.zip" VIBE_AGENT_SAMPLES=20 \
  NODE_ENV=test node --import tsx --test --test-concurrency=1 tests/v2/platform-execution-profile.mjs
```

[微基准](../tests/v2/platform-execution-profile.mjs)预热一次列表和调用，随后交替执行。每次核对工具目录摘要、依赖数和真实调用结果。记录每组样本数、失败率、P50、P95、耗时、宿主 CPU、已回收的后代进程 CPU、事件循环延迟与宿主 RSS。后代 CPU 按 Linux 时钟节拍统计，可能有一个节拍的舍入误差。该测量在内存中提供已审阅的 ZIP 文件内容，用测试授权回调代替数据库租约。Ferae 真实请求与并行阅读性能需另行验证。

## 真实样例与复验

在临时检出目录运行 `npm ci`。以下测试都不需要模型或生产数据库。普通套件在不支持命名空间时报告受限项目跳过，上面的强制验收命令会将缺失沙箱视为错误。

| 样本 | 验证范围 |
| --- | --- |
| [Anthropic skill-creator](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/skill-creator) | 从此提交截取未修改的 generate_report.py，附原 Apache-2.0 许可并加本项目清单。输入 `{"history":[{"iteration":1,"description":"Vibe Ferae"}]}`，真实生成 HTML。空 history 使上游脚本失败，验证没有可发布的结果。未运行完整技能或模型评估 |
| [官方 MCP Memory 2.2.4](https://www.npmjs.com/package/@modelcontextprotocol/server-memory/v/2.2.4) | 重新打包官方 npm 发布文件与 7 个原始依赖归档，保留归档内许可。核对 SHA-512、插件目录和工具摘要，实际发现 9 个工具并调用 `read_graph({})`，返回空图。未验证写入与跨调用存储。许可证以发布包内 LICENSE 为准，上游声明 Apache-2.0 和保留的 MIT 贡献 |
| SSH 与中断恢复 | 非 root OpenSSH 回环和临时密钥，错误主机公钥在上传前失败。运行真实报告脚本，在提交后和领取回执时分别关停测试 sshd。重连后用同一 ID 取回同一进程的结果，拒绝变更输入和运行方式。另用两个撤销目标或模式的真实 V1 服务验证拒绝提交与领取。容器与 VM 未在此测试中启动 |

```sh
# 在无生产配置的测试终端中执行
export NODE_ENV=test DATA_DIR="$(mktemp -d)"
# 只在此显式测试中通过 curl 下载固定的 npm 发布归档。
# 测试先写 work/platform-memory/memory.zip，再核对 9 个工具并调用 read_graph。
# 只在测试成功退出后把该文件加入目录。验证失败也可能留下 ZIP。
node --import tsx --test tests/v2/platform-execution-memory.mjs

# 直接使用本次检出的执行服务和环境适配器
export VIBE_PLUGIN_LINUX_SOURCE="$PWD"
# 安装 openssh-client 和 openssh-server，确认存在 /usr/sbin/sshd。
# 非 root 测试账号应能使用公钥登录回环地址，选择独占高端口。
# 使用不含空格的短临时路径，避免超过 Unix socket 的长度限制。
VIBE_PLUGIN_SSH_PORT=38341 node --import tsx --test tests/v2/platform-execution-ssh.mjs
```

实测系统为 Debian 13、Node 24、Python 3.13、Bubblewrap 0.12.0 和 libseccomp 2.6.0。安全回归包含真实进程、取消、撤权、网络、凭据和越权文件、失败输出、依赖、MCP 目录漂移。协议错误测试另用本地 Python MCP 夹具。

源码对照包括 [Bubblewrap 的命名空间和进程回收](https://github.com/containers/bubblewrap/blob/10041dc38b56305317862a0f69d61f8f2113f774/bubblewrap.c)（LGPL-2.0-or-later）、[libseccomp 过滤器 API](https://github.com/seccomp/libseccomp/blob/eb588ebdb9f4a8d418cef7c6d72048d5c3563ac9/include/seccomp.h.in)（LGPL-2.1）和 [MCP TypeScript SDK stdio](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/client/src/client/stdio.ts)（已安装客户端 2.6.0 声明 Apache-2.0）。另查阅 [MCP stdio 规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[wheel 格式](https://packaging.python.org/en/latest/specifications/binary-distribution-format/)及 [npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci)。本实现只取离线可验证子集，不兼容一般依赖解析和安装脚本。

## Rootless Docker 实测与部署边界

[容器验收](../tests/v2/platform-execution-oci.mjs)通过上面的 V1 Linux 服务及其 `LinuxEnvironment` 调用真实 Docker。请在专用测试主机执行，需要 Linux 非 root 账号、Node 24、已构建的镜像和 rootless Docker 的 Unix socket。业务 API 与插件均不需要 Docker socket。脚本只接受 rootless 和内置 seccomp，按实测镜像 ID 绑定环境，禁用网络、只读根、无宿主目录绑定，检查能力清空、禁止新增特权及实际 seccomp 状态。随机环境的容器与专用卷在测试后删除。

```sh
# 仅在拥有该 rootless 守护进程的专用测试账号中使用，按其实际 socket 设置
export VIBE_PLUGIN_LINUX_SOURCE="$PWD"
export VIBE_PLUGIN_OCI_SOCKET="$XDG_RUNTIME_DIR/docker.sock"
env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
  docker --host="unix://$VIBE_PLUGIN_OCI_SOCKET" build \
  --label com.vibe.project=vibe-platform-v2-exec-oci \
  -t vibe-platform-v2-exec-oci:test deploy/plugin-execution

# 正向验收，目标必须支持嵌套 Bubblewrap，且实际生成 HTML 才算通过
node --import tsx --test tests/v2/platform-execution-oci.mjs

# 独立拒绝验收，仅用于已确认禁止创建命名空间的主机
VIBE_PLUGIN_OCI_EXPECT=blocked node --import tsx --test tests/v2/platform-execution-oci.mjs
```

历史实测使用 [Dockerfile](../deploy/plugin-execution/Dockerfile) 固定基础镜像，最终本机镜像 ID 为 `sha256:ad5a80afe7f5770c0ddbb71718a24c68a5538780e9f56c5b34ea3f1fae3208c0`。APT 软件包来自构建时的 Debian 仓库，重建后应重新核实镜像 ID。托管 Docker 29.9.2 的结果如下。

| 检查 | 真实结果 |
| --- | --- |
| V1 服务派发固定的运维诊断 | 成功。UID 1000，Python 3.13.5，Bubblewrap 0.12.0，libseccomp 可加载，只有回环网络接口 |
| 正向验收 | 失败。探针创建 Linux 命名空间被拒，未执行第三方脚本。Node 测试统计为 1 通过、1 个失败子项及其失败父项 |
| 拒绝验收 | 通过。探针及报告工具请求均被拒，返回 HTTP 503 对应的 `plugin_runner_unavailable`。监督进程回执为 `sandbox_unavailable/namespace`，stdout、stderr 和报告文件均为零字节。父项及两子项共 3 通过 |
| 容器总量限制 | cgroup driver 为 `none`，Memory 和 NanoCpus 为 0，PidsLimit 为空。未提供容器级 CPU、内存、进程数硬限额，命名卷也没有验证磁盘配额 |

[Docker rootless 文档](https://docs.docker.com/engine/security/rootless/)及 [seccomp 文档](https://docs.docker.com/engine/security/seccomp/)说明了两层约束。[Moby 默认策略源码](https://github.com/moby/profiles/blob/8c7b0d245fcc96dcb12ded02e1c2a976933cda90/seccomp/default.json)（Apache-2.0）限制创建新命名空间的 clone 和 unshare。该机制与本次拒绝一致。未尝试删除任何安全策略来单独定位内核拒绝来源。

早期版本的执行服务按环境 ID 复用容器，会将持久命名卷挂到 `/project`，多任务在同一容器账号运行。仅靠此接口无法证明每个任务独占容器、存储有界且执行完立即销毁。即使容器运维诊断成功，第三方代码也必须通过完整的 Bubblewrap 检查。切勿添加特权、放开 seccomp、挂入宿主资源或给 API 提供 Docker socket。

本环境建议仅授权通过前述实测的专用非 root Linux 主机或 SSH 工作区，按租户分配独立账号和数据目录。在生产主机核实 cgroup 总额和磁盘配额。部署者应保持不支持的 container 模式关闭，按需要只配置 `FERAE_PLUGIN_REMOTE_MODES=workspace`。V1 调用始终以受信 Python 监督程序为入口，使用固定参数和声明文件。支持的插件运行时必须同时属于宿主白名单及所选环境的实际程序清单。探针会过滤未授权程序，新运行与领取旧回执都会复核。主机诊断只通过预设分类返回，不传递部署路径或原始启动错误。
