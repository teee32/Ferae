# Linux 科研执行环境验收

本记录使用临时数据库、合成文件和专用主机。复跑方法见[操作命令](README.md)和[部署说明](OPERATIONS.md)。[已执行的 Notebook](evidence/bar.ipynb)保留了三个代码单元的输出。[机器可读记录](evidence/summary.json)列出每次使用的环境 ID、任务 ID、哈希值、版本和测试计数。

## 范围与版本

- 主线基线为 `c1a9360752fca8a096d10a9dcf28b7240635b0e2`。Linux 代码为 `17e627f1ab7684568d18f85b26305160375dbb5a`。本记录及其附件另行提交。
- 从集成分支的 `9993b8594b5943684335b1df6dab5989495e7e74` 和上述 Linux 提交本地合并，得到 `02d7381ff3b64a902d6b36f08bfa1bd812ff478c`。下方主表中的求解、断线和电源测试来自这份 checkout。合并时刻不同会改变提交号。复跑请核对树对象 `3b639ba14e818c8354d9a972f2298a06d7301d9d`。
- 该组合包含后端 `f65638c`、Agent `2882364`、SDK `74c1966` 和工作流 `83bdb35`。另在文末列出与更多分支的联调。试合并只在独立工作区完成，团队集成分支由集成负责人维护。

如需还原上述组合，先获取两个候选。以下命令不切换当前分支，不推送合并结果。请在干净的临时目录执行。

```sh
git fetch origin main integration/agent-workbench-v1 feat/linux-research-execution
git worktree add --detach ../reading-linux-test 9993b8594b5943684335b1df6dab5989495e7e74
cd ../reading-linux-test
git merge --no-ff --no-edit 17e627f1ab7684568d18f85b26305160375dbb5a
git rev-parse 'HEAD^{tree}'
```

## 拉杆算例

算例用 Gmsh 生成三维网格，在真实 Jupyter 内核中生成 CalculiX 输入并调用 ccx。杆长 1000 mm，截面积 100 mm²，弹性模量 200000 N/mm²，泊松比为零。一端固定，另一端四个节点各施加 2500 N。44 个节点组成 10 个 C3D8 体单元。Gmsh 全部维度的单元计数还包含点、线和面。

解析位移为 `u = FL/(EA) = 0.5 mm`。每一路径都从 bar.dat 读到四个 0.5 mm。最大相对误差按文件输出精度计算为 0，验收阈值为 1e-6。该测试检验均匀轴向拉伸，不代表任意几何、材料或网格的误差上限。

| 组合 | 安装和访问 | 恢复与核对 |
| --- | --- | --- |
| 本机 + 容器 | 空项目卷、无特权 Docker 和非 root scientist 账号。经登录态 HTTP API 安装三项工具，Lab 返回 200 | 释放容器后挂回卷并下载。清除环境后项目发布副本仍可读取 |
| SSH + 普通工作区 | 独立 Debian 12 来宾，普通账号 UID 1000。真实 OpenSSH 密钥认证、单独的已核验主机公钥。空目录内安装，Lab 经隧道返回 200 | 确认真实 SSH 查询在途后强制断开并重启测试执行服务。前后同一任务均为 running，重投只启动一次，取回七份文件 |
| 同一 SSH 实例 + 第二个工作区 | 通过项目 HTTP API 部署相同清单。新环境、新 venv 和新的配置任务 | 第二次求解独立得到 0.5 mm。登录用户发布并下载结果，核对哈希与首轮相同 |
| 本机 + 独立虚拟机 | 第二个 QEMU 来宾使用专用磁盘。重新接入已有安装并求解，Lab 返回 200 | QMP 实测 running → paused → paused → running → off → off → running → off。恢复和重新开机后仍能读取原任务与结果 |
| SSH + 容器 | 补充验证采用回环 sshd、临时密钥和同机无特权 Docker。空卷安装，Lab 经 SSH 与容器内回环连接返回 200 | 释放后重接并取回文件。该组合没有跨物理主机测试 |

各路径的 result.json SHA-256 均为 `17f74113c4aae2c4bab0cf46663478b5de977e5485ba6e51743efb9cd4b2b8f8`。Notebook 单元 ID、运行时间和日志会变化，验证器对每次下载分别核验哈希，再比较工具清单和求解输出。

- 工具为 Python 3.11.2、JupyterLab 4.4.10、nbclient 0.10.2、Gmsh 4.13.1、NumPy 2.2.6 和 CalculiX 2.20。容器从 Debian 12 基础镜像安装，通过测试网络时额外配置受信任 CA。镜像中没有预装 JupyterLab、Gmsh 或 CalculiX。
- SSH 普通工作区来宾内核为 6.1.0-59-cloud-amd64，控制端内核为 6.18.64。来宾没有 sudo、Docker、Podman 或 /dev/kvm。来宾使用预先下载的 wheel、deb 文件和用户目录中的图形库缓存，现场创建项目 venv 并解包工具。仅部署测试主机时使用宿主机的虚拟化工具。日常工作区操作在来宾内只需要普通账号权限。
- 执行机没有 /dev/kvm，QEMU 使用 TCG 软件仿真。真实运行了控制器、独立内核、SSH、QMP 暂停和 ACPI 关机。没有实测 KVM 加速、嵌套虚拟化或公网 VPS。普通工作区共享账号权限，不适合在同一账号下运行互不信任的代码。
- HTTP API 使用临时用户的有效会话和 CSRF 机制。Lab 访问验证使用带令牌的回环 URL。验收包不包含该 URL、用户会话、主机凭据、私钥或数据库连接字符串。

## 配置与业务接口

在新容器运行 `execution/check-plan.mjs`。请求为「再加 pandas 和绘图工具」。Workbench 生成绘图验证意图，模块目录同时识别 pandas。测试代码在确认审批状态后代替人工点击，随后安装并验证五项工具。pandas 为 2.2.3，Matplotlib 为 3.10.3。Workbench 在目标环境中实际渲染图形并核对版本锁。本次没有调用语言模型。

`execution/check-runs.mjs` 从空项目创建 CSV，用可信服务端 Python 工具在普通工作区画 SVG。公共后端签发运行、产物和版本 ID。另一用户用 Markdown 工具引用 CSV 和图表 v1。修改 CSV 后产生同一图表的 v2，修正决定并选中 v2，加入待办和单独标记的建议。旧会话失效后用新会话重新取回记录与指定版本。禁用工具后旧文件可读，重跑返回 409 tool_unavailable。使用过期版本返回 409 version_conflict。撤销成员权限后旧下载和交接入口均被拒绝。服务端还检查了幂等重投、真实取消标记和虚拟机要求。此路径的画图程序是测试注册的真实 Linux 工具。SDK 包、原生编辑器与浏览器交接另行验收。

## 组合验证

以下两列都是干净的本地试合并。V2 默认开关下的条件跳过单独列出。启用专用服务后的运行包括空库安装、旧库升级、重复迁移、历史数据核对、临时 PostgreSQL 恢复及真实有限元任务。测试使用合成会话和本地模型夹具。

| 检查 | 集成快照 + Linux 02d7381 | 七分支组合 42adfb1 |
| --- | --- | --- |
| 锁文件安装、类型检查、lint、正式构建 | 通过 | 通过 |
| 生成物再生成 | 项目 OpenAPI 和 Web 类型无差异 | 项目、Workbench、SDK 三套无差异 |
| Python 执行服务 | 10 | 10 |
| 常规单测 | 18 | 18 |
| V2 默认开关 | 247 通过，39 跳过，0 失败 | 256 通过，43 跳过，0 失败 |
| V2 启用 PostgreSQL、Rust、真实求解等 | 470/470 | 498/498 |
| Workbench | 13/13 | 20/20 |
| 公共运行与 Workbench 对接 | 2/2 | 2/2 |
| Rust 检查、单测与发行构建 | 通过，15 项 | 通过，15 项 |
| Chromium 专项 | 11 项 | 17 项 |

两次组合中 Linux 后端、项目面板和执行服务源文件相同。启用增强测试后分别完成本机新容器求解和项目发布。迁移 034 未与其他模块重复。旧库验证先从 021 创建项目，再应用 034 并写入任务与已发布文件，最后应用组合中的其余迁移两次，比较升级前后的字节、任务、时间戳和迁移账本。

02d7381 有两次首跑波动。PDF 服务的 cache.rs:343 在并行测试时未能立即重开缓存，随后三次并行和一次串行重跑均通过。旧版 Workbench 有一次在运行回执到达前取消而遇到 `run_unknown`，重跑通过。七分支组合和下方的新版快照使用 bbffc53 的回执处理逻辑，取消用例通过。未修改其他分支的实现。

七分支组合还运行了完整 Chromium 套件，96 项通过，默认关闭的截图巡检跳过。另用 VIBE_VISUAL_TOUR=1 在新测试库单跑登录和截图巡检，两项通过。测试使用 Chromium 和虚拟认证器，没有使用实体移动设备。

### 七分支组合

本地提交 `42adfb1c53c32cea6cbd292eb78c3452fcaba4dd`，树对象 `5e9cbe21f793b0a50a0fbbeead59922bac67fa5b`。本地处理了 README、路由、作业类型和 API 源定义的交叉修改。重新生成后有 189 条 OpenAPI 路径、31 个编号互不重复的 SQL 迁移。

| 来源 | 已含提交 |
| --- | --- |
| `integration/agent-workbench-v1` | `9993b8594b5943684335b1df6dab5989495e7e74` |
| `feat/linux-research-execution` | `17e627f1ab7684568d18f85b26305160375dbb5a` |
| `feat/backend-performance-foundation` | `f65638c2f5943d41bd92cde31617e1130d40290b` |
| `feat/agent-framework` | `bbffc53fd17d35ba3ab8808e8fc2f30602b0bda8` |
| `feat/domain-extension-sdk` | `2498e2f4a22a0940137b8263bb1cee45ba47352c` |
| `feat/workflow-templates` | `091ce7d0ff13297b1c3b884acc013c671bd0de50` |
| `feat/native-editor-roundtrip` | `4e0e1181bd1ebdb487d8dee63641f0779223510f` |
| `feat/agent-edit-boundaries` | `bbf8d36af2f6d067b9b29248d921533270982a35` |

在已合并源码但还未应用宿主补丁的 0c827ba 上，以 VIBE_DOMAIN_EDITOR_TESTS=1 运行 tests/domain/handoff.test.ts，第 69 行请求 GET /api/v1/artifacts/{id}/edit-context 得到 404，预期 200。按编辑保护分支的 docs/integration/edit-boundaries.md 应用 artifact、workbench、native-editor 三份补丁并重新生成三套契约后，SDK 测试 4/4。实测 Vim、JupyterLab、普通 SSH 账号以及 ngspice，另有 Workbench 服务重启、恢复、取消及移除扩展用例 1/1。接线仅存在于该本地组合，需要由集成负责人对照当前分支处理。

### 新版双前端交接

将团队集成 `f2b715de54ef38e04163fe37f5ead8b7c1896f77` 与 Linux `16091120fe25e444c37433754d9b9e4242e14db3` 直接合并得到 `f1b3e9a330dd2c993acd719564f8d7cc51ee47da`，树对象 `1e8a684f2f8c46d576150bdb70c2a4aba4d6c75d`。该快照包含后端 f65638c、Agent bbffc53、工作流 091ce7d 和 SDK 91ca01e。它与上表七分支试合并是分别从团队分支创建的两个 checkout。1609112 仅更新部署说明并避开已有升级说明的合并冲突。

- 按两个锁文件安装，三套生成物无差异，类型检查、lint、正式构建、18 项常规单测、10 项 Python 测试、20/20 Workbench 检查通过。Linux 与运行接口专项 6/6，另核对了两项结构类型。
- 直接运行脚本 `bash scripts/verify-handoff.sh`，数据库与领域包检查 47 通过，1 跳过，0 失败。第一阶段浏览器 16 项，第二阶段在原测试库禁包并重启后 1 项。脚本默认跳过领域包的 SSH 用例，另用 VIBE_DOMAIN_SSH_TESTS=1 运行 tests/domain/ssh.test.ts，通过 1/1。脚本使用真实的编译产物、临时登录和受控的测试模型。
- 浏览器生成图表，独立 CLI 客户端通过 HTTP 创建带两个固定版本引用的 Markdown 笔记。手动改 CSV 后图表 v2 和旧笔记 v1 都可读。新会话可看到纠正后的决定、选中版本、待办和未确认建议。禁用 CSV 制图包后，旧图、笔记和输入可以下载，重新运行提示工具缺失。撤权和旧链接拒绝由数据库与 HTTP 用例覆盖。

此外，用这份新版 checkout 启动另一执行服务，按第一轮 SSH 实验的原环境 ID 找回旧任务。通过新隧道读取原 Notebook，三个代码单元与下载文件一致。匿名读取被 HTTP 403 拒绝。认证后 Jupyter 内容接口返回 200。创建新内核并用 WebSocket 执行代码，重新读取旧 result.json，位移和 SHA-256 均一致。关闭测试内核和 Lab 后任务仍为 succeeded。

合入相同依赖后，从仓库根目录使用独立测试目录和临时数据库运行以下命令。前置条件为 Node 24、Python、Docker Compose、Chromium 和本机 OpenSSH 工具。测试会重建专用浏览器数据库。

```sh
npm ci
npm ci --prefix server/workbench
docker build -t vibe-linux:1 execution
docker build -t workbench-contract:local tests/workbench
node scripts/test-v2-db.mjs
VIBE_TEST_HANDOFF=1 VIBE_TEST_EXECUTION_IMAGE=vibe-linux:1 VIBE_INTEGRATION_TESTS=1 \
  node --env-file=work/v2-tests/.env --import tsx --test --test-concurrency=1 \
  tests/v2/execution-upgrade.test.mjs tests/v2/execution.test.ts \
  tests/workbench/linux.integration.ts execution/check-runs.mjs
bash scripts/verify-handoff.sh
# 另需 ngspice、sshd、ssh-keygen。ngspice 不在 /usr/bin 时设置 VIBE_DOMAIN_NGSPICE_ROOT
VIBE_DOMAIN_SSH_TESTS=1 VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env \
  --import tsx --test tests/domain/ssh.test.ts
node scripts/test-v2-db.mjs --down
```

### 再加 pandas 和绘图工具

在新版组合中用空容器运行模板，再使用原卷添加两项工具。先核对命令差异再提交安装，五个模块分别通过版本验证。用本次 Notebook 生成的 bar.inp 在五种载荷下重新运行 ccx。每次只改变四个节点的载荷，重新读取四个位移。下图表明在文件输出精度内，数值结果与解析曲线重合，零载荷点按绝对误差检查。

![CalculiX 与解析解的五点比较](evidence/comparison.png)

[导出数据](evidence/points.csv) · [载荷计算脚本](evidence/sweep.py) · [本次使用的求解器输入](evidence/bar.inp)

```sh
python3 execution/manifest.py --template fem --mode container > base.json
python3 execution/manifest.py --base base.json --suggest '再加 pandas 和绘图工具' --diff > proposed.json
```

把 manifest 的 mode 调整为实际运行方式，审核并应用 proposed.json。在空目录中放入上方的 bar.inp 和 sweep.py，用该环境的 Python 运行 `python sweep.py`，生成 points.csv 和 comparison.png。再用 examples/plot.py 可以从这份 CSV 生成标准的 chart.png。脚本针对本例材料、网格和加载格式，不能直接套用于其他模型。
