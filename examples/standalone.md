# Ferae 独立客户端样例

这一组命令用于连接已部署的 Ferae。它们覆盖项目文件、固定版本的证据、梁计算、逐节点复核、外部 Agent、MCP 和独立 Workbench。首次试用请选择可写的试验项目，算例会在项目中创建真实数据与任务。客户端机器只需要 Node.js 24、npm 和获准使用的服务地址。

## 取得独立工程

交付方从仓库根目录执行以下命令。若已在同一版本构建过公开 SDK，可以跳过前两行。目标必须是一个全新的目录，父目录需已存在。

```sh
npm --prefix sdk/client ci
npm --prefix sdk/client run build
node examples/export.mjs ../ferae-examples
```

导出命令按清单复制代码、两份原样摘录和说明，把仓库内的类型与兼容入口换成 `@ferae/client` 的公开导出。它在本地打包 SDK 并打印文件名和完整性摘要，不会发布 npm 包。请核对并传递新目录中的文件。只从刚导出的目录制作交付包，避免夹带后续生成的数据和凭据。

接收方将目录放到任意独立位置，无须保留仓库或数据库。以下命令均在独立工程根目录运行。

```sh
npm install --ignore-scripts
npm run typecheck
npm test
npm run build:beam
```

首次安装生成 `package-lock.json`。为复现同一组依赖，保留锁文件和本地 SDK 压缩包，后续使用 `npm ci --ignore-scripts`。测试只用本机临时 HTTP 服务核对传输、授权边界和旧变量兼容性。浏览器算例的部署与两次计算核验见[独立悬臂梁对比页](./beam-study/web/README.md)。

## 选择身份和地址

| 使用者 | 应提供的材料 | 用途 |
| --- | --- | --- |
| 受信任的个人终端 | 会话文件、项目编号、服务源地址 | 文件、证据、工程计算、工作流、签发与撤销授权 |
| 外部 Agent 或 MCP 客户端 | 一枚有期限且受限的外部令牌、固定输入版本和服务源地址 | 已获准的工具和结果 |
| 独立 Workbench 客户端 | 该宿主单独签发的令牌、工作区编号及其源地址 | 工具、模板、会话和可选的模型调用 |
| 浏览器 | 已注册的通行密钥 | 浏览器管理 HttpOnly 会话，由 SDK 处理登录和防跨站请求令牌 |

这些凭据不能互换。给外部 Agent 交付单独的进程环境，只保留该次授权需要的值。不要把数据库连接、主密钥、SSH 私钥、个人会话或模型密钥发给它。不要把任何密钥写进代码、URL、命令参数、命令历史、日志、前端环境变量或浏览器存储。会话由可信登录流程在受控终端提供，文件只含当前会话值，权限设为 `0600`。请勿从浏览器复制个人 Cookie 给第三方。终端用完及时撤销会话或外部授权并清理临时文件。

```sh
umask 077
export FERAE_ORIGIN=https://api.example.org
export FERAE_SESSION_FILE="$HOME/.config/ferae/session"
export FERAE_PROJECT="$PROJECT_UUID"
node scripts/work-client.mjs tools "$FERAE_PROJECT"
```

先把示例值换成实际配置。源地址仅含协议、主机和可选端口，不带路径、末尾斜线、用户名或查询参数。HTTP 限本机 `localhost`、`127.0.0.1` 和 `[::1]`。默认以服务源地址作为 Origin。只有在受信部署确实分开连接地址与公开源时才另设 `FERAE_PUBLIC_ORIGIN`，它必须是后端允许的源。不要关闭重定向限制。

现在统一使用 Ferae 名称。原命令与 `VIBE_*` 设置继续兼容。同名变量优先读取 `FERAE_*`，显式空值也会阻止旧值回退。凭据按新文件、新直接值、旧文件、旧直接值顺序选择，已指定但无法读取的文件会报错。`PROJECT` 与 `PROJECT_ID` 都接受，配置不一致时会拒绝执行。新会话使用 `ferae_session`，服务兼容已有 `vibe_session`。`vrc_` 是已签发外部凭据的协议前缀。用旧变量启动的脚本仍可读取旧的工作流和幂等键回执。

## 文件和任务

`scripts/work-client.mjs` 可以单独复制使用，只依赖 Node.js。它保留 `tools`、`list`、`save`、`run`、`status`、`watch`、`follow`、`cancel`、`head`、`version` 和 `get`。以下变量取自上一条 API 回执或已核对的任务记录。

```sh
node scripts/work-client.mjs list "$FERAE_PROJECT"
node scripts/work-client.mjs status "$RUN_UUID"
node scripts/work-client.mjs follow "$RUN_UUID" "$CURSOR"
node scripts/work-client.mjs version "$VERSION_UUID"
node scripts/work-client.mjs get "$VERSION_UUID" ./verified-output.csv
```

游标按原始十进制字符串传递，第一次可省略。`watch` 只连一次，`follow` 会从最后确认的游标有限重连。下载先校验长度和 SHA-256，再写入新文件，拒绝覆盖本地修改。重复提交同一份写请求时复用 `FERAE_REQUEST_KEY` 中的 UUID。更改输入后使用新的请求键。

## 工程、证据与工作流

```sh
node --import tsx examples/beam-study/run.ts
FERAE_REPORT="$REPORT_UUID" node --import tsx examples/beam-study/run.ts
node --import tsx examples/evidence-comparison/run.ts
node --import tsx examples/visual-workflow/run.ts
FERAE_WORKFLOW_RUN="$JOB_UUID" node --import tsx examples/visual-workflow/run.ts
```

梁算例需要 `beam.solve`、`plot_csv` 和运行中的工作进程。默认对比 40 与 44 mm。可设 `FERAE_WIDTH_MM` 修改第二个宽度，或单独用 `FERAE_MODEL_VERSION` 选择已有输入版本。打开旧报告使用 `FERAE_REPORT`，不要同时提供模型和报告。

证据算例会上传两份随附摘录，核对对应版本中的原文、来源定位、内容哈希和索引指纹，保存私有研究草稿。已有两篇指定原版 PDF 时，可以追加 `--pdf-revisions PLANCK_DOC PLANCK_REV SHOES_DOC SHOES_REV`，四个参数必须是对应文档与修订的 UUID。原稿版本不符合预期时停止。摘录用于复核论文报告的数值，没有复算原始观测。

工作流首次启动会打印任务编号。再次指定相同编号只查看当前状态。核对输出中的操作、输入、策略与授权后，才可手动运行打印出的 `--approve 游标:摘要` 命令。确认仅覆盖一个等待节点。若任务已推进，请重新读取。节点需要项目许可时，先向负责人申请指定操作的许可。

可选的模型样例 `node --import tsx examples/beam-study/agent.ts` 需要选定的 `FERAE_MODEL_VERSION`、可信的兼容 Chat Completions 基地址 `FERAE_WORKBENCH_MODEL_URL`、模型名 `FERAE_WORKBENCH_MODEL` 和按需使用的 `FERAE_WORKBENCH_MODEL_KEY_FILE`。旧的无前缀 `WORKBENCH_MODEL_URL`、`WORKBENCH_MODEL`、`WORKBENCH_MODEL_KEY` 仍可用。程序只让模型选择一次预授权的无参操作。项目文件、会话和计算结果不会发送给模型。没有模型时请直接使用确定性算例。

## 外部授权、MCP 与 Linux 执行

签发方在个人终端选定有权读取的 CSV 版本。以下命令将权限限制为该输入、指定的绘图工具和 SVG 输出，有效期一小时。输出只包含客户端编号、到期时间和令牌文件路径。

```sh
FERAE_INPUT_VERSION="$CSV_VERSION" FERAE_REQUIRE_APPROVAL=1 node --import tsx examples/external-agents/authorize.ts
```

通过受控渠道将令牌文件交给被授权方。在单独的干净环境中提供 `FERAE_ORIGIN`、`FERAE_EXTERNAL_TOKEN_FILE` 和相同的 `FERAE_INPUT_VERSION`。运行 `node --import tsx examples/external-agents/chart.ts`。如返回待批编号，等待负责人审批，再设置 `FERAE_APPROVAL_ID` 并重试。保留提交时打印的幂等键。中断后按相同输入和 `FERAE_REQUEST_KEY` 恢复。通过 MCP 分页下载的 SVG 在长度、版本和摘要全部一致时才写入 `work/`。使用完毕，由签发方运行 `node --import tsx examples/external-agents/authorize.ts revoke "$CLIENT_UUID"`。

Linux 样例需要另行签发允许 `beam.solve` 及 `beam-result` 的授权。先列出允许的工具，再按回执填写 `FERAE_ENVIRONMENT` 和 `FERAE_TOOL_VERSION`，并指定获准的梁模型 `FERAE_INPUT_VERSION`。客户端只能选择宿主已登记的执行环境。

```sh
node --import tsx examples/linux-agent/run.ts list
node --import tsx examples/linux-agent/run.ts request
FERAE_APPROVAL_ID="$APPROVAL_UUID" node --import tsx examples/linux-agent/run.ts run
node --import tsx examples/linux-agent/run.ts get "$RUN_UUID"
node --import tsx examples/linux-agent/run.ts cancel "$RUN_UUID"
```

仅在需要审批时申请并传入获批编号。最后一行供取消仍在运行的任务时单独使用。取消后重新查询终态。

## 独立 Workbench

该样例连接安装了 `axial_stress` 与 `measure` 模板的可信宿主。若从源码进行本机联调，宿主管理员可在仓库根目录运行 `node --import tsx domain-sdk/examples/specimen-host/serve.ts`。它只监听回环地址，使用内存数据库，打印本次的地址、工作区编号和私有令牌文件路径。停止时删除令牌文件。源码中的 `node --import tsx examples/agent-harness/run.ts` 仍支持不带宿主配置的原始自包含演示。

在独立工程的干净终端设置 `FERAE_WORKBENCH_ORIGIN`、`FERAE_WORKBENCH_SPACE` 与 `FERAE_WORKBENCH_TOKEN_FILE`，执行 `node --import tsx examples/agent-harness/run.ts`。每次试验使用新工作区。应看到 30 MPa 的直接计算、截面改变前后约 33.33 与 25 MPa 的报告，以及超限拒绝。模型由宿主选择并持有密钥。只有宿主提供模型时才在客户端设置同名的 `FERAE_WORKBENCH_MODEL`，从而增加单次问答和两次独立会话对固定旧版、新版的复核。没有配置模型时，程序会明确报告未运行这些步骤。
