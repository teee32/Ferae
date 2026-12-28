# Ferae 浏览器接入示例

这是一个独立的 API v1 调用示例。使用原生 ES 模块和 `@ferae/client` 1.0.1，页面没有框架、编译器或产品应用依赖。示例真实注册账号、写入项目、上传资料、保存个人记录和发布产物。建议在允许这些操作的独立测试项目中使用。

## 安装与启动

需要 Node.js 24、现代浏览器、支持用户验证的 Passkey 和可访问的 Ferae 1.0 服务。请向部署方取得 API 的可信 origin、前端允许的 origin，以及首位账号的初始化凭据或邀请令牌。已有账号直接登录。下列例子使用两个本地端口。

| 设置 | 值 |
| --- | --- |
| 后端的 `PUBLIC_ORIGIN` | `http://localhost:4333` |
| 后端的 `WEBAUTHN_RP_ID` | `localhost` |
| 后端的 `FERAE_CLIENT_ORIGINS` | `http://localhost:4334` |
| 后端的 `RUN_WORKER` | `true`，用于消费解析、Agent 和工作流任务 |
| 示例页的 `FERAE_ORIGIN` | `http://localhost:4333`，只填 origin，不加 `/api/v1` |
| 示例页的 `FERAE_EXAMPLE_ORIGIN` | `http://localhost:4334` |

把发行包放入空目录，在这个目录执行以下命令。无需克隆 Ferae 或访问内部源码。

```sh
npm init -y
npm install ./ferae-client-1.0.1.tgz ./ferae-browser-examples-1.0.1.tgz
export FERAE_ORIGIN=http://localhost:4333
export FERAE_EXAMPLE_ORIGIN=http://localhost:4334
node node_modules/@ferae/browser-examples/probe.mjs
node node_modules/@ferae/browser-examples/serve.mjs
```

打开 `http://localhost:4334`。如果手头是本示例的源文件目录，在该目录安装 `npm install /path/to/ferae-client-1.0.1.tgz` 后，设置相同的两个环境变量并运行 `npm start`。首次安装需要 npm 依赖源或已有缓存。启动后浏览器只连接本页与配置的 API，不从外部站点下载脚本。

- `serve.mjs` 仅监听 `127.0.0.1`。默认 API 是 `http://localhost:3000`，页面默认是 `http://localhost:4334`。使用其他本地端口时相应更新后端允许列表。localhost 和 127.0.0.1 不能混用为同一个浏览器来源。
- 部署到 `https://read.example.org` 时，可以使用 `FERAE_EXAMPLE_ORIGIN=https://read.example.org`、`PORT=4334`，让该域名的 HTTPS 代理转发到回环端口并保留 Host。后端可为 `https://api.example.org`，需要同协议、同站点、匹配的 RP ID 与明确允许的 origin。也可让两个 origin 相同并在代理上将 `/api/v1` 转到后端。不要为联调放开任意站点。
- 服务地址由启动者指定。页面不从用户输入、URL 查询参数或第三方消息选择接收凭据的 API 主机。不要通过环境变量或源文件给浏览器注入用户密钥。

## 只使用 HTTP 或 fetch

下面两个程序都可以从已安装的包里单独复制。`probe.mjs` 还需要其同级的 `public/http.js`。curl 及 Node.js 进程不继承浏览器 Cookie，`signed_in: false` 只说明当前进程未登录。

```sh
sh node_modules/@ferae/browser-examples/http.sh "$FERAE_ORIGIN"
node node_modules/@ferae/browser-examples/probe.mjs "$FERAE_ORIGIN"
```

`http.sh` 展示三个原生 HTTP GET。`public/http.js` 的 `probe` 检查服务身份和 API 版本。浏览器中 `myProjects` 先请求 `GET /api/v1/auth/me`，只在有会话时把该会话的 `X-CSRF-Token` 发送到同一个服务的 `GET /api/v1/projects`。它处理 HTTP 错误与 AbortSignal。正式注册、登录、解锁和会话切换由 SDK 完成。不要将浏览器 Cookie 导出给命令行。

## 跑通无模型流程

1. 确认顶部服务地址、版本与“服务能力”。“注册”会按服务器的实际初始化状态使用初始化凭据或邀请令牌。完成设备验证后核对账号名与角色。选择“退出登录”，再点“登录”验证 Passkey。刷新时从正式身份接口恢复会话。
2. 输入项目名称，点“新建项目”。也可以选择一个可写、未归档的项目并打开。界面会以项目 ID 进一步查询能力和写入权。检索和私人记录不会因为项目共享而跳过权限检查。
3. 点“上传示例 Markdown”，或选择本地文件后点“分片上传”。页面分开显示本地校验、服务端接收字节和分片数。服务端分片大小由能力接口返回。要观察多片，选择大于这个值的受支持文件。小文件走同一协议。只收到上传完成回执时，仍需等解析任务成功。
4. 在校验或传输中点“停止等待”会暂停，之后选择待恢复项并点“继续上传”。重新打开页面时先打开原项目，再选择同一个原文件和待恢复项。SDK 按服务器已确认的分片续传并校验内容。点击“取消上传”会请求放弃这一次上传。解析开始后，停止等待只会结束本地观察，可回到列表刷新资料。
5. 点击“读取原文”并选择一个原文块。可以分页或下载所选修订的原件。先保存 67%，再保存 24%，刷新并重新打开同一资料，位置应为 24%。输入笔记后点击“添加笔记”，也可点击“标注所选块”。标注保留原始 locator、原文块 ID 和修订，预览引句最多取前 300 个字符。用 `turbine` 检索示例，检查返回的引句、来源修订与定位。
6. 点“保存示例 CSV”和“启动 Agent”。`csv.stats` 对两行数据做统计，`reading` 的均值应为 3。核对任务目标、统计结果和来源后，选择“同意生成报告”或“取消任务组”。报告由 `research.report` 生成。确认绑定当时的任务组修订，遇冲突需重新查看。可下载已封存的 Agent 报告。
7. 点“运行发布工作流”。输入是上一步的报告版本。首次可选择“取消服务器任务”，确认终态为 `cancelled`。重新启动工作流，逐项检查操作、输入、结果、操作摘要和事件游标，再选择“同意发布到项目”。只有确认后成功发布的产物才显示下载操作。下载前核对项目、版本和 SHA-256。

工作流平时使用 `queued`、`running` 等状态。`queued` 与 `progress.stage = waiting_approval` 同时出现表示等待批准，不应盲目重试。复制任务组 ID 或工作流任务 ID 后可以在重新打开同一项目时填回，分别点“查看任务组”或“查看工作流”恢复状态。不要把二者的 ID 混用。任务执行审批、节点确认和发布确认是不同操作。示例使用可直接运行内置工具的项目，不会绕过更严格的项目执行审批规则。

## 可选的模型提问与 SSE

仅在确认当前资料可发送给目标模型服务时继续。使用 OpenAI 兼容服务时，后端管理员需将其精确 origin 配入 `MODEL_ALLOWED_ORIGINS`，例如 `https://model.example.org`。这与访问 Ferae 的浏览器允许列表分开。部署地址需能从后端实际到达。聊天调用可能产生费用。

- 已有执行许可时，打开资料并选择聊天模型，点“用现有授权提问”。核实模型、修订和资料，确认发送。未获许可时检查 `authorization_required`。不要为消除此错误自动发放权限。
- 从零开始时，展开“创建个人保险箱和 OpenAI 兼容配置”。启用新密码并将只显示一次的保险箱恢复密钥交给本人离线保管。填写模型基础地址，例如 `https://model.example.org/v1`，再输入模型 ID 与密钥，点击“加密保存配置”。登录不能替代这一步的本地加密。
- 刷新页面后打开项目，点“查看本项目问答”可重读自己仍有权查看的记录。已经撤销模型执行许可时也能查询，无需再次提问。
- 选择该配置，点“确认短期授权并提问”。返回不会创建许可。确认后，SDK 向 Ferae 提交可供执行的密钥，授权当前个人模型修订，到期时间在确认框展示。3 分钟短期许可没有单个文档或调用次数限制。本次请求通过 `document_ids` 限定检索资料，实际证据以响应中的修订和原文块为准。
- `POST /api/v1/conversations/stream` 使用 SSE。进度阶段不是答案，收到 `complete` 后展示答案和可定位引用。服务可能返回无证据、模型错误或中断，不会补造内容。断开后不要自动重发可能计费的请求。
- `finally` 尝试撤销本次创建的许可。本地取消不会阻止这一清理。浏览器崩溃、网络中断或账号切换仍可能阻止撤销，应在原账号的 `GET /api/v1/grants` 核实，必要时使用 `DELETE /api/v1/grants/{id}`。示例不撤销既有许可。“锁定本地保险箱”只清除本地解锁状态。刷新或锁定后，已有密文仍在服务器，示例没有完整的保险箱管理界面。

## 阅读和复用代码

| 文件 | 责任 |
| --- | --- |
| `serve.mjs` | 只向本页提供白名单内的静态文件和公开 origin 配置。SDK 与散列 Worker 按已安装包解析 |
| `public/http.js`、`http.sh`、`probe.mjs` | 无 SDK 的 HTTP 与 fetch 例子 |
| `public/flows.js` | 独立的资料、阅读、检索、Agent、审批、流式事件和产物下载函数。迁入自己的打包器时将首行模块路径换成 `@ferae/client` |
| `public/app.js` | 真实按钮、权限、会话切换、内存状态、取消、保险箱和显式授权 |
| `public/index.html`、`public/app.css`、`public/sample.md` | 展示调用顺序、进度和结果，提供无密钥的阅读材料 |

页面只保留本次打开期间的选择和订阅。不会将凭据、密钥、CSRF 或文件写入浏览器持久存储。演示中的写操作只在用户点击时发起。遇到断线，先依据原项目、上传项、任务组或任务 ID 查询状态。实现持久重试的应用需要在第一次提交前保存各操作的幂等键和对应输入，保证同一逻辑提交使用原键，不可复用来发送不同内容。

| 错误或状态 | 下一步 |
| --- | --- |
| `TypeError`、预检失败、`ORIGIN_REJECTED` | 检查两个 origin、可信代理、Cookie 许可、HTTPS 或 localhost 条件 |
| `NotAllowedError` | 设备取消或无法完成验证。检查安全上下文、RP ID 和凭证后重新发起 |
| `SESSION_CHANGED`、401 | 清除旧账号界面并重新检查会话。需要时重新登录 |
| 403、404 | 重新检查资源、权限与项目范围。不可自动改选其他项目 |
| 409、`workflow_changed` | 重新获取当下版本和审批预览，保留草稿，等待用户重新核对 |
| `failed`、`partial`、`cancelled` | 查看具体任务和节点状态。不要将任务创建或收到取消回执当成成功终态 |
| `model_auth_failed` | 上游模型拒绝凭据或权限，检查模型访问权并重新配置 |
| `stream_interrupted` | 用任务 ID 重新读取状态。对话请求不能从任务事件游标续传 |

## 只用浏览器管理个人记忆

按上方命令安装同一个开发包内的两个压缩包。首次在主页注册后，点“管理本人的长期记忆”，或直接打开 `http://localhost:4334/memory.html` 使用 Passkey 登录。请使用隔离测试账号，查看当前许可和设置后自行决定是否开启。页面不会创建提供商、颁发授权或调用外部模型。

1. 点击“开启记忆”，输入“我喜欢先说明推导再列出结论”，保存候选。试着预览“推导”，候选不会参与召回。
2. 核对来源并确认，重复预览，刷新后应能看到同一条偏好。清空、切换或退出账号后页面不应继续显示旧内容。
3. 保存一次更正，在另一浏览器里拿旧版本操作，检查冲突。重新读取后按需“整理一批”，查看任务 ID 和异步状态。遗忘后重新读取并验证无法召回。

`public/memory.html` 与 `public/memory.js` 只依赖已安装的 SDK、同站的 `/config.json` 和样式表，可以单独复用。完整应用还需要分别展示分享、跨项目、任务学习与模型修订许可。个人设置属于账号，开启或暂停会影响该账号在其它设备上的后续请求。已有模型许可时，适用的后续问答可能自动带入偏好。
