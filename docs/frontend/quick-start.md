# 从空实例到第一份可复核的报告

[前端指南](README.md) · [浏览器示例](../../examples/browser/README.md) · [接入自己的页面](sdk.md) · [排错](errors.md)

用浏览器完成注册、上传、检索、批注和一次带审批的计算。前四节不需要模型、API Key 或外部账号。最后两节可选。所有操作都会提交给页面顶部显示的服务，请用独立测试实例和演示资料。

## 1. 启动或连接

### 自己在 Linux 启动

需要 Git、Node.js 24、npm、可使用 Compose v2 的 Docker。首次运行需从 npm 及容器仓库取得依赖和 `pgvector/pgvector:pg17`。浏览器使用支持 Passkey 和用户验证的近期 Chromium、Safari 或 Firefox，且要能使用设备锁或安全密钥。以下命令在浏览器所在的机器运行，端口仅绑定回环。

```sh
git clone https://github.com/1GggG1/Ferae.git ferae
cd ferae
npm ci
npm ci --prefix sdk/client
npm run build --prefix sdk/client
npm run sandbox -- --example --fixture
```

已有源码时从 `npm ci` 开始。保持最后一个进程运行。打开 [http://localhost:4334](http://localhost:4334)。API 在 `http://localhost:4333`。试用脚本会为这次运行创建独立的 PostgreSQL 和文件目录，打包并在临时工程中安装 SDK 和示例。首次初始化凭据在终端提示的 `First owner registration file` 文件内。仅在自己机器上打开，复制到示例注册框，不要贴到聊天、脚本或日志。

| 选项 | 结果 |
| --- | --- |
| `npm run sandbox` | 只启动临时数据库、API 和任务处理器，允许你自己的 `http://localhost:4334` 应用。只需根目录 `npm ci` |
| `--example` | 启动示例站点。先按上述步骤构建 SDK |
| `--fixture` | 增加本机 OpenAI 兼容测试服务，仅验证授权、协议、事件和引用。无真实推理 |
| `--release` | 从已完成 `npm run build` 的发布目录启动，默认从 TypeScript 运行 |
| `--api-port 4433 --client-port 4434 --model-port 4435 --db-port 55469` | 有占用时一次换成不同空闲端口。默认依次为 4333、4334、4335、55449 |

### 已有测试服务

从维护者取得 API origin、获准的前端 origin、SDK 和示例包、初始化凭据或邀请。若有现成账号，只需其 Passkey。在空目录按[示例安装说明](../../examples/browser/README.md#安装与启动)执行 `npm install` 和 `serve.mjs`。只开发自有客户端时安装 `ferae-client-1.0.1.tgz` 即可。不要在公共 Registry 猜测同名包。前后端不同源时检查[允许列表、Cookie、RP ID](authentication.md)，服务地址只填 origin。

## 2. 核对版本和身份

在另一个终端执行下面的命令。非默认地址需相应替换。

```sh
api=http://localhost:4333
curl -fsS "$api/health"
curl -fsS "$api/api/v1/system/status"
curl -fsS "$api/api/v1/system/capabilities"
curl -fsS "$api/api/v1/auth/me"
```

| 检查 | 空试用实例的预期结果 |
| --- | --- |
| 存活 | `{"status":"ok"}`。若检索或执行异常，继续检查对应功能 |
| 初始化 | `initialized=false`、`registration="bootstrap"`、`rp_id="localhost"`、`public_origin="http://localhost:4333"` |
| 能力 | `product="Ferae"`、`version="1.0.1"`、`api_versions=["v1"]`、`contract_version="2.1.1"`、`scope="anonymous"`，另有文件、分片、事件及入口信息 |
| 身份 | `{"user":null,"csrf_token":null}`。终端与浏览器的会话相互独立 |

在示例页输入显示名和一次性凭据，点“注册”，在设备上完成验证。首次用户的角色应为 `owner`。已初始化的服务会要求邀请，新成员使用自己的邀请注册。点“退出登录”再点“登录”，确认仍是同一个用户。刷新后应由 `GET /api/v1/auth/me` 恢复登录态。SDK 自动处理会话和 CSRF。切换账号要清除前一个人的页面及缓存。

## 3. 资料库和阅读

1. 填入项目名“燃机研究”，点“新建项目”。页面展示项目 ID 和写权限。恢复已有项目时从下拉列表选择并点“打开项目”。登录后再次请求能力会得到 `account`，传入 `project_id` 后还会得到 `project`。
2. 点“上传示例 Markdown”。也可选择自有 Markdown 或带文本的 PDF 后点“分片上传”。观察已确认字节和解析任务，等待 `succeeded`。文件传完和解析完成是两个阶段。分片、断线、恢复、批量进度与索引状态见[上传队列](uploads.md)。
3. 选中资料，点“读取原文”。示例应能读到 `Gas turbine`。选择一个原文块，下载原件核对，先保存 67% 再保存 24%。输入一条笔记，点“添加笔记”，再点“标注所选块”。
4. 用 `turbine` 检索。核对返回的引句、修订和原文块。刷新页面，重新打开原项目和资料，应看到 24% 和已保存的记录。[阅读](reading.md)介绍格式引擎与冲突处理，[检索和引用](search.md)说明如何回到引用的原始修订。

## 4. 运行无需模型的任务并回看历史

1. 点“保存示例 CSV”，再点“启动 Agent”。确认任务组展示 `waiting_approval`，`reading` 列的均值为 3。记下任务组 ID，审阅来源和工具，点“同意生成报告”。达到 `succeeded` 后点“下载 Agent 报告”。
2. 点“运行发布工作流”，复制工作流任务 ID。审批之前可点“取消服务器任务”，反查到 `cancelled` 才算取消成功。再运行一次，保留新的 ID。
3. 刷新后重新打开项目，分别填回任务组 ID、任务 ID，点“查看任务组”和“查看工作流”。核对仍在等待的特定发布动作，点“同意发布到项目”。等待成功后“下载已发布产物”。如果版本有变化，重新查看并确认。
4. 在自己的页面用[任务中心和事件](events-and-streaming.md)恢复任务，用[产物接口](agents.md)按版本取回原件。示例主动要求选择项目，避免账号切换后错误恢复上次的私有上下文。

## 5. 可选的流式问答

仅对带 `--fixture` 的本地实例按以下方式试用。打开刚才的 Markdown，在“模型与流式提问”展开设置，使用新建的测试密码创建个人保险箱。模型地址用终端 `Protocol fixture only` 一行列出的 URL（默认 `http://127.0.0.1:4335/v1`）。模型 ID 填 `fixture-chat`，模型密钥来自本次终端显示的 `Local fixture key file`。点“加密保存配置”。不要输入真实服务密钥。

先选择“用现有授权提问”，未经授权时应看到 `authorization_required`。再点“确认短期授权并提问”，审阅模型、资料和有效时间后同意。正常会看到检索、生成、校验和完成事件，显示答案和来源。示例随后尝试撤权，检查结果。刷新后打开原项目，点“查看本项目问答”。历史记录只含自己仍可查看的回答。切换到真实提供商需要运维允许服务来源，并由用户重新决定[凭据和授权范围](vault-and-credentials.md)。

## 6. 转到自己的客户端并结束试用

要复用上面的流程，先看[带类型的调用顺序](sdk.md)。完整按钮逻辑在 [app.js](../../examples/browser/public/app.js)，业务调用在 [flows.js](../../examples/browser/public/flows.js)，原生 fetch 在 [http.js](../../examples/browser/public/http.js)。示例包内的文件布局相同。以 `GET /api/v1/openapi.json` 或随附的[公开契约](../openapi.json)为准。

| 现象 | 首先检查 |
| --- | --- |
| 端口占用、启动退出 | Docker、Compose、Node 版本和端口。示例缺 `dist/browser.js` 时重建 SDK |
| 登录弹窗未出现或 `NotAllowedError` | 安全上下文、设备凭证、用户点击、RP ID。保持浏览器使用 `localhost` |
| 预检失败、403 | 协议、主机、端口、允许列表和当前账号权限。浏览器跨源需 `credentials: 'include'` |
| 卡在排队、未找到原文 | 工作进程是否在运行，是否还需审批或授权，所选修订是否解析完成 |
| 409 或流中断 | [错误与恢复](errors.md)和[事件规则](events-and-streaming.md)。先查服务器状态，再决定是否重新提交 |

停止本次试用请在运行 `sandbox` 的终端按 Ctrl+C，等待 `Cleaned disposable resources`。数据库、上传和临时凭据一并删除。浏览器或系统凭证管理器中为该临时账号新建的 Passkey 可自行移除。连接既有实例时关闭示例进程只会关闭示例站点，账号和业务数据仍归该实例管理。
