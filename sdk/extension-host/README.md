# @ferae/extension-host

Ferae 1.0 的可选插件前端宿主，适用于现代浏览器。需要同一应用中的 `@ferae/client` 1.x 与正常登录会话。请同时安装两份本地发行物。

```sh
npm install ./ferae-client-1.0.1.tgz ./ferae-extension-host-1.0.1.tgz
```

下例只在用户选定一个已启用、已授权的插件后挂载。应用负责呈现可信的文件选择器、审批对话框、关闭提示与草稿状态。

```ts
import type { FeraeClient } from '@ferae/client'
import { mountExtension, type FrontendHost, type Prompt } from '@ferae/extension-host'

export async function openExtension(
  client: FeraeClient,
  frame: HTMLIFrameElement,
  selection: FrontendHost,
  show: (prompt: Prompt | null) => void,
  publish: (versionId: string) => void,
  lifetime: AbortSignal
) {
  return mountExtension(client, frame, selection, show, publish, lifetime)
}
```

使用新建空 iframe。宿主设置 `sandbox="allow-scripts"`、建立无同源权的渲染器和受 CSP 约束的独立 Worker。不要向插件提供客户端、Cookie、令牌、网络代理或宿主对象。不要将插件内容直接插入 DOM 或运行在页面中。

- `selection` 包含已选 `project`、`installationId`、`grantRevision`、`canWrite` 和 `onDirty`、`onClose`、`onAccessChange`。从登录后的 `client.api.GET('/api/v1/plugins')` 获取启用的安装，`client.capabilities({ projectId })` 获取项目写权限。只允许本次明确选择的项目与安装。
- `show(null)` 清理旧提示。`prompt.op === 'pick'` 时只展示同项目已封存且 `prompt.accepts(version.kind)` 的版本，确认后调用 `prompt.select(version)`。`prompt.op === 'confirm'` 时展示 `prompt.request` 的完整动作，由用户主动确认后调用 `prompt.confirm(false)`。仅在用户核实本次保存涵盖整个草稿时使用 `prompt.confirm(true)`。任何取消、拒绝、未支持的交互都调用 `prompt.reject()`。
- `publish` 接收确认过的产物版本 ID。`onAccessChange` 使应用刷新权限，`onClose` 移除 iframe 并显示原因。`mountExtension` 返回清理函数，切换项目、离开页面时调用或中止 `lifetime`。退出账号或凭据变化会自动关闭已绑定的宿主。
- 插件代码使用 `@ferae/client/platform` 的 `connect()` 在独立 Worker 内访问已授权能力。宿主不依赖 Vue、React、Vite、后端私有模块或管理凭据。

源码构建使用 Node.js 24，先在相邻的 `sdk/client` 执行 `npm ci && npm run build`，然后在本包运行 `npm ci && npm pack`。只分发生成的 `ferae-extension-host-1.0.1.tgz` 和对应客户端 tarball。
