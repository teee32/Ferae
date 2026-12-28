# 使用已有 Linux 工作区计算一根梁

已配置环境的用户只需在项目里选中模型版本、目标和计算动作。外部客户端还需要一份与这三个选择匹配的授权。普通阅读、本机梁计算和其他已安装的领域工具均可独立使用。

[readingBeamExecutor](../server/external/linux-beam.ts) 将项目 API 中的个人环境接入现有 `Executor`。用户只能通过这个工具运行预审的梁求解程序。权限、审批、版本与来源全部复用 Ferae 服务。执行服务持有主机配置和凭据，平台在数据库里固定该用户、项目、工具版本与环境的对应关系。

## 外部开发者的最短路径

先由项目编辑者把 JSON 以 `beam-model` 保存为项目版本，记下返回的版本 ID。输入示例为

```json
{"material":"6061-T6","length_mm":500,"width_mm":40,"height_mm":50,"payload":{"value":5,"unit":"kg"}}
```

由有权签发的用户通过项目外部客户端管理接口授予专用客户端 `run.submit`、`run.read`、`file.read`。按需勾选 `run.cancel`。需要逐次或有额度审批时加上 `approval.request`。请只选择上述版本、实际安装的 `beam.solve` 版本与个人运行环境，产物类型填 `beam-result`，设置合适的有效期。一次性令牌放在仅客户端可读的文件中。参见[外部客户端配置](external-agents.md)。

在已运行 `npm ci` 的仓库中，以下命令使用 [TypeScript 客户端](../examples/linux-agent/run.ts) 和 OpenAPI 生成的请求类型。它只使用外部客户端令牌，免用浏览器会话或 SSH 凭据。

```sh
export FERAE_ORIGIN=https://api.example.org
export FERAE_EXTERNAL_TOKEN_FILE=/run/credentials/beam-client
node --import tsx examples/linux-agent/run.ts list

# 选择上一步返回的确切 environment 和 version，不跟随最新版本。
export FERAE_ENVIRONMENT='lab-beam'
export FERAE_TOOL_VERSION='<已批准版本>'
export FERAE_INPUT_VERSION='<梁模型版本 UUID>'
# 若要求审批，先执行 request，等待有权管理项目的用户通过审批接口核对后再导出 FERAE_APPROVAL_ID。
# node --import tsx examples/linux-agent/run.ts request
# export FERAE_APPROVAL_ID='<已批准申请 UUID>'

export FERAE_REQUEST_KEY="$(node -p 'crypto.randomUUID()')"
node --import tsx examples/linux-agent/run.ts run
node --import tsx examples/linux-agent/run.ts get '<返回的任务 UUID>'
# node --import tsx examples/linux-agent/run.ts cancel '<同一任务 UUID>'
```

`get` 读取一次状态，成功后取回已发布的结果版本并校验长度和 SHA-256。重连时可重复读取同一 ID。若提交响应丢失，请原样重试，保留同一个 `FERAE_REQUEST_KEY`。改变输入、程序或目标时要新建请求，按项目策略重新审批。通过 MCP 也可调用同名 `list_tools`、`request_approval`、`submit_run`、`get_run`、`read_version` 和 `cancel_run`，二者使用同一授权与审计。

## 宿主如何接入

先按[执行服务操作指南](../execution/OPERATIONS.md)为用户分配非 root 账号，通过[执行环境接口](frontend/extensions.md)连接目标并记录环境 ID。主机地址、私钥引用和带外确认的指纹由受信执行服务管理。普通 Linux 或 SSH 工作区需要 Python 3。在所有 API 和工作进程实例配置 `FERAE_EXECUTION_SOCKET`、`FERAE_EXECUTION_TOOLS_FILE` 和 `FERAE_BEAM_ENABLED=true`。对应的 `VIBE_` 旧名仍可用。不要同时配置不同的值。在工具 JSON 数组里加入下列内容，替换三个 UUID。

```json
[
  {
    "tool": "beam.solve",
    "binding": { "user_id": "<用户 UUID>", "project_id": "<项目 UUID>" },
    "environmentId": "<当前用户的环境 UUID>",
    "environment": "lab-beam",
    "connection": "ssh",
    "requireMode": "workspace",
    "enabled": true
  }
]
```

使用 Compose 时，[执行服务覆盖文件](../deploy/compose.execution.yaml)只接入私有套接字。还要将上述受信的 JSON 工具清单以只读方式挂载到 `app`，并将 `FERAE_EXECUTION_TOOLS_FILE` 设为容器内路径。例如在主 Compose 文件和执行服务覆盖文件之后叠加以下配置。先在宿主机准备清单，确保容器内的应用账号可读。清单中不要放入 SSH 私钥或用户可编写的命令。

```yaml
services:
  app:
    environment:
      FERAE_EXECUTION_TOOLS_FILE: /run/ferae-tools.json
    volumes:
      - type: bind
        source: /etc/ferae/tools.json
        target: /run/ferae-tools.json
        read_only: true
        bind:
          create_host_path: false
```

[服务入口](../server/index.ts)在 API 进程和工作进程中都装入工具目录和固定绑定。`RUN_WORKER=false` 的实例能接收有效提交、查询状态和校验输入。部署中至少需要一个启用工作处理的实例才能派发和对账。详见[梁计算](engineering.md)。

部署身份包含用户、项目、工具、版本、环境别名与实际环境 UUID。同一版本和别名不能静默改绑。更换私有连接时使用新别名或发布新版本，重新审批和授权。主机地址、指纹和账号也要固定，禁止把已授权目标改指到别处。重启不会改写历史。工具发现或首次提交时会登记已加载的部署。停用或删除环境后不能使用旧批准接入新主机。保留原部署和取消通道直至旧任务停止。

单独编写受信任的服务端宿主时，可导入 `readingBeamExecutor`，传入以上绑定、`connection`、`runtime` 和 `enabled()`。由 `linuxRunEnvironment` 逐次检查执行记录、权限和真实连接，连接解析后再核对授权。下例适用于自行提供 `Environment` 的独立宿主。它公开传给它的环境标识，不能把 Ferae 私有连接 ID 直接当作此标识使用。

下面的服务端函数只接收经宿主确认的配置。`host` 须在每次调用时重新解析同一个用户、项目、环境 ID 和实际授权，拒绝失效绑定。传输应按运行 ID 持久化接收记录、拒绝同 ID 的不同输入并支持先到的取消。请勿传入用户可编程的命令执行器。

```ts
import { linuxBeamExecutor } from './server/external/linux-beam.js';
import type { Environment } from './server/workbench/environment.js';

function selectedBeam(host: Environment, userId: string, projectId: string,
                      environmentId: string, isGranted: () => boolean) {
  return linuxBeamExecutor({
    host, binding: { user_id: userId, project_id: projectId },
    environmentId, connection: 'ssh', runtime: 'workspace', enabled: isGranted,
  });
}
```

将返回值加入原有的 `createApp({ executors })` 和 `startResearchWorker(executors)` 的同一份列表。选择本机普通工作区时填 `connection: 'local'`。运行方式必须与实际绑定一致，若要求 VM 或容器，宿主不可静默降级。若使用项目的 `beam-v1` 刚性约束，请在所有服务实例启动时按已有示例启用 `FERAE_BEAM_ENABLED=true`，只注册一次结果验证器。未安装验证器时，依赖它的规则会阻止正式通过。宿主还应保留原运行对应的程序版本，方便重启后对账。

## 执行与证据

Linux 梁程序的版本号包含完整程序摘要，也包含输入检查。更新求解器后先让旧程序上的在途任务完成或取消，再从工具目录选取新版本，重新确认绑定和执行许可。已保存的旧文件版本仍可查阅。

- 输入限一个经严格格式校验的 `beam-model`，最大 4096 字节。模型数据只能作为 `model.json`。求解代码来自受信任发布包中的 [beam.py](../server/engineering/beam.py)，带非 root 检查和固定输入，Python 参数为 `-I -S solver.py`。工具版本包含连接方式、运行方式与实际发送的程序摘要。命令、目录、程序文件及输出名称都不能由模型提供。
- 发送前重新检查项目、目标、权限、批准、取消、租约和规则。SSH 响应不确定时只查询原 ID。执行端明确确认没有该任务才允许按既有幂等协议重投。应用重启后仍可加载同一适配器，并从数据库核对原始输入版本。
- 对带外部客户端、审批或父工作流的任务，执行器在等待提交或查询响应时复用租约心跳，约每两秒复查一次授权。普通任务沿用原有租约检查。若远端已答复「运行中」且本地已释放执行槽，下一次对账时再检查。发布前仍在事务内复核。
- 已预留下发记录的任务因 `access_changed`、`approval_required`、`approval_changed` 或 `knowledge_changed` 失败时，工作进程沿用原有取消通道，按原用户、项目、工具版本、环境和运行 ID 通知执行端。取消通知不要求重新授予执行权。接收端应支持同一 ID 重试，即使提交回执丢失也能处理取消。首次通知无需等待，若未确认则按失败时间逐步退避，间隔从约五秒增加到最多五分钟。确认收到后记录 `executor_runs.cancel_sent_at`，原任务仍保留失败原因。
- 当新生效的项目规则禁止继续执行时，派发或对账阶段会通知执行端停止已下发的任务，保留 `constraint_violation` 或 `constraint_unverified` 原因。尚未下发的任务以及已经返回、仅因结果不合格而未发布的任务，均不会触发这类取消通知。
- 取回的 `model.json` 必须与原始版本的 SHA-256 匹配，求解结果须通过 [beamFacts](../server/engineering/beam.ts) 的逐点解析校验。只有 `stdout` 中的数值结果进入公共文件版本服务，读数与正式合格的判定分开。例中 16 个 Euler–Bernoulli 梁单元的端部挠度约 0.07116582 mm，梁质量为 2.70 kg。5 kg 是自由端试验质量，不代表最低承载要求。该示例不能证明工程安全，也不能从结果推断远端主机的完整性。
- 取消与撤权会阻止迟到的产物进入项目。已运行程序产生的主机副作用不保证可逆。若主机掉线，物理进程可能继续运行，必要时应在主机上独立核查。用户另行授予 SSH 的权限须在主机侧独立撤销。普通 Linux 工作目录也没有虚拟机级隔离。切勿向这条路径暴露任意 shell、通用脚本输入或系统维护命令。

## 使用独立测试库验证

无需 SSH 或数据库也可以先核对固定命令、参数、输入摘要、绑定、取消和断线处理。这里的宿主只记录收到的请求。

```sh
npx --no-install tsc -p examples/linux-agent
node --import ./scripts/env-test.mjs --import tsx --test tests/execution/linux-agent-contract.test.mjs
```

仅在专用非 root 账号下运行。需要 Linux、`/usr/bin/python3`、`/usr/sbin/sshd`、OpenSSH 客户端、Node 依赖及一次性 PostgreSQL/pgvector 测试库。使用当前检出的执行器。要一起验证项目环境、ngspice 与外部 CLI，请安装 ngspice 和 Python venv。

```sh
export FERAE_TEST_LINUX_AGENT_ROOT="$PWD" FERAE_DOMAIN_SSH_TESTS=1 FERAE_TEST_HANDOFF=1
# 使用已经按项目脚本创建的隔离测试库，不要指向生产环境。
# 默认只在回环地址使用系统分配的端口。需要固定端口时单独设置 FERAE_TEST_SSH_PORT 和 FERAE_TEST_LINUX_HTTP_PORT。
FERAE_INTEGRATION_TESTS=1 \
  node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 \
  tests/execution/executor-revocation.test.mjs tests/execution/linux-agent.test.mjs \
  tests/execution/executor-bindings.test.mjs tests/domain/ssh.test.ts execution/check-runs.mjs
```

[集成测试](../tests/execution/linux-agent.test.mjs) 仅监听 127.0.0.1，生成临时 Ed25519 密钥、固定主机指纹并启用严格目录权限检查。强制命令只接受指定环境、工作目录和程序摘要。测试在任务已被接受、SSH 回执尚未送达时终止本次专用执行服务及客户端进程组，重启并核对只执行一次。测试结束关闭临时服务并移除临时密钥。若缺少集成开关或测试宿主目录，测试会明确跳过。

MCP 用例检查版本白名单、不同角色授权、先取消后提交、并发版本变化、超限和迟到结果。独立 CLI 通过临时凭据文件取得客户端身份。测试用户核对操作后批准三次。第一次发布并校验结果，第二次取消排队任务，第三次在下发后撤权并确认没有产物。本机和 OpenSSH 回环都检查取消通知到达原环境。另有[独立数据库用例](../tests/execution/executor-revocation.test.mjs)用可控适配器模拟长时间未返回的提交及取消回执丢失。此路径未验证独立 VPS、VM 或容器。
