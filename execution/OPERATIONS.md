# Ferae 科研执行环境部署与接口

新装使用 `FERAE_*` 配置。升级前核对[变量的兼容顺序](../docs/migration/branding.md)，保留现有 systemd 单元、用户和组、宿主目录、镜像引用与凭据路径。已有虚拟机应继续使用原状态目录和磁盘。替换这些值可能导致服务找不到已绑定环境。

## 最小本机工作区

下面的命令只依赖 Python 标准库。请在专用目录执行，重跑会覆盖该示例的 bindings.json。

在独立的普通 Linux 账号下运行。业务进程需要有访问执行套接字的权限。单账号模式只适合一位受信任的用户，该账号可读取其权限范围内的其他目录。多用户部署使用各自的低权限账号或独立主机。

```sh
umask 077
mkdir -p work/research-service
export OWNER=11111111-1111-4111-8111-111111111111  # 改为实际用户 UUID
python3 - <<'PYTHON' > work/research-service/bindings.json
import json, os, sys
from pathlib import Path
from uuid import UUID
config = json.loads(Path("execution/examples/local.json").read_text())
config["targets"]["personal"]["owner"] = str(UUID(os.environ["OWNER"]))
json.dump(config, sys.stdout, indent=2)
PYTHON
export FERAE_EXECUTION_SOCKET="$PWD/work/research-service/service.sock"
python3 execution/service.py work/research-service/bindings.json "$FERAE_EXECUTION_SOCKET"
```

在应用与 Worker 启动环境中设置相同的 `FERAE_EXECUTION_SOCKET`。在客户端登录后按[环境接入](../docs/frontend/extensions.md)选择可写项目、查询目录并探测目标。普通工作区要求 Python 3.9+、venv 和 ensurepip。目录可填绝对路径或以 `~/` 开头。执行器在所选目录创建 UUID 子目录，不接管任意非空目录。可以选择空清单并先执行 `printf 'x,y\n1,2\n' > result.csv`。

## SSH 部署示例

在 SSH 主机上准备普通账号及公钥。核实主机公钥时使用可信的带外信息，例如在主机控制台运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`。把相同公钥写入受保护的单行 known_hosts 文件。端口 22 使用主机名，其他端口使用 `[compute.example.org]:2222`。检查 `ssh-keygen -lf /etc/ferae-execution/compute.known_hosts` 的 SHA256 指纹与带外信息一致。执行端不自动接受新密钥。

1. 将 execution 目录内的 Python 文件和 examples 子目录安装到 /opt/ferae-execution。执行服务端需要 Linux、Python 3.11+ 及 OpenSSH 客户端。使用专属服务账号和同名组 ferae-execution。
2. 复制 [bindings.json](examples/bindings.json)，只保留要使用的 hosts 和 targets。为 personal 绑定真实 owner、SSH 主机、端口、登录名、指纹和凭据引用。远端无需事先安装 Agent。SSH 普通工作区不执行 sudo、runuser 或容器命令来创建工作区。能力探测会检查可选工具。
3. [systemd 示例](examples/ferae-execution.service) 适用于纯 SSH 接入。将部署配置放入 /etc/ferae-execution/bindings.json，实际私钥由管理员在 /etc/ferae-execution/private/research-key 以 0400 保存。LoadCredential 给服务提供只读的运行时凭据。部署配置只包含路径及引用。SSH 采用 BatchMode 非交互公钥认证，不转发认证代理。
4. 将单元安装为 /etc/systemd/system/ferae-execution.service。执行 `systemctl daemon-reload` 和 `systemctl enable --now ferae-execution.service`。应用只需访问 /run/ferae-execution/service.sock。只允许受信任的业务进程加入该组，组成员有权代表用户调用执行服务。调整绑定后重启执行服务，原工作区中的任务不以该服务的进程内状态为依据。
5. 使用 Compose 时，可用 [可选覆盖文件](../deploy/compose.execution.yaml)。先启动执行服务，选择应用容器内实际映射到该套接字的 GID。下例适用于宿主与容器 GID 一致的部署。按原部署方式提供业务环境变量和密钥，仅在原有 Compose 命令上追加覆盖文件。无需向业务应用挂载 SSH 目录或 Docker socket。

```sh
export FERAE_EXECUTION_DIR=/run/ferae-execution
test -S "$FERAE_EXECUTION_DIR/service.sock" && \
  FERAE_EXECUTION_GID="$(stat -c %g "$FERAE_EXECUTION_DIR/service.sock")" && \
  export FERAE_EXECUTION_GID && \
  docker compose -f compose.yaml -f deploy/compose.execution.yaml config --quiet
```

`config --quiet` 只核对 Compose 配置。将已确认的目录与组 ID 保存到部署环境并用于后续启动。`FERAE_EXECUTION_DIR` 指向**宿主机**上实际含 `service.sock` 的目录。旧部署若从未指定此项，覆盖文件保留 `/run/vibe-execution` 回退值。新装请显式设置上例目录。应用和 Worker 都在**容器内**从只读挂载点访问 `/run/ferae-execution/service.sock`。

JupyterLab 绑定目标运行环境的 127.0.0.1，执行服务经 OpenSSH 标准输入输出建立加密通道，或在本地通过容器内的回环连接访问。执行服务也只在 127.0.0.1 提供入口。若浏览器与执行服务不在同一机器，使用获准访问执行服务主机的账号转发 API 返回的本地端口，再打开原链接。请勿把含 token 的链接发到日志或项目交接中。

```sh
PORT=45678  # 替换为 API 返回的本地端口
ssh -NT -o ExitOnForwardFailure=yes -L "127.0.0.1:$PORT:127.0.0.1:$PORT" user@executor.example.org
```

## 运行方式

| 运行方式 | 所需条件 | 停止 | 释放 | 明确删除 |
| --- | --- | --- | --- | --- |
| workspace | 可写目录和普通账号 | 关闭 Lab | 关闭 Lab，保留目录 | 删除该环境目录 |
| container | 目标主机有可用引擎和预建镜像 | 停止容器 | 删除容器，保留卷 | 删除容器和该环境命名卷 |
| vm | 专用磁盘、控制器、来宾 SSH 和 ACPI 关机能力 | QMP 暂停 | 通过 ACPI 关机 | 删除来宾项目目录后关机，保留用户的系统盘 |

有活动任务时先显式取消或等待完成。删除需要相同环境 ID 二次确认。只删除环境内数据，已发布副本和公共版本仍依赖所属项目的访问权限。普通工作区的隔离边界是 Linux 账号。需要独立虚拟机的任务在提交时声明 `"requireMode":"vm"`，运行方式不匹配会拒绝提交。

容器镜像用 `docker build -t ferae-linux:1 execution` 在目标主机构建。内置镜像为 Debian 12，使用无特权的 scientist 用户，入口由 tini 管理。项目根在 `/project`。[执行服务](service.py)按 `vibe-<环境 UUID>` 定位容器和卷。这个前缀用于持久资源标识，升级时应保留现有卷及其名称。容器不发布 Jupyter 端口。用户自备镜像应有非 root 用户、Python、venv、可写的 /project 和常驻入口。

### 工具预约与操作系统限制

普通 Linux 工作区只需要原来的配置。公共运行共用[后台任务预算](../docs/local-scheduling.md)。例如四核主机可给服务留出余量，在启动业务服务前设置以下参数。

```sh
export FERAE_BATCH_SLOTS=auto FERAE_LOCAL_CPU_CORES=3 FERAE_LOCAL_MEMORY_MB=3072
export FERAE_LOCAL_CHILD_SLOTS=2 FERAE_LOCAL_IO_SLOTS=1
```

只有受信任的部署者能给 [tools.json](examples/tools.json) 的单条注册记录添加可选的 `resources` 字段。下例为需要两个线程的计算程序预约两个核心、768 MiB 内存、一个子进程位置和一个重 I/O 名额。

```json
{ "resources": { "cpu_cores": 2, "memory_mb": 768, "gpu_memory_mb": 0, "io_class": "heavy" } }
```

省略时每个工具预约一个核心、一个子进程位置。Gmsh、CalculiX、ngspice 默认使用 256 MiB 和重 I/O，其他程序使用 128 MiB 和普通 I/O。显存默认 0，只有部署者设置了 `FERAE_LOCAL_GPU_MEMORY_MB` 才能预约显存。该声明不配置设备或驱动。需求超过总预算时返回 `resource_unavailable`。短暂占满时等待重试，远端提交的响应丢失或取消未获确认时继续计费。不要在任务运行中改变同一工具版本的绑定、资源或线程上限。升级旧环境时参阅[运行环境绑定恢复](../docs/run-environment-upgrade.md)。

执行服务的 [bindings.json](examples/bindings.json) 在每个目标的 `modes` 下单独设定线程上限 `max_threads`，可选 1 至 64，默认 1。求解器取预约核心数、模式上限和进程可用核心数中的最小值。以下是可选的模式配置片段。

```json
{
  "workspace": { "base": "~/research", "max_threads": 2 },
  "container": {
    "image": "ferae-linux:1", "max_threads": 2,
    "limits": { "cpu_cores": 2, "memory_mb": 1024, "pids": 128 }
  }
}
```

- Python 子进程与数值库会收到 OpenMP、OpenBLAS、MKL、BLIS、NumExpr、Rayon 的线程设置。CalculiX 还收到 `CCX_NPROC_RESULTS`、`CCX_NPROC_STIFFNESS`、`NUMBER_OF_CPUS`。程序可以忽略这些协作设置。普通工作区和 SSH 仍由目标主机的用户权限和系统级策略控制。
- 容器的 `limits` 在新建时传给引擎的 `--cpus`、`--memory`、`--pids-limit`。已有容器不会自动修改。指定限额后，每次连接、查询可运行程序、启动程序、安装清单或启动 Lab 时，执行器都核实当前进程所在的 cgroup v2 和指定项目的上限。引擎接受配置但没有实际执行、只提供 cgroup v1、无法读取当前进程组或对应文件时，执行器会报告 `Container limits not verified by cgroup v2`。仍可查询既有任务、收取文件、取消和清理环境。先核实 Docker 或 Podman 的 cgroup 支持，检查容器内的 `cpu.max`、`memory.max`、`pids.max`。如果运行环境不支持硬限制，可以选择普通工作区或由部署者明确省略 `limits`，此时只能依赖调度预约和工具配合。虚拟机的 vCPU 和内存仍由 [QEMU 启动参数](examples/qemu.json) 控制。
- 公共运行即使委托外部主机，也按业务服务所在数据库的同一预算保守预约。该预算不代表远端实时余量，不会自动调度跨主机负载。直接使用个人环境的命令、原生编辑器和独立 Workbench 的本机进程有各自的运行边界。需要强制隔离时在目标端配置系统级限制。

### 核对容器限额和线程设置

仅在有权管理本机 Docker 的独立非 root 账号下运行。使用可信的本地镜像，要求内置 Python 3 并可用普通用户执行。以下命令从仓库根目录运行，使用一次性工作区、容器及卷，不需要将 Docker 套接字挂入 Web 服务。

```sh
python3 execution/accept_limits.py --image ferae-linux:1
python3 execution/accept_limits.py --image ferae-linux:1 --cooperative-only
```

第一条命令要求 2 核、256 MiB、64 个 PID，并检查工作进程所在组实际生效的限制。退出 0 表示通过。退出 77 时查看 JSON 的 `status`，区分缺少引擎或镜像和因无法确认限额而拒绝。退出 77 不能计为硬限额通过。若引擎记录了配置而进程仍能在更宽松的组内启动，该检查会失败。

第二条命令仅验收协作式线程限制。具备 CalculiX 或离线依赖的可信镜像可以追加 `--calculix` 执行真实求解。要在确认没有独立硬限额的测试环境验证运行中更改策略，可以再追加 `--check-refusal`，检查后续接入被拒，同时原任务状态和文件仍可读取。不得据此推断物理主机、GPU 或其他容器运行时的隔离能力。

### 有限元模板的主机条件

内置模板的实测平台为 Debian 12 x86_64 和 Python 3.11。探测通过只表示该运行方式可用，具体工具仍需通过各自的验证命令。其他发行版可以复用 PATH 或 `~/.local/bin` 下版本匹配的 ccx，或替换清单里的 Debian 安装步骤。基础运行器要求 Python 3.9+，有限元模板中 NumPy 2.2.6 要求 Python 3.10+。Gmsh 的 Python 包还需要本地图形库，即使计算时不启动图形界面。

联网安装时，pip 在项目的 .venv 里安装软件。模板用 apt-get 的下载模式获取缺失的 .deb 包，将其解到项目的 .tools 目录。这个过程需要可读的 Debian 软件索引、dpkg-deb 和相应的网络访问权限，不会修改系统包数据库。若主机使用组织内的证书颁发机构，应在主机或镜像里配好信任链。

离线主机可预备与来宾发行版和架构匹配的可信软件包。验收用的 SSH 来宾已将 Python 安装包及传递依赖放在 /opt/wheels，pip 配置指向该只读目录。CalculiX 2.20-1 及其依赖放在 /opt/debs，[有限元模板](examples/fem.json)会先在 `~/.cache/ferae-gl` 查找缺失的图形库包，目录不存在时兼容 `~/.cache/vibe-gl`。配置前主机没有安装 JupyterLab、Gmsh 或 CalculiX。若只有用户目录可写，可将这些文件放在自己的目录中并相应修改安装命令或 pip 配置。只复制下载好的软件包，不复制已创建的虚拟环境。

例如在可联网的同平台主机中下载 Python 包，然后在目标普通账号的 pip 配置中使用准备好的路径。使用前应核对来源和校验和。模板锁定直接依赖的版本，重新解析传递依赖可能得到更新的版本。要求字节级复现时还需保留实际下载包和基础镜像摘要。

```sh
python3 -m pip download --only-binary=:all: --dest wheels \
  jupyterlab==4.4.10 nbclient==0.10.2 gmsh==4.13.1 numpy==2.2.6
```

```ini
# 离线测试账号的 ~/.config/pip/pip.conf
[global]
no-index = true
find-links = /opt/wheels
```

### 虚拟机控制

虚拟机控制器运行在所选本机或 SSH 主机。将 [qemu.py](qemu.py) 和 [qemu.json](examples/qemu.json) 放在该主机。磁盘必须已配置系统、SSH 公钥及 ACPI。guest 连接由执行服务直接访问，远端主机上的来宾须有执行服务可达的受控 SSH 入口。控制命令支持 probe 以及带环境 UUID 的 start、status、stop、release。status 读取 QMP 状态，支持 running、paused 和 off。重复释放已关机的实例不会重启来宾。示例控制器为一个环境保留一块专用磁盘，避免复用到另一项目。用户可为另一目标提供独立的磁盘和 state 目录。没有 /dev/kvm 时可显式指定 tcg，运行速度会明显降低。已在运行的已有虚拟机也可以直接作为 SSH 主机使用普通工作区。

## 通过项目 API 复跑

[accept_project.py](accept_project.py) 直接使用项目 API，只需 Python 3.11+ 和有效的 Ferae 会话。客户端从权限为 0600 或 0400 的 Netscape cookie 文件读取会话，调用 /api/v1/auth/me 获得临时 CSRF 令牌。仅用于自己的临时项目和测试主机。先检查模板和安装命令。脚本会启动 Lab、重投同一实验、下载并核对结果。加 --release 会验证释放后重连并最终释放计算资源。加 --publish 会将 result.json 发布给项目读者。

```sh
export APP_ORIGIN=https://api.example.org
export COOKIE_JAR=/run/user/1000/ferae-cookies
export PROJECT=22222222-2222-4222-8222-222222222222
python3 execution/accept_project.py "$APP_ORIGIN" "$COOKIE_JAR" "$PROJECT" \
  personal workspace work/ssh --directory '~/research' --release
python3 execution/accept_project.py "$APP_ORIGIN" "$COOKIE_JAR" "$PROJECT" \
  desktop container work/container --release --publish
python3 execution/verify.py work/ssh work/container
```

### 请求和响应

所有项目端点前缀为 `/api/v1/projects/{project}/execution`。以下为获授权用户的示例，请替换测试 ID。执行时从 `GET /catalog` 取 targets、template、extras、example 和 recipes。target 是授权引用。SSH 地址、密钥路径、控制程序和容器镜像均由执行服务解析。

```http
POST /api/v1/projects/22222222-2222-4222-8222-222222222222/execution/environments
Content-Type: application/json

{"id":"33333333-3333-4333-8333-333333333333","mode":"workspace","target":"personal","directory":"~/research"}
```

成功返回 HTTP 200 及同一组 id、mode、target、directory。环境创建前的 `POST /probe` 接收 target 与 directory，可读取 missing.workspace、missing.container、missing.vm。空数组代表该方式通过了当前检查。以下请求通过最小清单创建项目内 venv。

```http
POST /api/v1/projects/22222222-2222-4222-8222-222222222222/execution/environments/33333333-3333-4333-8333-333333333333/tasks
Content-Type: application/json

{"id":"44444444-4444-4444-8444-444444444444","kind":"apply","manifest":{"schema":1,"mode":"workspace","modules":[]}}
```

```json
{"state":"running","id":"44444444-4444-4444-8444-444444444444"}
```

轮询 `GET /environments/{id}/tasks/{task}` 至 succeeded。用新的任务 ID 向同一 tasks 端点提交。

```json
{"id":"55555555-5555-4555-8555-555555555555","kind":"submit","manifest":{"schema":1,"mode":"workspace","modules":[]},"command":"cat points.csv > output.csv","files":{"points.csv":"x,y\n1,2\n"}}
```

```json
{"state":"succeeded","code":0,"artifacts":["output.csv","points.csv"],"log":""}
```

业务 API 负责项目读写权限与环境归属，记录占用的请求 ID 和确定的输入。终态还有 failed、cancelled 和 interrupted。相同任务 ID 的重投只返回已知状态。已完成的任务需要新的 ID 才会重新执行。中断后无法确定进程状态时保留 interrupted，先核对原文件。状态返回最近 32 KiB 日志与至多 256 个顶层文件名。只允许普通文件，单件上限 8 MiB。更换会话后用授权用户请求 `GET /environments/{id}/tasks`，再按原任务 ID 查询状态。

| 现象 | 对外结果 |
| --- | --- |
| 未启用执行服务或连接中断 | HTTP 503 EXECUTION_DISABLED 或 502 EXECUTION_UNAVAILABLE，按原 ID 查询 |
| 运行方式不可用或环境参数冲突 | HTTP 409 RUNTIME_UNAVAILABLE 或 ENVIRONMENT_CONFLICT |
| 重用任务 ID 提交不同内容 | HTTP 409 TASK_CONFLICT |
| 无权限的项目或个人环境 | HTTP 404 PROJECT_NOT_FOUND 或 EXECUTION_NOT_FOUND，只读写入返回 403 |
| 个人结果发布后内容变化 | HTTP 409 PUBLICATION_CONFLICT |
| 公共运行工具被禁用或绑定不属于当前用户 | HTTP 409 tool_unavailable |
| 公共版本前置条件过期 | HTTP 409 version_conflict |

### 与公共运行接口的边界

| 对象 | 签发和校验 |
| --- | --- |
| 项目 ID | Ferae 项目服务创建。业务 API 重新检查当前会话和项目权限 |
| 主机引用 | 部署配置按用户分配。客户端只接收授权别名和显示名称 |
| 环境 ID、个人任务 ID | 调用方用随机 UUID 创建。业务后端先持久化占位，执行服务按原 ID 恢复或去重 |
| 公共运行 ID | 公共运行服务创建，Linux 适配器沿用该值作为工具任务 ID |
| 公共产物 ID 与版本 ID | 公共产物服务在验证权限和期望版本后签发。跨包引用保存两者。个人发布副本使用 task_id、name、sha256，不具有公共版本语义 |

在包含公共运行的宿主中，取消通过 `POST /api/v1/jobs/{runId}/cancel` 发起，`GET /api/v1/runs/{runId}` 可核对 `status=cancelled`。个人任务则使用 `POST /environments/{id}/tasks/{task}/cancel`，状态字段为 state。工具目录停用按上表处理。已授权环境中缺少指定可执行文件时，Workbench 适配器返回 program_unavailable。旧登录失效返回 401。已登录用户失去项目权限后，旧的固定版本下载和新会话交接查询都返回 404。

## 私有执行协议

Fastify 经 [client.ts](../server/execution/client.ts) 发送每次连接一行的 JSON，服务返回一行 JSON 后关闭连接。仅受信任的业务服务可写入 socket，部署方应限制其父目录。通用字段为 op、owner、target、id、mode、directory。owner 来自认证会话，id 是环境 ID。catalog 只需 owner。probe 使用 target 和可选目录。attach、lab、stopLab、stop、release、delete 是环境操作。delete 另需 confirm。apply、submit、status、cancel 和 fetch 需要 task。前两者传 spec，fetch 传 name，成功返回 base64 content 及 sha256。所有主机动作由执行服务处理。业务服务验证哈希并按项目授权发布结果。工具适配器的授权、输入限制和公共版本接口见[对接说明](README.md)。
