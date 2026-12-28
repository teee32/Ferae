# 服务发现与版本兼容

[接入指南](README.md) · [SDK 版本](../sdk/README.md) · [API 契约](../api/README.md) · [测试清单](testing.md)

客户端可以独立发布。连接时先验证 API 主版本和目标功能，再读取具体资源的操作条件。不要用后端 Git SHA 猜测接口能力。

## 识别四个版本

| 标识 | 含义 | 决策 |
| --- | --- | --- |
| `product`、`version` | 此发行版为 Ferae 1.0.1 | 在诊断页显示实例版本。实例版本不等于客户端版本 |
| `api_versions` | 主服务支持的路径族，本版为 `["v1"]` | 仅选择客户端已实现的路径族。没有交集时禁用写操作并说明需要适配 |
| `contract_version` | 主服务公开契约本版为 2.1.1，对应其 OpenAPI `info.version` | 通过契约检验字段和协议。`2.1.1` 仍使用 `/api/v1`，不能自行拼出 `/api/v2` |
| `@ferae/client` | TypeScript SDK 本版为 1.0.1，支持本版 API v1 | 用锁文件和发行包摘要固定依赖。独立 Workbench 采用其[独立契约](../../workbench/openapi.json)与连接配置 |

## 登录前、登录后和打开项目后

以下函数接收固定服务地址的 SDK 实例。登录成功、权限变化、切换项目、启停插件、变更执行许可或环境后重新调用。多端操作后以实际提交时的检查为准。

```ts
import { createFeraeClient } from '@ferae/client'

type Client = ReturnType<typeof createFeraeClient>
export async function screen(client: Client, projectId?: string, signal?: AbortSignal) {
  const server = await client.capabilities({ signal })
  if (server.product !== 'Ferae' || !server.api_versions.includes('v1')) {
    throw new Error('本应用需要 Ferae API v1')
  }
  const { user } = await client.auth.me(signal)
  if (!user) return { state: 'login' as const, server }
  const info = await client.capabilities({ projectId, signal })
  if (!info.account || (projectId && info.project?.id !== projectId)) {
    throw new Error('请重新确认用户和项目')
  }
  const { account, project } = info
  return {
    state: 'ready' as const, user, info,
    canImport: account.can_upload && (!projectId || project?.can_write === true),
    canAdminister: account.can_manage_workspace,
    chat: account.providers.filter(p => p.purpose === 'chat'),
    readyTools: account.workflow_tools.filter(t => t.available),
    environments: project?.environments ?? [],
  }
}
```

| 入口或字段 | 页面怎么用 | 不能由此推断 |
| --- | --- | --- |
| `GET /health`、`/api/v1/system/status` | 进程可访问、初始化方式、API origin 和 RP ID | 后台工作进程正常消费、可选服务可用 |
| `GET /api/v1/system/capabilities` | 匿名时 `scope=anonymous`，读 `modules`、`files`、`uploads`、`events` 和 `links` | 具体用户可以写入、某个插件已经启用 |
| `scope=account` | 核对 `account.role`、`can_create_project`、`can_upload`、`can_manage_workspace` 和 `can_manage_plugins` | 对任意一个项目、保险箱或文件有权 |
| `?project_id=…` | 只有获准的用户可见 `scope=project`。核对 `project.id`、`status`、`can_write`、`can_manage`、本人环境及此范围内的工具 | 环境仍在线、项目可写就能改动他人文档 |
| `account.providers[]` | 按用途和修订选模型。`authorized` 表示存在该修订可用的一般执行许可，`grant_required` 需确认授权，`endpoint_blocked` 先处理来源策略 | 当前设备已解锁、用户持有明文、某一次指定作业的授权范围、上游一定接受密钥 |
| `account.tools`、`workflow_tools`、`plugins` | 按环境、版本、安装 ID 和 `grant_revision` 过滤。使用 `links` 和[具体工具目录](extensions.md)取得参数、所需文件和审批方式 | 某个名称永久可执行，或某项审批跨安装、跨版本有效 |
| `memory?.available` | [个人记忆](memory.md)接口可用，参见[升级清单](memory-changes.md) | 本人已启用、可访问某条记忆或已获准向模型发送内容 |
| `installed_document_tools`、`services` | 根据文档处理工具和可选服务配置提示用户。PDF、Docling、编译器及 Linux 的 `*_configured` 描述部署配置 | 远程服务健康、网络可达或当前文件必定转换成功。继续检查任务和派生文件状态 |
| `links`、`events` | 在可信 API origin 下使用已知相对路径。按通道选择有游标的事件或仅本次的实时响应 | 所有流都能重放，或能把凭据转到响应内任意 URL |

同一条能力路径会随身份变更。不要把匿名结果当作全站配置长期缓存。`401` 重新检查会话，`403/404` 清空该资源私有状态。对未知部署无法取得能力时，可提示管理员提供对应版本的公开契约；不要自动降级成宽权限客户端。

## v1 的维护规则

- 在已有接口上优先增加可选请求参数、新操作和兼容的响应信息。客户端读取已知字段，保留原始定位器，支持未知可选字段。未知状态显示为待确认，并重新读取。不得按成功、自动批准或可安全重试处理。
- 上线前按[契约说明](../api/README.md)生成类型，检查旧请求仍被接受、旧调用所需的响应与状态仍存在。删除路径或必填响应、缩窄输入、改变认证、单位、定位语义等变化需要兼容入口或新版本和迁移说明。兼容对照的范围见源码中的 `docs/api/baselines.json`，特定环境的旧插件和网络代理仍需单独实测。
- 从旧客户端迁移时保留文档 ID、修订、原文块、坐标、阅读版本、作业类型和现有登录部署。新登录的 Cookie 名见[认证](authentication.md)。`vibe` 作业种类和加密上下文是兼容标识。不要按产品名称批量替换。把读取服务地址、认证、保险箱和上传的操作移入 SDK 连接，逐步替换应用自有封装。
- 已有生成类型时，更新部署契约后重新生成并以严格模式编译，再跑[真实浏览器验收](testing.md)。SDK、插件和客户端可以分别升级。升级失败保留上一个已验证的客户端包及其锁文件，先确认后台写入状态，再切回兼容版本。
