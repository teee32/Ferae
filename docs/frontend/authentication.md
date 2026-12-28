# 登录、会话、邀请和账号恢复

Ferae 在浏览器中使用可发现的 Passkey 和 HttpOnly 会话 Cookie。新应用先完成这里的账号流程，再实现[保险箱和模型授权](vault-and-credentials.md)。**登录只证明账号身份，无法解开客户端保险箱。** 以下短路径都相对 `/api/v1`，SDK 代码使用完整路径。安装参考[公共 SDK](../sdk/README.md)，精确字段见 [OpenAPI](../openapi.json)。

## 从空账号开始

应用加载时显示正在检查登录状态，依次获取部署状态和当前用户。网络错误或浏览器阻止跨源请求时保留重试入口，不要误判为首次初始化。

```ts
import { createFeraeClient } from '@ferae/client'

export function connect(baseUrl = location.origin) {
  const client = createFeraeClient({
    baseUrl,
    credentials: baseUrl === location.origin ? 'same-origin' : 'include'
  })

  async function restore() {
    const { data } = await client.api.GET('/api/v1/system/status')
    if (!data) throw new Error('无法确认初始化状态')
    const { user } = await client.auth.me()
    return { initialized: data.initialized, registration: data.registration, user }
  }

  return { client, restore }
}
```

只允许应用预先配置的可信 `baseUrl`。不要根据 URL 查询参数、插件消息或第三方链接动态选择接收登录和解密请求的主机。`GET /system/status` 还返回 `public_origin` 和 `rp_id`，可用于部署诊断。

| 恢复结果 | 页面动作 |
| --- | --- |
| `user` 非空 | 显示 `name` 和当前工作区，查询 `client.capabilities()` 的账号能力。恢复所选项目前再次查询 `client.capabilities({ projectId })` |
| `user === null` 且 `registration === 'bootstrap'` | 从运维方获取一次性使用的初始化凭据，创建首位所有者 |
| `user === null` 且 `registration === 'invitation'` | 显示已有账号登录和接受邀请。没有邀请时联系工作区所有者或管理员 |
| 身份或 CSRF 已变化 | 立即丢弃旧用户的资源、审批界面、模型选择、浏览器中尚未发送的文件和订阅。回到登录页或由用户重新恢复 |

将下列函数分别绑定到对应按钮。同一时间只允许一次认证，执行期间禁用按钮。示例内的 `client` 来自 `connect()` 的返回值。点击登录时直接调用 `client.auth.login(signal)`。不要在登录后无提示地触发第二次 PRF 验证。

```ts
type Client = ReturnType<typeof connect>['client']

export async function registerOwner(client: Client, name: string, bootstrap_token: string) {
  return (await client.auth.register({ name, bootstrap_token })).user
}

export async function registerInvited(client: Client, name: string, invitation_token: string) {
  return (await client.auth.register({ name, invitation_token })).user
}

export async function signIn(client: Client, signal?: AbortSignal) {
  return (await client.auth.login(signal)).user
}

export async function signOut(client: Client, all = false) {
  await client.auth.logout({ all })
  return (await client.auth.me()).user === null
}
```

`name` 是注册时的显示名，长度 1 至 80。初始化凭据由部署方提供，普通用户不应接触它。服务器已初始化后只接受邀请注册。注册和登录成功都返回 `{ user, csrf_token }`。让客户端实例管理内存中的绑定值，页面只保存必要的用户显示信息与 ID。

## 浏览器与服务端各做什么

```mermaid
sequenceDiagram
  actor U as 用户
  participant A as 可信前端
  participant B as 浏览器及认证器
  participant F as Ferae
  U->>A: 点击注册或登录
  A->>F: POST /auth/register/options 或 /auth/login/options
  F-->>A: options、challenge_id 和 HttpOnly 挑战 Cookie
  A->>B: create 注册或 get 登录
  B->>U: 要求解锁设备并验证用户
  B-->>A: 注册数据或签名断言
  A->>F: POST 对应 verify，附 challenge_id 和 response
  F->>F: 校验挑战、用途、来源、RP ID 和用户验证
  F-->>A: user、csrf_token 和 HttpOnly 会话 Cookie
  A->>F: 业务请求携带会话和内存中的 X-CSRF-Token
```

非 SDK 实现使用标准 WebAuthn JSON 转换或兼容库处理 `ArrayBuffer` 与无填充 base64url。不能直接将二进制字段 `JSON.stringify` 成空对象。浏览器负责私钥和用户验证，服务端接收注册数据或签名断言。**不要上传 PRF 输出、私钥、恢复密钥或浏览器扩展原始结果。** SDK 的 verify 仅发送协议需要的注册数据或断言，并将 `clientExtensionResults` 清为空对象。

| 操作 | options 初始 JSON | 浏览器动作和 verify |
| --- | --- | --- |
| 注册 | `POST /auth/register/options`，`{ name, bootstrap_token }` 或 `{ name, invitation_token }` | `navigator.credentials.create` 后 POST `/auth/register/verify` |
| 登录 | `POST /auth/login/options`，`{}` | `navigator.credentials.get` 后 POST `/auth/login/verify` |
| 新增 Passkey | 登录后 `POST /auth/passkeys/options`，`{ name }` | 创建新凭证，POST `/auth/passkeys/verify` |
| 账号恢复 | `POST /auth/recovery/options`，`{ recovery_token }` | 创建替代凭证，POST `/auth/recovery/verify` |
| PRF 解锁 | 登录后 `POST /auth/unlock/options`，`{ credential_id }` | 使用指定凭证并要求用户验证。POST `/auth/unlock/verify` 只提交断言。验证后在本地使用 PRF 输出 |

以上 verify 请求结构均为 `{ challenge_id, response }`。挑战有效期 5 分钟，绑定用途、发起时的 origin、挑战 Cookie 及适用的账号和会话。不能复制到另一台设备完成，也不能重放。用户中断、过期或网络中断时，先查询 `auth.me()` 核实实际状态，再由用户重新发起完整流程。并行修改多个标签页中的 Passkey 会互相覆盖挑战 Cookie。

## 部署、HTTPS 和跨源

| 部署方式 | 服务设置 | 前端设置 |
| --- | --- | --- |
| 同源反向代理 | 让 `https://read.example.org/api/v1/` 反代到服务，`PUBLIC_ORIGIN=https://read.example.org`，`WEBAUTHN_RP_ID=read.example.org` | `createFeraeClient()` |
| 同站不同源 | 服务 `PUBLIC_ORIGIN=https://api.example.org`，`WEBAUTHN_RP_ID=example.org`，`FERAE_CLIENT_ORIGINS=https://read.example.org`。可设置 `FERAE_DEFAULT_CLIENT_ORIGIN=https://read.example.org` 生成前端恢复链接 | `createFeraeClient({ baseUrl: 'https://api.example.org', credentials: 'include' })` |
| 本地开发 | 服务 `PUBLIC_ORIGIN=http://localhost:4319`，`WEBAUTHN_RP_ID=localhost`，允许 `FERAE_CLIENT_ORIGINS=http://localhost:4320` | 在 `http://localhost:4320` 访问前端，配置后端 `http://localhost:4319` 并使用 `include` |

- 生产使用 HTTPS 和有效证书。origin 包括协议、主机、非默认端口，无路径、末尾斜线、查询和片段。RP ID 只含域名，不含协议、端口或路径。配置多个客户端时用逗号分隔精确 origin。默认客户端 origin 必须也在允许集合内，未设置时使用 `PUBLIC_ORIGIN`。启用受限的本地模式时只允许服务自身 origin。
- 受信任的独立前端与服务须共用协议、站点和适配的 RP ID。不能将 localhost 与 127.0.0.1 混作同一主机。两个无关网站应通过可信部署统一访问入口。浏览器禁止的跨站 Cookie 和 WebAuthn 限制无法仅靠 CORS 解决。任何额外获准的 origin 都能代表用户发起会话请求，逐个评估其信任边界。
- 反向代理需保持 API 路径、Origin、Cookie、Set-Cookie、X-CSRF-Token、Idempotency-Key、Last-Event-ID、Range 和相应响应头，允许 OPTIONS 预检。不要在网关统一重写 Origin，或将允许凭据的 CORS 配为通配符。避免缓存会话和私人响应，事件流需禁用代理缓冲。前端开发代理应让服务的 `PUBLIC_ORIGIN` 对应浏览器实际访问的公开来源。
- 新登录签发 `ferae_session` 和 `ferae_challenge`。仅在新名称缺失时读取原名 `vibe_session`、`vibe_challenge`。原生客户端使用 Cookie 容器并处理所有 Set-Cookie，包括清除旧值的响应。Cookie 的 Path 为 `/`，启用 HttpOnly 和 SameSite=Strict。HTTPS 时启用 Secure。会话签发期 30 天，撤销、禁用、角色变化或账号恢复都可提前结束。浏览器负责 Cookie，不要从脚本读取、复制或自行重建。客户端中不持久保存 CSRF、挑战、邀请、恢复令牌或认证器输出。
- 已有部署升级时保持原 RP ID 和公开域名。品牌变更不会迁移凭证。更换 RP ID 前必须验证原有账号的登录及恢复方案，新域名下无法假定旧 Passkey 可用。不要同时更改域名、RP ID 和服务器密钥后再验证登录。

## HTTP 请求和会话边界

`GET /auth/me` 在匿名状态返回 `{ user: null, csrf_token: null }`。浏览器写请求需要受信任的 Origin，额外提供的 CSRF 值必须属于当前会话；读取时附带的值也会被核对。无 Origin 的已登录非浏览器写请求必须带会话及匹配的 `X-CSRF-Token`。伪造 Origin 不能建立身份。项目级外部调用与 MCP 使用独立授权通道，不能附带浏览器会话 Cookie。

以下 fetch 示例用于不采用 SDK 的页面，读取本人会话列表。页面切换账号时中止旧请求，重新取身份后再加载数据。

```ts
export async function sessions(baseUrl: string, signal: AbortSignal) {
  const credentials: RequestCredentials = baseUrl === location.origin ? 'same-origin' : 'include'
  const options = { credentials, signal, cache: 'no-store', redirect: 'error' } as const
  const identity = await fetch(baseUrl + '/api/v1/auth/me', options)
  if (!identity.ok) throw new Error('身份检查失败')
  const { user, csrf_token } = await identity.json()
  if (!user || !csrf_token) return []
  const active = await fetch(baseUrl + '/api/v1/auth/sessions', {
    ...options, headers: { 'X-CSRF-Token': csrf_token }
  })
  if (!active.ok) throw new Error('请重新检查当前账号')
  return (await active.json()).items
}
```

命令行可以检查匿名入口。curl 不会完成浏览器认证。

```sh
curl --fail --silent --show-error "$FERAE_ORIGIN/api/v1/system/status"
curl --fail --silent --show-error "$FERAE_ORIGIN/api/v1/auth/me"
```

**会话切换时先清理，再恢复。** 若另一标签页已更换登录身份，旧 SDK 会抛出 `SESSION_CHANGED` 并清理本地绑定。通过 `onSessionExpired` 清除 UI。恢复后重建 `client.project(...)`、`pluginAdmin()` 和可选插件宿主。对于跨多步的自定义操作，先用 `const bound = client.bindSession(signal)`，之后统一使用 `bound.request` 或传递 `bound.signal`。这会在登出或更换身份时中止旧请求。取消一次请求不等同于撤销已提交的服务器任务。

## 设置页、邀请和权限

- `GET /auth/sessions` 返回本人有效会话及 `current`、客户端信息、创建、最近活动与过期时间。`DELETE /auth/sessions/{id}` 可撤销指定会话。撤销当前会话后重新进入未登录状态。`auth.logout()` 退出当前会话，`auth.logout({ all: true })` 退出所有设备。`client.close()` 只结束当前客户端的本地生命周期。退出请求失败时旧服务器会话可能仍有效。
- `GET /auth/passkeys` 返回本人凭证元数据。`client.auth.addPasskey(name)` 增加备用凭证。重命名用 `PATCH /auth/passkeys/{id}` 和 `{ name }`，删除用 `DELETE`。`id` 是管理路径参数，`credential_id` 用于 PRF。目前两个字段值相同，必须原样保留 base64url 字符串。删除前确认仍有有效登录和独立保险箱解锁方式。
- `GET /members` 查询当前工作区成员。`PATCH /members/{id}` 支持管理者修改可管理账号的 `name`、`role` 或 `active`。当前没有任意成员自助修改所有个人资料的接口。所有者不可通过该路径变更，管理员不能任命或修改其他管理员。禁用或改变成员角色会撤销其现有会话。页面需刷新当前成员和权限，不能把先前缓存的角色当成永久许可。
- 工作区管理权限与项目、私人阅读数据、个人保险箱以及提供方执行许可分别判断。查看 `client.capabilities()` 的 `account`、项目查询的 `project.can_write` 与 `project.can_manage`，再以目标接口的实际权限为准。共享项目并不自动共享私有阅读位置、个人批注、私人 Thread 或解密权限。

```ts
export async function invite(client: Client) {
  const { data } = await client.api.POST('/api/v1/invitations', {
    body: { role: 'member', expires_in_days: 7 }
  })
  if (!data) throw new Error('邀请未创建')
  return data
}

export async function issueRecovery(client: Client, memberId: string) {
  const { data } = await client.api.POST('/api/v1/members/{id}/recovery', {
    params: { path: { id: memberId } }, body: { expires_in_minutes: 30 }
  })
  if (!data) throw new Error('恢复链接未创建')
  return data
}
```

工作区所有者或管理员可发邀请，角色为 `member`、`viewer` 或 `admin`，只有所有者能邀请管理员。邀请有效期 1 至 30 天，默认 7 天。创建返回 `id`、`role`、`expires_at` 和一次性 `token`。通过安全渠道交给受邀者，后者把此值作为 `invitation_token`。列表 `GET /invitations` 只给元数据，可用 `DELETE /invitations/{id}` 撤销。不要自动重发创建请求或在列表里持久保存明文邀请。

## 账号恢复

1. 管理员在 `GET /members` 中选中仍有效的目标用户，独立核对身份并确认发起恢复。管理员或所有者账号由所有者发起。有效期 5 至 60 分钟，默认 30 分钟。签发新链接会撤销同一用户尚未使用的旧链接。
2. 仅将 `recovery_url` 交给本人。客户端从 `#recover=...` 提取令牌，立即用 `history.replaceState` 清除地址栏中的片段，不要送往埋点、日志、第三方工具或查询参数。收到片段时先展示风险与目标，再由本人点击按钮调用 `client.auth.recover(token)`。不要在页面加载时自动替换凭证。
3. 验证成功后，服务端替换旧 Passkey，撤销旧会话和该用户发出的执行授权、相关插件授权及旧恢复链接，签发新会话。重新读取 `auth.me()`、Passkey 和授权列表。旧保险箱依然锁定，需要独立的保险箱密码、恢复密钥或仍然有效的其他解锁方式。新 Passkey 不会自动获得旧 PRF。
4. 全部所有者凭证丢失时，只有有权管理服务器的运维人员才能在正确部署环境运行 `npm run recover:owner -- --confirm`。存在多个所有者时增加 `--user-id OWNER_UUID`。输出的一次性链接默认 30 分钟有效，应只交给已核实的本人。前端不得把该命令做成网络接口。

## 排错与验收

| 现象或错误码 | 应用应做什么 |
| --- | --- |
| `BOOTSTRAP_REQUIRED`、`INVITATION_REQUIRED`、`INVITATION_INVALID` | 重新读取初始化状态，核对入口和邀请是否过期、已用或已撤销 |
| `CHALLENGE_INVALID`、`CHALLENGE_EXPIRED` | 检查 Cookie、前后 origin 是否一致、是否并发弹窗。让用户重新发起，禁止重放 verify |
| `PASSKEY_INVALID`、浏览器取消或不支持 | 检查 HTTPS、RP ID、系统认证器和用户验证。允许重试或切换到正式恢复流程 |
| `LAST_PASSKEY`、`PASSKEY_NOT_FOUND` | 刷新列表。最后一把不能直接移除，应先增加备用凭证 |
| `ORIGIN_REJECTED`、`CSRF_REQUIRED`、跨域 TypeError | 核对 origin 精确值、预检、浏览器凭据模式和反代；不要关闭防护 |
| `AUTH_REQUIRED`、`SESSION_CHANGED`、`session_expired` | 关闭旧订阅和敏感视图，清理后重新识别用户 |
| `MANAGER_REQUIRED`、`OWNER_REQUIRED`、403、404 | 刷新权限或隐藏不可用操作。无权读取的对象也可能返回 404 |
| `RECOVERY_INVALID` | 核对目标账号是否有效和链接是否已用、撤销或过期，请有权人员重新签发 |

在独立测试服务上，分别使用两个浏览器上下文验证首次注册、邀请注册、成员无权邀请、最后一把凭证删除被拒、账号恢复后旧会话撤销和保险箱仍锁定。再用同一个浏览器的两个标签页切换身份，检查旧页面未显示新账号内容。关闭页面重新打开，确认仅靠当前 Cookie 和正式身份接口即可恢复，无密钥写入浏览器存储。
