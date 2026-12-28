# Ferae 公共 SDK

普通前端只需本地安装 `@ferae/client` 1.0.1。项目接入顺序、认证、分片上传、阅读、事件和审批示例见[前端 SDK 指南](../frontend/sdk.md)。完整流程见[身份认证](../frontend/authentication.md)和[保险箱与模型授权](../frontend/vault-and-credentials.md)。请求和响应契约见 [OpenAPI](../openapi.json)。非 TypeScript 客户端直接使用公开 HTTP 协议。托管插件前端的可信应用可以另装[可选宿主](../frontend/extension-host.md)，它与主包共用一个登录会话。

命令行和本地编辑器可直接解开客户端开发包的 `cli/`。见[独立 Linux 客户端](native-cli.md)。这些工具只访问公开 HTTP 路由。

## 从空目录使用

取得发行物 `ferae-client-1.0.1.tgz`，切换到新应用目录后执行下列命令。将实际地址替换为可信服务的 origin。

```sh
npm init -y
npm install /path/to/ferae-client-1.0.1.tgz
node node_modules/@ferae/client/examples/check.mjs https://ferae.example.org
```

运行示例只访问 `GET /api/v1/system/capabilities` 和 `GET /api/v1/auth/me`，成功时输出服务名称、版本、API 版本及当前请求是否已登录。示例不读取浏览器登录态。npm 安装需要能访问依赖包或已有本地缓存。离线静态部署可直接复制发行包 `dist` 内的 `browser.js`、`hash-worker.js` 和 `THIRD_PARTY_NOTICES.txt` 到同一个可访问目录，浏览器运行时不再下载 npm 依赖。

浏览器页面和 `hash-worker.js` 的 CSP 应分别允许 `script-src 'self' 'wasm-unsafe-eval'`。页面还需 `worker-src 'self'`，并限制 `connect-src` 为实际 API 与获准的直连地址。`hash-wasm` 用于文件校验和密码信封。`WasmUnavailableError` 表示本地 Wasm 无法使用。见[浏览器部署与诊断](../frontend/sdk.md#页面和-worker-的-csp)。

从维护者检出交付完整开发包时，安装 SDK 依赖并执行 `npm run client:build` 与 `npm run client:kit -- NEW_DIRECTORY`。目标目录必须尚不存在，父目录须存在。包内 `manifest.json` 记录版本，`sha256sum -c SHA256SUMS` 验证文件。通过可信渠道另外传递终端输出的清单摘要。交付目录不含后端内部实现或登录信息。

## 接口边界

| 入口 | 适用范围 |
| --- | --- |
| `createFeraeClient(options)` | 主入口。保管当前服务的会话绑定，统一处理 HTTP、Passkey、保险箱、上传、下载和 SSE |
| `client.api`、`client.request` | 根据公共 OpenAPI 获得方法与类型，或直接使用带会话的 fetch。二者路径均从 `/api/v1/` 开始 |
| `client.project(id)`、`client.pluginAdmin()` | 复用 Reading 项目、Agent、Workflow、审批、版本与管理能力，随会话失效 |
| `protocol`、`@ferae/client/protocol/*` | 无 UI 的阅读、引用、数据分析、工作流预览和运行协议。按需注入上面的请求函数 |
| `@ferae/client/vault`、`@ferae/client/direct-provider` | 低层加密和浏览器直连。优先使用 `client.credentials` 的本地生命周期管理 |
| `@ferae/client/reading`、`@ferae/client/agents`、`@ferae/client/agent-types`、`@ferae/client/workflow-approval`、`@ferae/client/plugin-admin` | 已接入 Domain SDK 的兼容入口。主客户端已绑定认证，无需调用者拼装请求头 |
| `@ferae/client/client`、`@ferae/client/harness`、`@ferae/client/engineering`、`@ferae/client/platform` | 既有 Workbench、工具、工程和插件宿主协议。独立 Workbench 的空间、版本、会话 ID 不能传给项目 API |
| `@ferae/client/browser` | 预打包 ESM，公开 API 与主入口一致。应用内固定一种入口，保证错误类和上下文身份一致 |

SDK 1.0.1 针对 Ferae 1.0 与 API v1 验证。应用应按语义化版本固定依赖和锁文件，同时检查服务器能力及项目权限。API 路径版本、SDK 发行版本、提供方修订、文档修订和产物版本分别演进。旧服务缺少能力端点时保留错误并提示升级；未知字段或缺失可选能力均不能推断为已授权。

旧客户端从 `@vibe-reading/sdk` 迁移时，替换依赖名和各子路径的前缀，例如把 `@vibe-reading/sdk/reading` 改为 `@ferae/client/reading`。旧名仅在自行将兼容子集安装到原路径时仍可解析，完整包不会注册旧别名。

仓库内 `domain-sdk` 的旧入口保留为转导出。旧插件宿主若仅需无运行时依赖的 Domain 子集，可执行 `node scripts/export-browser-sdk.mjs EMPTY_DIRECTORY`。该命令要求目标为空，只含兼容子路径，不包含主入口、认证、保险箱、上传、插件管理或完整协议工具。新应用请使用完整 tarball。不要在同一项目以相同包名同时安装两种产物。

## 可重复构建与验收

有源代码时可把 `sdk/client` 单独复制到仓库外。源码目录包含锁文件和生成声明，构建无须数据库、后端或根目录依赖。使用 Node.js 24 和 npm 11，执行下列命令。

```sh
cd sdk/client
npm ci
npm run typecheck
npm test
npm run test:browser
npm pack
```

浏览器验收需要 Chromium。可先运行 `npx playwright install chromium`，或指定 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指向本机 Chromium。按顺序运行这些命令，每次构建都会重新生成 `dist`。`npm pack` 只创建本地文件。独立验收用的锁文件精确绑定开发包内的 tarball。若需和验收客户端一起交付，请在仓库根目录运行 `npm run client:build` 和 `npm run client:kit -- NEW_DIRECTORY`，借助隔离暂存目录统一文件权限，避免不同 umask 产生不同的 tarball 摘要。配置为私有包，未发布至公共 Registry。

- `npm test` 编译 SDK 与测试，再运行本地协议用例。它还会把 tarball 安装进独立临时工程，禁用应用的 Node 环境类型，严格编译消费代码和包内说明示例，并实际执行 ESM 和只读 HTTP 示例。
- `npm run test:browser` 再次独立安装同一类产物。Chromium 使用虚拟认证器进行真实 WebAuthn 签名和 PRF 验证，检查 Cookie、跨端口凭据预检、锁定、分片传输、Worker 和事件游标。HTTP 对端是隔离的 SDK 协议夹具，不代表已完成真实后端验收。
- `npm pack` 包含已编译 ESM、声明、浏览器包、Worker、第三方许可证、最小示例和包内说明。测试、后端、Web 框架和测试密钥都不进入发行包。

仅当公开契约变化时，由服务维护者在仓库根执行 `npm run api:generate`。`sdk/client/src/generated-api.d.ts` 从 `docs/openapi.json` 生成，`scripts/domain-types.mjs` 同时提取 Ferae 项目协议及 `workbench/openapi.json` 的宿主协议声明。重新生成后执行上述测试、`npm run typecheck:domain` 及 `node --test tests/contracts/browser-sdk.test.mjs`。勿手改生成类型。
