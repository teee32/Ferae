# 可选的插件前端宿主

只有准备托管已安装插件前端的应用才需要 `@ferae/extension-host`。普通阅读、检索、Agent 和 Workflow 使用[公共客户端](sdk.md)即可。插件作者使用 `@ferae/client/platform`，可信应用安装并调用宿主。两者的权限边界必须保持分离。

## 发行与安装

```sh
npm install ./ferae-client-1.0.1.tgz ./ferae-extension-host-1.0.1.tgz
```

宿主复用同一个 `@ferae/client` 1.x 实例，避免多个会话或重复的错误类型。以下示例要求完成 `client.auth.me()` 或正式 Passkey 登录。由用户主动选定项目和插件，应用提供交互界面。

```ts
import type { FeraeClient } from '@ferae/client'
import { mountExtension, type Prompt } from '@ferae/extension-host'

type Shell = {
  show(prompt: Prompt | null): void
  dirty(value: boolean): void
  refreshAccess(): void
  closed(reason: string): void
  published(versionId: string): void
}

async function open(client: FeraeClient, frame: HTMLIFrameElement, ui: Shell,
                    projectId: string, installationId: string, lifetime: AbortSignal) {
  const binding = client.bindSession(lifetime)
  const { signal } = binding
  const info = await client.capabilities({ projectId, signal })
  if (info.project?.id !== projectId) throw new Error('请重新选择项目')
  const { data } = await client.api.GET('/api/v1/plugins', { signal })
  const entry = data?.items.find(item => item.id === installationId)
  if (!entry?.frontend_enabled || entry.state !== 'enabled' || entry.grant_revision === undefined) {
    throw new Error('当前插件前端未获授权')
  }
  signal.throwIfAborted()
  return mountExtension(client, frame, {
    project: projectId, installationId, grantRevision: entry.grant_revision,
    canWrite: info.project.can_write,
    onDirty: value => ui.dirty(value),
    onAccessChange: () => ui.refreshAccess(),
    onClose(reason) {
      frame.remove()
      ui.closed(reason)
    }
  }, prompt => ui.show(prompt), id => ui.published(id), signal)
}
```

为每次挂载创建新的空 iframe，预先设置 `sandbox="allow-scripts"`、无网络地址和可读的 `title`。避免在同一元素上并发挂载。保存 `await open(...)` 返回的清理函数。离开页面、切换项目、切换插件前先处理未保存草稿，调用清理函数后移除 iframe。若初始化失败也应移除空元素。会话变化、应用退出或传入的 `AbortSignal` 中止会自动使宿主失效。仅需要绑定一组可信请求时使用 `client.bindSession()`，不要把这个对象传给插件。

## 宿主负责的交互

| 提示 | 应用行为 |
| --- | --- |
| `show(null)` | 关闭旧提示，清除与旧提示关联的按钮和回调 |
| `op === 'pick'` | 显示用户可读的当前项目已封存版本。按 `prompt.accepts(version.kind)` 过滤。用户明确选择后传入 `prompt.select(version)`，取消调用 `prompt.reject()`。可用 `client.project(projectId).version(versionId)` 获取完整版本 |
| `op === 'confirm'` | 用可信页面呈现 `prompt.request` 的精确保存内容、目标类型、基线版本、输入版本、工具及环境或待取消运行。等待用户决定。任何关闭、超时和不支持的操作都拒绝，不得自动确认 |
| 用户批准一次请求 | `prompt.confirm(false)` 同意执行该请求。布尔参数只表示保存是否覆盖整个草稿。仅当 `confirmDraft` 允许且用户核实完整草稿已包含在该保存中时，才调用 `prompt.confirm(true)`。拒绝操作始终调用 `prompt.reject()` |
| `onDirty(true)` | 提示尚有本地修改。不要因网络请求成功、插件声称保存完毕或用户离开弹窗便消除警告 |
| `published(versionId)` | 用可信客户端重新读取该产物版本，校验项目后更新应用。不要把未核实的版本标记为已发布 |

## 隔离和运行约束

宿主从固定的 `/api/v1/projects/{projectId}/plugins/{id}/frontend` 获取内容，核对安装、授权修订、长度及 SHA-256。状态复核使用 `/status?access=1`，业务操作通过 `/invoke` 发送，服务器依据当前身份、包、授权和项目权限裁决。访问变化、无法核实权限、协议错误等情况会关闭工作台。插件没有管理接口或额外执行授权。

可信渲染器运行在无同源权的 sandbox iframe 中。它只接受受限的声明式组件、有限长度表单及显式用户动作。插件本身运行在该帧的独立 Worker 中，不能作为主页面脚本执行。通信用专用 MessageChannel，宿主按挂载维护已选版本及本次运行集合。应用不得向插件转发会话对象、CSRF 令牌、Cookie、密钥、任意 HTML 或直接网络访问能力。

部署页面须支持浏览器的 `srcdoc`、Worker、Blob URL、Web Crypto 和结构化消息机制。嵌入页更严格的 CSP 可能阻止隔离帧启动，应用应显示不可用原因并关闭该功能，不能降级为同源执行。宿主向隔离环境提供 `Ferae`。旧插件访问的 `Vibe` 指向相同的冻结对象，权限和会话边界相同。新插件优先从 `@ferae/client/platform` 导入 `connect()`。语言跟随文档 `lang`，配色跟随根元素 `data-theme="dark"` 或旧主题属性。字号和配色可通过`--ferae-*` 设计令牌覆盖。同名新令牌为空时才读取 `--vr-*`。

## 从源码验收

```sh
npm ci
npm ci --prefix sdk/client
npm run build --prefix sdk/client
npm ci --prefix sdk/extension-host
npm run build --prefix sdk/extension-host
node --test tests/domain/platform-isolation.mjs
npm pack ./sdk/extension-host
```

验收直接安装这两份构建产物到临时工程，严格编译类型，并将消费代码通过 esbuild 打包交给真实 Chromium。可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定浏览器。HTTP 只使用隔离的测试响应，不含真实会话和项目数据。测试保留原有的隔离、协议限制、手势、草稿、校验和权限撤销断言，并确认结束 SDK 会话会关闭宿主。

开发者可单独构建仓库中两份已审阅的示例。Vue 仅安装在独立示例目录，生产服务和宿主不加载它。输出文件必须是新路径。不要在安装插件时运行插件内的构建脚本。

```sh
npm ci --prefix examples/vue-rc
node --import tsx --import ./scripts/env-development.mjs examples/vue-rc/build.mjs --out /tmp/ferae-vue-rc.zip
npm run plugin:scenario -- --out /tmp/ferae-scenario.zip
```
