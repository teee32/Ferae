# 观测簿

这是一个独立的 Ferae 浏览器客户端和黑箱验收工程。页面、静态服务和测试只依赖本工程、正式 SDK 与 Playwright。开发时从空目录开始，未导入服务或既有页面。注册、会话、资料、问答、审批、撤权全部走浏览器和公开 HTTP。

## 在空目录复测

需要 Node.js 24、npm、Chromium 和一套**可销毁且尚未注册**的 localhost 测试服务。API 要允许 `http://localhost:$WEB_PORT`。需要运行任务处理器、内置统计和报告工具，以及同机允许的 `fixture-chat` 协议夹具。只传入初始化文件、夹具密钥文件和 SDK 压缩包的路径。运行会创建两个临时账号、项目和测试数据，首次注册会消耗一次性凭据。

将此工程的 `public/`、三个 `.mjs`、`package.json` 和锁文件复制到空目录。在该目录内执行以下命令。变量由启动测试服务的人提供。

```sh
cp "$SDK_TGZ" ./ferae-client.tgz
npm ci --ignore-scripts --no-audit --no-fund
node qa.mjs "$API_ORIGIN" "$WEB_PORT" "$BOOTSTRAP_FILE" "$FIXTURE_URL" "$FIXTURE_KEY_FILE" "$CHROMIUM"
```

API 用不带路径和末尾斜杠的 origin，页面端口为整数，模型基础 URL 以 `/v1` 结尾。若维护者重打包了 SDK，应先从交付清单核验压缩包，并按新包完整性重建锁文件。只运行页面可用 `node serve.mjs "$API_ORIGIN" "$WEB_PORT"`，注册和提问均由本人在浏览器操作。

- 页面使用公开包中的 ESM 和散列 Worker。仅向确认的 API 跨源发送凭据。客户端和 Worker 的 CSP 允许 `'wasm-unsafe-eval'` 用于文件摘要。
- 测试按 HTTP 响应的 `X-RateLimit-Remaining` 和 `X-RateLimit-Reset` 控制下一段操作的开始时间。剩余请求不足四分之一时等待本轮窗口重置。用户操作不会自动重发。
- Playwright 使用两个隔离上下文与虚拟通行密钥，逐项操作页面。Markdown、实际打印生成的 PDF、跨两片的 PDF 和 CSV 均为现场构造的测试资料。大 PDF 仅为测试字节边界在交叉引用表前填充了空白。
- 浏览器在系统临时目录使用独占的短路径，脚本退出时删除。不录制请求头、表单、认证器内容、视频或浏览器状态。结束后浏览器凭据随上下文销毁，重跑需要新的空实例。
- 个人保险箱和问答仅用于测试夹具。页面演示新建配置、一次临时许可、撤销与重读历史，未实现已有保险箱重新解锁。界面最多展示当前项目头 200 份资料和所选修订头 40 个原文块，测试不涉及长文档分页、真实推理或生产环境。

## 本次复测版本

仓库锁文件跟随当前交付包的完整性摘要。独立开发者实际复测时使用第二轮 `@ferae/client` 1.0.0，SDK 压缩包 SHA-256 为 `6b3b731910d2f8c7b92d23093a88ece8dfe80e9053af29d6784e4fd0e6c1347e`。第一轮同名包的摘要不同，且尚未导出本工程使用的 `WasmUnavailableError`。详见[两轮验收记录](acceptance.zh-CN.md)。

脚本会暂时收紧**本地前端静态响应**的策略，分别禁止页面和散列 Worker 编译 WebAssembly，并检查 SDK 提示和未创建上传会话。随后恢复正式配置再上传。不会代理、拦截或模拟 API。正常手工启动没有策略切换入口。
