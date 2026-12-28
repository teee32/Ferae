# 权限判断与管理后台

[前端指南](README.md) · [登录与恢复](authentication.md) · [项目管理](projects.md) · [凭据授权](vault-and-credentials.md)

Ferae 的管理操作可以在独立客户端中实现。先通过 `GET /api/v1/auth/me` 确认用户，再根据 `GET /api/v1/system/capabilities` 的 `account` 渲染入口。下文省略主服务的 `/api/v1` 前缀。所有写操作由服务端按当前用户、资源和动作再次判断。

## 页面该显示哪些按钮

| 场景 | 依据 | 不能扩大到的范围 |
| --- | --- | --- |
| 首次注册 | `/system/status` 的 `registration=bootstrap`，还需通过一次性凭据和设备验证 | 之后的新用户需用邀请。初始化凭据不负责日常登录 |
| 管理空间 | `account.can_manage_workspace`，角色为 `owner` 或 `admin` | 不能读取他人私有项目、问答历史、作业、未共享笔记或个人保险箱 |
| 创建项目或导入资料 | `account.can_create_project` 和 `account.can_upload`。有目标项目时带 `project_id` 重查能力 | 工作区 `viewer` 无项目写权限。可阅读资料时仍有自己的阅读位置和标注 |
| 修改项目、协作笔记或运行项目工具 | 项目 `can_write`。项目所有者、显式 `editor`、有管理权的工作区可见项目管理员可能获准写入 | 项目角色不代替工作区限制、模型授权、执行策略或对其他项目的访问权 |
| 管理成员、共享范围或删除项目 | 该项目 `can_manage` 及可写条件 | 私有项目需其所有者管理。`member_role=null` 可以是所有者或仅因工作区可见而能读 |
| 改动原件、源文件、删除或共享资料 | 资料 `can_write`。仅资料所有者且工作区角色允许写入 | 协作项目的编辑者无法改动他人的原件。重解析单看 `can_reparse`，可通过有写权限的项目获得 |
| 读取原件、原文、索引、搜索命中、图谱、引用 | 用户拥有资料或经当前可见项目获得访问。指定项目的查询还受项目范围限制 | 缓存结果、引用 ID 和之前能打开的深链接都不能证明权限仍在 |
| 管理模型与密钥 | 保险箱和提供方的 `can_manage`、`can_decrypt`，本地解锁状态与执行授权另查 | 能从目录选用工作区模型不代表可以解密、编辑、撤销他人的许可或查看密钥 |
| 管理插件 | `account.can_manage_plugins`，还要检查包、安装和授权修订 | 用户运行仍需项目权、具体工具授权和适用环境。获准展示一项界面不会授予插件会话 |
| 个人任务和共享输出 | 本人从 `/jobs`、Agent 组、个人工作流查看。项目可见运行及封存产物另从 `/runs`、`/artifacts` 读取 | 对产物有读权不自动开放创建者的草稿、内部步骤、提示、审计或个人授权 |

## 实现后台概览

以下 TypeScript 函数可以在自己的工程中使用。传入已连接的客户端，在页面打开和用户主动刷新时调用。改变身份时终止旧请求。保留各部分的错误状态，在界面区分暂无数据、无权和服务不可用。

```ts
import type { FeraeClient } from '@ferae/client'

export async function administration(client: FeraeClient, signal?: AbortSignal) {
  const { user } = await client.auth.me(signal)
  if (!user) return { access: 'login' as const }
  const { account } = await client.capabilities({ signal })
  if (!account?.can_manage_workspace) return { access: 'denied' as const }
  const [system, policy, members] = await Promise.allSettled([
    client.api.GET('/api/v1/admin/system', { signal, cache: 'no-store' }),
    client.api.GET('/api/v1/admin/model-origins', { signal, cache: 'no-store' }),
    client.api.GET('/api/v1/members', { signal, cache: 'no-store' }),
  ])
  signal?.throwIfAborted()
  return { access: 'manage' as const, user, system, policy, members }
}
```

请求成功时 `system.value.data` 是诊断快照。先检查 `system.status === 'fulfilled'`。如果某个请求因会话改变或失权被拒绝，清空整个管理视图再重查身份。概览接口每分钟限 30 次。不要把管理诊断作为所有客户端的心跳。

| 字段 | 如何显示 |
| --- | --- |
| `checked_at`、`version`、`release` | 采集时间和发行信息。源码运行时可能缺少部分构建标识 |
| `public_origin`、`rp_id`、`tls` | 当前服务地址、通行密钥范围、证书状态及剩余天数。`unavailable` 表示本次无法核验，`not_https` 在本机试用时可能出现 |
| `database.connected`、`database.version` | 本次数据库探测。管理接口本身也需要可用的会话和数据库 |
| `storage` | 文件数、数据量、文件系统容量和可用字节。`partial` 或 `unavailable` 时标注信息不完整，不把缺值显示为 0 |
| `worker.enabled`、`queue.available`、`queue.counts` | 当前进程是否启用本地处理、工作区各状态计数。`available=false` 时不要展示“没有待办”。分离进程部署不能仅据 API 节点的开关判断整个集群离线 |
| `model_allowed_origins` | 模型服务来源策略，与 Web 前端的允许列表分开。不要缓存或在公开错误报告中暴露内部地址 |

## 成员与来源配置

1. `GET /members` 取得 `items[]`。邀请新成员、管理 Passkey、撤销会话及账号恢复按[身份指南](authentication.md)操作。邀请和恢复令牌只向获准用户短暂显示一次。
2. 管理者选择成员，核对 `id` 和当前角色。`PATCH /members/{id}` 仅发送确需改动的 `name`、`role` 或 `active`。所有者不能在此修改，只有所有者可以管理或任命管理员。角色变化和停用会影响其会话，提交前明确提示。重新获取成员列表确认结果。
3. 在 `GET /admin/model-origins` 的 `editable=true` 时才提供编辑。每次 `PUT /admin/model-origins` 发送完整 `{ origins: [...] }`，最多 100 个协议、主机和可选端口组成的地址。使用可信来源，不填凭据、路径、查询或片段。用户应先核对新增和移除项。
4. 该接口没有版本字段。打开编辑器时保存基线，提交前重读并比对，发现变化请用户重新合并。写入后以响应和再读为准。`403 operator_managed` 时由部署方维护。完成后重新发现模型能力，不自动授予执行权限。

## 失权与验收

收到 `401`、`SESSION_CHANGED` 或角色变化时停止订阅、锁定本地保险箱、清除前账号视图、恢复会话。遇到具体资源的 `403/404`，丢弃该资源及关联搜索、预览、下载链接和待审记录，重载可见列表。不通过其他项目寻找规避途径。撤销权限不会自动收回用户已经在设备上取得的文件或密钥，泄漏的上游密钥需轮换。

用两个账号测试。A 建私有项目并上传资料，B 先无法打开，再依次成为只读、编辑成员。B 应可在获准时看到原件、提交自己的标注和修改协作笔记，始终不能删除 A 的原件。A 在 B 订阅和编辑期间撤销访问，B 应停止显示内容并在下次读取被拒绝。另用无项目成员关系的空间管理员检查诊断可用且私有数据不可见。
