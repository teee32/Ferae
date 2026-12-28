# @ferae/client

Ferae 1.0 的公共 TypeScript 客户端。ESM，适配现代浏览器和 `/api/v1`，不依赖 React、服务器源码或指定状态管理。安装本地发行包即可使用。没有向公共 npm 仓库发布。

```sh
npm install ./ferae-client-1.0.1.tgz
node node_modules/@ferae/client/examples/check.mjs https://ferae.example.org
```

将示例地址替换成实际服务的 origin。示例用 Node.js 24 只读检查服务能力和匿名身份。Node 的原生 fetch 不管理浏览器 Cookie，不能据此判断浏览器已登录。

## 浏览器

```ts
import { createFeraeClient, ApiError } from '@ferae/client'

const client = createFeraeClient() // 默认连接当前 origin
const capabilities = await client.capabilities()
const session = await client.auth.me()

async function showProjects() {
  try {
    const { data } = await client.api.GET('/api/v1/projects')
    return data?.items ?? []
  } catch (error) {
    if (error instanceof ApiError) console.warn(error.status, error.code)
    throw error
  }
}

// 已登录时可立即读取项目。未登录时从用户点击事件调用 signIn。
async function signIn() {
  await client.auth.login()
  return showProjects()
}
if (session.user) await showProjects()
```

Passkey 要求 HTTPS 或 localhost。首次初始化可用 `client.auth.register({ name, bootstrap_token })`，受邀注册使用 `invitation_token`。仅在内存中处理令牌和解密材料。每次刷新页面先调用 `auth.me()`，当前端结束使用时调用 `client.close()`。退出服务器会话使用 `await client.auth.logout()`。

同源部署最简单。也可传入 `{ baseUrl: 'https://api.example.org', credentials: 'include' }`。仅在后端明确允许前端 origin、同站点 Cookie 可用且满足 Passkey RP ID 要求时使用。`baseUrl` 不带路径或 `/api/v1`。禁止给第三方网址转发业务请求头。

## 上传与等待

```ts
async function upload(file: File, project_id: string, signal: AbortSignal) {
  const result = await client.upload(file, { project_id }, { signal })
  if (result.job_id) {
    const job = await client.waitForJob(result.job_id, { signal })
    if (job.status !== 'succeeded') return { result, job }
  }
  const { data } = await client.api.GET('/api/v1/documents/{id}/blocks', {
    params: { path: { id: result.id }, query: { revision_id: result.revision_id } },
    signal
  })
  return { result, blocks: data?.items }
}
```

取消本地等待传入 `AbortSignal`，取消服务器任务调用 `client.cancelJob(id)` 并再次读取终态。分片暂停与恢复见 `client.uploads`。任务和运行流由 `jobEvents` 与 `runEvents` 提供，保存已处理的字符串游标。对话通过 `conversation` 产生进度与完成事件，中断后不要自动重发提问。

## 入口和发行

- `client.api` 使用生成的 `paths`、`operations`、`components` 类型。`client.request('/api/v1/...', init)` 接收标准 RequestInit，返回 Response，支持文件、Range 和条件请求。HTTP 失败抛出 `ApiError`，字段包括 `status`、`code`、`message`、`retryAfterMs`。网络错误和中止保持标准 fetch 语义。
- `client.project(projectId)` 管理项目、产物、Agent、Workflow、审批和运行。`client.pluginAdmin()` 使用同一身份。`protocol` 及 `@ferae/client/protocol` 提供阅读位置、引用、标注、审批预览等协议工具。
- `client.credentials` 管理独立的内存保险箱缓存、Strict 直连和显式执行授权。登录不解密保险箱。创建保险箱返回的 `recovery` 只向本人展示，妥善离线保管。仅在用户确认具体提供方修订和授权范围后调用 `grant`。
- 新增本人保险箱解锁方式使用 `client.credentials.addUnlockMethod`。工作区共享由成员首次 `createIdentity`，管理者核对指纹后 `shareVault`，成员解锁个人保险箱后再 `unlockShared`。更新模型使用 `updateProvider` 并重新提供密钥。操作遇版本冲突时应刷新并重新确认。
- `@ferae/client/client` 及 `connectWorkbench` 面向独立 Workbench 主机，其会话和 ID 与 Ferae 项目分开。普通开发者从 `@ferae/client` 导入。
- 无打包器时从 `dist` 将 `browser.js`、`hash-worker.js` 和 `THIRD_PARTY_NOTICES.txt` 复制到同一静态目录，用 `<script type="module">` 导入本地 `browser.js`。二者必须从 HTTP 服务加载，允许同源模块 Worker 及散列和密码派生所需的 WebAssembly。页面设置 `worker-src 'self'`，页面和 `hash-worker.js` 响应的 CSP 均允许 `script-src 'self' 'wasm-unsafe-eval'`。`WasmUnavailableError`（`WASM_UNAVAILABLE`）提示本地 WebAssembly 无法编译。无需允许 `unsafe-eval`。
- 源码包携带生成声明和锁文件。在该目录使用 Node.js 24 运行 `npm ci`、`npm test`、`npm run test:browser`、`npm pack`。浏览器测试需要 Chromium，可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定。`npm pack` 仅构建本地文件。

SDK 版本采用语义化版本。此版面向 Ferae 1.0、API v1，先查询服务版本和功能开关。旧部署可能缺少新路径或字段，遇到未知能力时保守关闭相关操作。

## 可选长期记忆

在部署端检查 `(await client.capabilities()).memory?.available`，在客户端检查 `client.memory`。保留客户端包和同一开发包中的 `SHA256SUMS`，用摘要识别同名制品。缺少能力时仍可使用原有的对话、Agent 和工作流。除非用户主动开启，否则服务不会从历史消息导入记忆。

```ts
if (session.user && client.memory && capabilities.memory?.available) {
  const settings = await client.memory.settings()
  const page = await client.memory.search({ status: 'pending' })
  // 仅用于本人界面。退出或会话切换时立即清空，不写浏览器持久存储。
}
```

`client.memory` 管理个人长期记忆。`client.project(id).memory` 保留原有的项目工作流记忆。临时提问可在 `project.ask`、`project.sendMessage` 或 `client.conversation` 的输入中传 `memory: { mode: 'off' }`。同样的选项适用于 `project.compactThread` 和允许携带记忆的独立模型节点。不要将会话、`client` 或 `approveTool` 暴露给插件或外部 Agent。完整示例见开发包内 `docs/frontend/memory.md`。
