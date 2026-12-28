# 札记 · 双用户记忆接入示例

这是一份用浏览器 JavaScript 编写的独立工程。它只连接 Ferae 公开 HTTP 接口，通过打包的 `@ferae/client` 登录、管理偏好和核对回执。随附的 19 组浏览器用例同时检查两个账号看到的数据。登录、切换项目与助手、对照冲突、编辑和遗忘等步骤直接操作页面。模型授权、来源绑定、工作流回执和部分拒绝场景在浏览器中用同一公开 SDK 验证。后端无需安装本工程。

切换或新建项目和助手时，页面清空候选草稿与问题，并保留当前问答模式。一次只能指定当前页的 1 到 8 条有效记忆，翻页会清空勾选。已取代或过期的本人记录可查历史、可遗忘，不能直接更正。处于临时模式或指定模式时，切换范围不会打开自动召回。重新加载页面后请检查本轮模式。

初次接入请同时阅读[长期记忆](../../docs/frontend/memory.md)、[旧版适配](../../docs/frontend/memory-changes.md)和[通行密钥与登录](../../docs/frontend/authentication.md)。示例只在本机环回运行。不要向公网开放，避免使用正式服务和个人资料。

## 安装公开包

需要 Node.js 24 和 npm。在解压后的开发包根目录，用发行方提供的 `SHA256SUMS` 文件摘要核对来源，再检查清单中每个文件。包版本相同时仍需核对摘要。下面的 `KIT_DIGEST` 来自交付记录。

```sh
printf '%s  SHA256SUMS\n' "$KIT_DIGEST" | sha256sum -c -
sha256sum -c --quiet SHA256SUMS
sdk_file=$(node -p "require('./manifest.json').packages.find(p => p.name === '@ferae/client').file")
cp "$sdk_file" examples/memory-notebook/ferae-client.tgz
cd examples/memory-notebook
npm ci --ignore-scripts
```

在源码仓库中开发时，先按[开发者指南](../../docs/frontend/README.md)生成完整公开包，再从包内安装。这样也能检查安装目录内无服务端依赖。只运行界面时可用 `npm ci --ignore-scripts --omit=dev`。

## 手动体验

使用测试服务 `http://localhost:4333`，让服务端显式允许 `http://localhost:4334`，WebAuthn RP ID 为 `localhost`。不得用 `127.0.0.1` 替代浏览器里的 `localhost`。启动 `npm start`，打开[札记](http://localhost:4334/)，结束时按 Ctrl+C。

1. 使用测试邀请或首次注册凭据完成通行密钥注册。已有身份直接登录。选择个人、项目、Agent 或组合范围。
2. 先保存候选并确认。选择 `format` 槽位后试着确认另一种格式，查看原条目和替换提示。更正后核对版本和可见历史。
3. 在“使用许可”中独立决定是否启用、跨项目使用或允许整理。未配置模型也可以搜索和预览本地召回。若发送问题，还要配置可读来源、模型执行授权及当前模型修订的记忆接收许可。
4. 分别核对自动、明确选择和关闭模式。比较召回预览、模型使用回执、原文块定位。涉及共享时，另一个浏览器上下文用不同账号登录，在同一项目中验证撤回后的结果。

页面不把凭据或记忆存入 `localStorage` 和 `sessionStorage`。示例覆盖记忆管理和问答。邀请、成员与保险箱配置、语义索引、工具批准、工作流复用等更多流程参见 `tests/` 里的公开调用。测试用例中的授权只用于合成数据和本机协议夹具。

## 浏览器复验

**每轮必须使用全新的可销毁实例。** 此测试会消耗首次注册凭据、创建用户和私有项目、上传资料、配置测试模型和临时执行授权，并验证更改与遗忘。不要在同一实例上先手工注册。先停掉占用 4334 端口的示例。浏览器测试使用 Playwright Chromium、两个独立浏览器上下文和虚拟 WebAuthn 认证器。可设置 `CHROME_BIN` 指向可用的 Chrome for Testing，或先执行 `npx playwright install chromium`。

- 维护者可以在构建过 Linux 服务与 SDK 的仓库根运行 `npm run test:consumer:memory -- --release`。这会在临时目录中安装独立服务和公开包，并执行下方测试。需要 Docker 及一次性测试数据库的运行条件。
- 独立开发者可以让测试实例的维护者在同一电脑用 `npm run sandbox -- --fixture --release` 启动默认端口的隔离环境。服务仅监听环回，夹具基址为 `http://127.0.0.1:4335/v1`，模型为 `fixture-chat` 和 `fixture-embedding`。维护者会得到同一临时目录下的 `bootstrap_token` 和 `fixture_key` 文件。测试只需这两个文件以及开发包。不要传递主密钥、数据库配置、凭据内容或正式账号。

在已安装的示例工程目录里运行下方命令。`LAB_FILES` 指向这两个临时测试文件的目录，`KIT_DIGEST` 沿用上面核验过的摘要。

```sh
npm test -- "$LAB_FILES" "$KIT_DIGEST"
```

两个浏览器共用本机请求配额。额度不足时，验收程序在相邻场景间等到下一个窗口。遇到实际拒绝时记为失败，不自动重放写入或模型请求。

末行应含 `passed 19 groups`。流程检查兼容性、注册和身份、项目与隔离、审批与纠正、共享和撤回、索引、工具、问答与摘要、节点执行、工作流、证据定位、过期、重登录及响应式布局。完成后由维护者关闭并清理实例。发布测试材料时不要包含临时目录、用户状态或授权文件。协议夹具验证请求与回执，不能用于评价真实模型的准确性。
