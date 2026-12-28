# 前端开发者指南

Ferae 是可自托管的研究、知识与 AI 工作平台。应用通过版本化 API 管理资料、运行任务和核对证据。可以用原生浏览器、任意界面框架或其他语言实现自己的客户端。接入时需要可信的服务地址、公开契约、正常登录方式，以及可选的 SDK。

**[从空环境开始](quick-start.md)**　·　**[从 1.0.0 升级](upgrade-1.0.1.md)**　·　**[交给 AI 编程代理](AI-INTEGRATION.md)**　·　**[查公开 API](../api/README.md)**　·　**[运行独立示例](../../examples/browser/README.md)**

## 第一轮开发

1. [快速上手](quick-start.md) 从空实例注册用户，建立第一个项目，读一份 Markdown 并取得可下载报告。前半程无需模型。
2. [对象关系与生命周期](concepts.md) 帮你确定每个页面应保存哪些 ID、版本和游标。[客户端架构](architecture.md) 说明宿主、职责、路由、缓存和账号隔离。
3. [接入 TypeScript SDK](sdk.md) 串联真实调用。已有服务可在空目录[安装本地发行包](../sdk/README.md)。使用其他语言时从 [HTTP 方法目录](../api/operations.md)、[原生 fetch](../../examples/browser/public/http.js) 和 [curl](../../examples/browser/http.sh) 开始。
4. [兼容与能力发现](compatibility.md) 说明如何适配服务器版本和可选组件。上线前按[验收清单](testing.md)验证身份切换、权限变化、断网、刷新、并发与失败恢复。

## 按页面查找

| 要开发的功能 | 从这里开始 |
| --- | --- |
| 登录、注册、Passkey、设置、邀请、找回账号、反向代理 | [认证和会话](authentication.md) |
| 管理后台、项目角色、资源可见性、失权后的处理 | [权限和管理](permissions.md) |
| 加密保险箱、共享密钥、模型、临时执行、长期许可、撤权 | [模型与凭据](vault-and-credentials.md) |
| 项目、子项目、共享资料、协作笔记和成员 | [工作区和项目](projects.md) |
| 资料库、分片、断点续传、批次、解析、索引、原件下载 | [上传与资料管理](uploads.md) |
| PDF、EPUB、Markdown、LaTeX、Office、进度、标注、选区、源码编辑 | [阅读器和定位](reading.md) |
| 全文、语义、混合检索、证据回跳、个人阅读路径 | [检索与引用](search.md) |
| 选择提供商、提问、流式结果、历史、资料分析 | [问答与分析](conversations.md) |
| 个人偏好、Agent 身份、临时对话、召回解释、共享和遗忘 | [长期记忆](memory.md)、[已有客户端变化清单](memory-changes.md)、[双用户示例](../../examples/memory-notebook/README.md) |
| 研究会话、来源核验、图谱、知识条目、项目约束、版本溯源 | [科研工作区](research.md) |
| 工具、Agent、协作、审批、产物、版本、修改保护 | [Agent 工作台](agents.md) |
| 流程编辑器、运行、确认、局部重跑、个人方法和模板 | [工作流](workflows.md) |
| 任务中心、日志、SSE、断线恢复、取消和重试 | [事件与任务](events-and-streaming.md) |
| Linux、外部 Agent、原生编辑器、MCP、独立 Workbench | [执行环境与其他宿主](extensions.md) |
| 安装、审核、启停插件，托管可选界面 | [扩展接入](extensions.md) · [前端宿主包](extension-host.md) · [插件作者指南](../plugins/README.md) |
| HTTP 与业务错误、超时、冲突、授权失效 | [异常处理与排查](errors.md) · [错误码索引](../api/error-codes.md) |

## 查契约

| 查什么 | 对应材料 |
| --- | --- |
| 主服务的路由、操作名、字段、枚举、权限 | [OpenAPI](../openapi.json) · [接口目录](../api/operations.md) · [字段字典](../api/fields.md) |
| 请求体和参数如何组装 | [按操作查示例](../api/requests.md) · [可执行的业务函数](../../examples/browser/public/flows.js) |
| 任务和对话如何流式返回 | [事件契约](../api/events.json) · [使用规则](events-and-streaming.md) |
| 独立 Workbench 的身份、路径和事件 | [Workbench 契约](../../workbench/openapi.json) · [独立接入方式](extensions.md#独立-workbench) |

主服务路径默认以 `/api/v1` 开始。教程在开头注明是否省略前缀。登录后从同一 API 主机取 `GET /api/v1/openapi.json` 核对部署契约。主服务的浏览器会话、外部访问令牌和 Workbench 的 Bearer 分别绑定不同的权限范围。不要跨主机发送或自动交换凭据。
