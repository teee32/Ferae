# Ferae 接入示例

首次接入从[独立浏览器示例](browser/README.md)开始。它只依赖已安装的 `@ferae/client`、现代浏览器和 Node.js 内置 HTTP 模块。后端镜像不需要它。也可以只用 [curl](browser/http.sh) 或[原生 fetch](browser/probe.mjs) 检查服务。

| 希望验证的内容 | 从哪里开始 |
| --- | --- |
| 服务版本、能力、登录、当前用户、创建和打开项目 | [浏览器连接和账号操作](browser/public/app.js)、[原生 HTTP 请求](browser/public/http.js) |
| 资料列表、分片与恢复进度、原件、原文块、阅读位置、笔记、标注、检索 | [独立调用函数](browser/public/flows.js) 的 `documents` 至 `finishUpload` |
| Agent、人工确认、工作流审批、服务器任务取消、下载产物 | [独立调用函数](browser/public/flows.js) 的 `prepareCsv` 至 `artifact`，配合[操作步骤](browser/README.md) |
| 模型配置、短期授权、SSE 进度、答案及引用 | [授权和提问](browser/public/app.js) 的 `question`，及 [SSE 消费](browser/public/flows.js) 的 `ask` |
| 个人偏好、来源、双用户协作和撤回 | [札记与独立验收](memory-notebook/README.md)，需要完整的 `client:kit` 开发包 |
| 正式协议、其他语言和 SDK 类型 | [前端接入文档](../docs/frontend/sdk.md)、[SDK](../docs/sdk/README.md)、[OpenAPI](../docs/openapi.json) |

## 从仓库构建本地发行物

在根目录使用 Node.js 24 和 npm。下面把两个包放在同一个新目录。npm pack 仅产生本地文件。

```sh
out="$(mktemp -d)"
npm ci --prefix sdk/client
(cd sdk/client && npm pack --pack-destination "$out")
(cd examples/browser && npm pack --pack-destination "$out")
printf '%s\n' "$out"
```

将两个 tgz 交给接入者即可。已有 tgz 的接入者直接按[安装与启动](browser/README.md)操作。示例运行时不访问项目源码、开发服务器或远程脚本。

## 自动验收

在隔离测试机上安装仓库依赖和 SDK 构建依赖，准备 Docker Compose、curl 和 Chromium。若 Chromium 不在常见位置，可以设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`。以下命令使用最新构建的 SDK。

```sh
npm ci
npm ci --prefix sdk/client
npm run build --prefix sdk/client
node scripts/test-browser-examples.mjs
```

[验收脚本](../scripts/test-browser-examples.mjs)在临时空目录安装两个打包文件，启动隔离 PostgreSQL、后端、静态页面和仅回环可访问的协议测试模型。端口分别为 55449、4333、4334、4335。脚本使用 Chromium 虚拟认证器完成正式注册和登录。主流程会真实提交资料、批注、Agent、工作流、临时授权和一次模型提问。额外的多分片用例放慢第二片的开始时间，验证暂停、页面刷新、重新选择文件、继续传输和逐字节比对下载文件。模型验收覆盖协议、授权、引用和异常处理，不能据此判断商业模型质量或外部服务可达性。

所有测试数据和数据库卷仅供本次运行，正常退出会清理。不要指向生产服务或共享账号。请单独记录各阶段结果、测试环境和失败的请求路径，不要记录表单、认证载荷或密钥。

## 现有的外部客户端和专项示例

| 专项 | 入口 |
| --- | --- |
| 外部 Agent 授权和任务 | [external-agents](external-agents/) |
| Linux 执行环境 | [linux-agent](linux-agent/) |
| 独立 Agent 宿主 | [agent-harness](agent-harness/) |
| 科研计算、证据对照 | [beam-study](beam-study/)、[evidence-comparison](evidence-comparison/) |
| 人工检查点与可视化图 | [visual-workflow](visual-workflow/) |
| Vue 构建的领域扩展 | [vue-rc](vue-rc/README.md) |

这些示例各有运行前提。普通浏览器接入不需要安装它们，也无需配置外部执行环境。
