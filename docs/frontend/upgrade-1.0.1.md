# Ferae 1.0.1 前端升级与联调

**已经使用公开版 1.0.0 的应用，可以先升级服务，继续用当前客户端。** 注册、登录、上传、阅读、研究、Agent 和工作流的原有必填参数保持不变。启用新的记忆管理页、使用自写 Cookie 容器或维护独立插件时，按下面的表逐项检查。

本次服务、`@ferae/client` 和 `@ferae/extension-host` 均为 1.0.1。HTTP 仍用 `/api/v1`，主服务 [OpenAPI](../openapi.json) 修订为 2.1.1，共 263 条路径、332 个操作。独立 [Workbench](../../workbench/openapi.json) 有自己的身份、空间和 25 个操作。

## 先判断改动范围

| 1.0.0 的用法 | 1.0.1 的行为 | 客户端需要做的事 |
| --- | --- | --- |
| `GET /system/capabilities` 读取 `api_versions` | 增加可选的 `memory` 和 `links.memory`。主路径保持 v1 | 登录及切换项目后重读。忽略未知扩展，缺少能力时隐藏相应入口。权限仍以实际请求为准 |
| 浏览器依靠 Cookie 和 CSRF | 新登录写入 `ferae_session`、`ferae_challenge`。新名缺失时兼容读取 `vibe_session`、`vibe_challenge` | SDK 浏览器调用无需变更。原生客户端使用标准 Cookie 容器，处理每个 Set-Cookie 和清除操作。不要手动拼接两份身份 |
| `POST /conversations`、流式问答、线程及符合条件的 Agent 节点 | 可选 `memory` 控制本次使用。默认关闭个人记忆。用户在其他客户端启用后，符合授权条件的已有请求也可能获得个人背景 | 普通请求可保持原样。临时模式逐次显式传 `memory: { mode: 'off' }`，需要隔离历史上下文时另开线程。旧服务没有该能力时不要发送新字段 |
| `GET /agent-groups/{id}` | 原任务形状不变。仅 `?include_memory=true` 返回可选 `tasks[].memory` | 原严格校验器可继续读取默认结果。查看选择详情用新 SDK 的 `project.agents.show(id, { includeMemory: true })`，相应更新响应类型 |
| `client.project(id).memory` 管理项目的工作流经验 | 原方法保留。另有 `client.memory` 及 `/memory/*` 的 31 个操作管理个人长期记忆 | 不改写项目数据，不把项目成员资格当作个人访问权。只在需要时增加独立入口。完整模拟 `FeraeClient` 的测试要补足新增成员，或使用 `Pick` 限定模拟范围 |
| 浏览器分片上传与重连 | 分片编号从 0 开始。暂停时服务端可能已保存最后一片 | 刷新后重新取得会话状态和原文件，只补缺片。分别显示 `checkedBytes`、`receivedBytes`、解析状态。完成后按 `revision_id` 和 `job_id` 复查结果 |
| 旧扩展清单、宿主对象与样式 | 新清单使用 `ferae-domain`、`ferae-execution`。已安装包的旧键可读。同类双键会被拒绝。新宿主提供 `Ferae` 并保留 `Vibe` 别名 | 不改写已有 ZIP。修改清单时发布新插件版本、重新核对摘要和授权。新样式用 `--ferae-*`，未设置时读取 `--vr-*`。跨宿主优先用 `connect()` |

表中省略了 `/api/v1`。业务 ID 和现有错误码保持原义。自建类型的应用按配套契约重新生成声明，注意可选、可空和未返回三者的区别。查阅[请求示例](../api/requests.md)、[事件](events-and-streaming.md)和[异常处理](errors.md)。

## 取得可复验的开发包

从[公开仓库](https://github.com/1GggG1/Ferae)的可信提交构建。记录本次提交和开发包摘要，使用 Node.js 24、npm 11 和一个尚不存在的输出目录。以下命令从仓库根目录运行，生成本地文件，不需要发布到 npm。

```sh
git rev-parse HEAD
npm ci
npm ci --prefix sdk/client
npm ci --prefix sdk/extension-host
npm run client:build
npm run client:kit -- ../ferae-client-kit
(cd ../ferae-client-kit && sha256sum -c SHA256SUMS)
```

若收到现成开发包，先核对可信交付方提供的 `SHA256SUMS` 文件摘要，再核验各文件。独立应用在自己的目录执行 `npm install /实际路径/ferae-client-kit/ferae-client-1.0.1.tgz`。只在需要渲染插件时另装 `ferae-extension-host-1.0.1.tgz`。提交应用的依赖锁，并让构建环境能读取同一份 tarball。直接部署浏览器脚本时一同更新 `browser.js`、`hash-worker.js`、许可证和缓存路径。保留上一个可用包及锁文件供回退。

## 接入个人记忆

先检查登录态、能力和个人设置。以下函数在浏览器使用，`baseUrl` 是受信任的服务 origin。前端和服务分属不同 origin 时，先按[跨源会话配置](authentication.md)让服务端明确允许该前端，再使用 `credentials: 'include'` 发送会话 Cookie。不要把用户输入或跳转参数直接当作服务地址。最后一个函数只绑定用户确认动作，不能在打开页面时自动调用。

```ts
import { createFeraeClient, type MemorySettings } from '@ferae/client'

export function connectApp(baseUrl: string) {
  const client = createFeraeClient({ baseUrl, credentials: 'include' })
  async function readPanel() {
    const info = await client.capabilities()
    if (!info.api_versions.includes('v1')) throw new Error('请检查服务的 API 版本')
    if (!info.memory?.available || !client.memory) return { state: 'unsupported' as const }
    const { user } = await client.auth.me()
    if (!user) return { state: 'login' as const }
    const settings = await client.memory.settings()
    return { state: 'ready' as const, userId: user.id, settings }
  }
  function setEnabled(shown: MemorySettings, enabled: boolean) {
    return client.memory.configure({ expected_version: shown.version, enabled })
  }
  return { client, readPanel, setEnabled }
}
```

- 先做开关和候选审核，随后再接入来源、纠正、遗忘、分享与撤回。按 `id + version` 确认选中的记录，分享另检查 `sharing_version`。遇到 409 保留用户输入、重读版本并重新确认。权限变化或切换账号时终止订阅，清空旧正文、预览和草稿。
- 个人、项目、稳定 Agent 和两者联合范围分别查询。模型修订接收许可、模型执行授权、跨项目使用、后台整理、自动提议各自独立。开启后不回填私人历史。模型推断不能当原文引证，也不能自动流向工具和外部 Agent。
- `client.memory.uses` 显示实际采用的背景。整理任务使用 `client.memory.jobEvents`。保留服务给出的字符串游标，断线后复读任务快照。语义索引不可用时，混合召回可以返回全文结果，界面按返回的 `mode` 显示。明确请求语义检索时提示缺少索引或授权，不能假造命中。
- 暂停记忆保留原数据。停止项目访问需撤回分享，停止执行需另行撤销授权。回退前端不会撤销服务端设置。服务端回退由部署者恢复对应版本的数据库、密钥和文件快照。

## 在本地交接

1. 在上述源码检出运行 `npm run sandbox -- --example --fixture`。需要本地 Docker Compose v2。打开 `http://localhost:4334`，服务为 `http://localhost:4333`。用终端提示的临时文件完成首次注册。保持主机名为 `localhost`，不要向他人传递凭据。Ctrl+C 结束会删除本次试用数据。
2. 按[快速开始](quick-start.md)验证登录、跨分片上传、暂停刷新、重选原文件、解析、引用和撤权。用 [memory.html](../../examples/browser/public/memory.html) 验证无模型的候选确认、编辑、重载与遗忘。独立开发包也可按[浏览器示例](../../examples/browser/README.md)安装。
3. 在另一套空白测试实例运行[双用户札记](../../examples/memory-notebook/README.md)。同时验证旧版程序时参考[独立验收客户端](../../examples/acceptance/README.md)。维护者完成 `npm run build` 并安装 Chromium 后，可依次执行 `npm run test:consumer:previous -- --release`、`npm run test:consumer -- --release`、`npm run test:consumer:memory -- --release`。旧版验证需要完整的公开 Git 历史。
4. 测试模型只检验协议、访问控制和恢复。真实模型效果、设备上的通行密钥体验、第三方代理限制与自定义前端交互需要在目标环境另验。详见[记忆接入](memory.md)、[旧应用影响](memory-changes.md)和[测试矩阵](testing.md)。
