# Ferae 公共接口

[开发者指南](../frontend/README.md) · [第一个项目](../frontend/quick-start.md) · [独立示例](../../examples/browser/README.md)

| 需要解决的问题 | 查阅材料 |
| --- | --- |
| 一个页面先调什么接口，怎样获得前置 ID | [对象关系和生命周期](../frontend/concepts.md)、[功能教程](../frontend/README.md) |
| HTTP 方法、完整路径、操作名、权限、参数和成功响应 | [按功能查找接口](operations.md) |
| 字段的类型、必填、可空、单位、枚举及语义 | [字段字典](fields.md)、[请求示例](requests.md) |
| 发生冲突、授权失效或失败 | [错误处理](../frontend/errors.md)、[错误码索引](error-codes.md) |
| 事件名称、数据 Schema、游标、恢复方式 | [流式接入](../frontend/events-and-streaming.md)、[事件清单](events.json) |
| 生成其他语言的客户端 | [主服务 OpenAPI 3.0](../openapi.json)、[Workbench OpenAPI 3.1](../../workbench/openapi.json) |
| 接入 TypeScript | [SDK 指南](../frontend/sdk.md)、[版本策略](../frontend/compatibility.md) |

## 先确认宿主与身份

| 调用方 | 地址与身份 | 数据范围 |
| --- | --- | --- |
| 主服务浏览器、SDK 及同一账号的其他客户端 | 主服务的 `/api/v1`，通行密钥登录后带会话 Cookie | 工作空间、项目和个人资源按实际权限返回 |
| 工作空间管理员 | 同一主服务的成员、邀请和 `/admin` 接口 | 管理账号和部署。私有项目、个人阅读和保险箱保持独立边界 |
| 外部 Agent 或命令行受托客户端 | 仅 `POST /api/v1/external/call`、`POST /api/v1/external/mcp` 使用项目签发的 Bearer | 仅令牌允许的项目、操作、预算和期限，仍需满足委托人的当前权限。请求不带登录 Cookie |
| 插件和独立扩展 | 管理者通过主服务审核包并授权。扩展只经宿主传递已许可的操作 | [扩展协议及挂载](../frontend/extensions.md)和[插件指南](../plugins/README.md) |
| Linux 环境及项目执行 | 普通客户端用 `/projects/{project}/execution`、`/runs` 等接口 | 执行代理、编译器及内部通信端点由服务端管理，不向浏览器转发系统凭据 |
| 独立 Workbench | 另一个进程及地址。除契约外使用该宿主签发的 Bearer | 独立 SQLite 工作区、账号与修订。路径前缀相同，和主服务的 PostgreSQL、会话、项目 ID 分开保存 |

工作空间管理员是 owner 或 admin。项目管理取决于 `can_manage`，保险箱管理还需该箱的管理权。服务端在每个操作及发布时复查权限，按钮显隐仅改善交互。

## 契约获取与再生成

先访问主服务 `GET /health` 与 `GET /api/v1/system/capabilities`，再在已登录会话中请求 `GET /api/v1/openapi.json`。随发行物提供的契约把服务器地址规范化为 `/`。实例在线契约使用实际服务地址。独立 Workbench 的 `GET /api/v1/openapi.json` 可匿名读取。

用完整路径在对应契约里定位操作，或搜索操作名。参数和 Schema 优先看实际部署版本。主服务的 `x-ferae-area` 表示功能领域，`x-ferae-access` 概括首要条件。`x-ferae-events` 说明事件协议，事件清单中每个 `$ref` 相对于清单所在文件解析。客户端应保存游标原文，并容忍新增事件和可选字段。

只需获得契约即可在独立 TypeScript 工程生成类型。下面的命令假定主服务契约已保存在当前目录。

```sh
npm install --save-dev --save-exact openapi-typescript@7.13.0
npx --no-install openapi-typescript ./openapi.json -o ./ferae.d.ts
```

在 Ferae 源码检出中可重复生成并验证两套契约。完整克隆后可对照首次公开版本与当前变更基线。发布前的[历史契约摘要](baselines.json)仅用于识别旧契约。

```sh
npm ci
npm run workbench:api
npm run api:generate
npm run api:check
npm run api:check:history
```

规范检查同时核对示例、事件指针、路径参数和生成文档。历史比较检查旧客户端能否继续发送原请求、读取原响应，并单独核对主服务和 Workbench。
