# 原生编辑器与版本交接

在浏览器之外编辑文件有两条路径。用户可在本机打开[独立命令行客户端](sdk/native-cli.md)，也可以在自己的应用里实现相同的公开协议。服务不会接收客户端机器上的绝对路径。

| 对象 | 如何取回基线 | 并发写入 |
| --- | --- | --- |
| 项目中的私有源文件 | `GET /api/v1/native-sources/{id}` 获取历史和交接，再按数字版本下载 | 先到版本保持为 head，晚到的不同内容封存为冲突版本 |
| 项目共享产物 | `GET /api/v1/artifact-versions/{id}` 取用户可见的固定版本 | 提交 `expected_version_id`，冲突时保留本地文件与远端版本，双方不会互相覆盖 |

两种 ID 不可互换。服务按原始字节计算 SHA-256。编辑器应保留原文件、已签出的版本和交接 ID。离线期间可以编辑本机副本，恢复连接后先核对当前用户和项目权限。已使用的交接只允许重放相同结果。

## 私有源文件

以下相对路径都以 `/api/v1/native-sources` 为前缀。客户端使用[已绑定会话](frontend/authentication.md)。服务在写入事务中再次检查项目成员资格和写权限。完整字段见[请求示例](api/requests.md)与[接口目录](api/operations.md)。

1. 向集合根路径 `POST /api/v1/native-sources` 提交 `project_id`、`filename`、`channel` 和 `content_base64`。`channel` 必填，取 `manual` 或 `agent`。原始文件最多 8 MiB，文件名最多 180 个字符、240 字节。支持 UTF-8 Markdown 与 nbformat 4 Notebook。可选的 `inputs` 最多 128 条，每项固定同用户、同项目的 `artifact_id`、`version_id`。按项目列出文件时还会返回传递性 `stale`。
2. `GET /{id}` 查询当前版本及交接。`POST /{id}/handoffs` 传版本号 `version` 及 `channel`，再用 `GET /{id}/versions/{version}` 下载原件。对照 `X-Version-Id`、`X-Source-SHA256`、交接中的 `base_version` 和 `base_sha256`。写入独立的私有目录，用明确的文件名打开，不要扫描临时副本。
3. 手动回传用 `POST /{id}/handoffs/{session}/return` 提交相同文件名和 `content_base64`。查看 `outcome`、`version_id`、`version`、`head`、`sha256`。`published` 和 `unchanged` 可完成当前交接。`conflict` 需要下载两份，基于当前 head 新建交接并提交用户确认的合并结果。
4. `workspace` 仅在宿主提供可用的[编辑环境](../server/native-editor/workspace.ts)时可选。用 `GET /api/v1/native-sources?project_id=…` 查询可用性。`GET /{id}/handoffs/{session}/save` 读取稳定保存状态，再向同一交接的 `return` 接口提交用户确认的 `{ sha256 }`。宿主需隔离工作目录、重新授权、拒绝链接和越界路径。位置只供显示。环境 ID 不提供访问权。
5. `POST /agent` 传 `project_id`、`instruction` 和 `target`。新建目标指定文件名，续写目标固定产物和版本。断开时向模型发取消信号，重新连接后按版本历史确认状态。模型不能选择系统命令、路径或运行时。
6. `GET /{id}/edit-context` 读取对象和保护范围。`POST /{id}/edit-boundaries` 传 `version_id`、`kind`、`object_id`，重新定位时还要传规则 ID。`DELETE /{id}/edit-boundaries/{boundaryId}` 解除保护。Notebook 和大于 2 MiB 的源文件只支持整份保护。人工编辑有独立的写入权限检查。模型发布前命中保护返回 `409 edit_blocked`。参见[保护与重定位](agent-edit-boundaries.md)。

资源不可见返回 404，项目只读时写入返回 403。`409 SOURCE_CHANGED` 需要重新下载对应版本，`HANDOFF_CLOSED` 要先检查已封存的回执，`WORKSPACE_UNAVAILABLE` 可提示用户改用手动交接。422 表示源文件校验失败，先保留原件和工作副本。

## 项目版本与 Linux 执行

[项目客户端](../scripts/native-artifacts.ts)通过[公开 HTTP 传输](../scripts/work-client.mjs)读写版本。保留用户签出时的输入版本和来源关系。新版本使用原始文件字节。冲突时 CLI 会把最新版本另存到 `incoming-…`，退出码为 2。网络结果不明时复用交接和同一份内容。更换输入或基线要创建新交接。

`GET /api/v1/projects/{project}/execution` 返回当前可见的执行环境。环境交接由[Linux 执行服务](agent-linux.md)验证调用人、项目、工具版本、授权和输入。只使用本地手工编辑时无需启动 SSH 或执行服务。服务端不会启动客户端的 `vi`、浏览器或 JupyterLab。

## 如何复验

按[贡献指南](../CONTRIBUTING.md)准备 Node.js 24 和仓库依赖。先运行[命令行客户端测试](../scripts/native-client.test.mjs)和[源文件测试](../tests/reading/native-editor.test.ts)，核对文件、摘要、并发回执和 Notebook 的保存规则。后者的数据库用例由完整集成测试运行。

```sh
node --test scripts/native-client.test.mjs
node --import ./scripts/env-test.mjs --import tsx --test tests/reading/native-editor.test.ts
```

在 Linux 准备 Docker Compose、Chromium、Vim、Python 虚拟环境和构建工具。下列命令启用真实编辑器，使用独立数据库和本地模型响应夹具。需要按通用集成测试重现模拟编辑路径时，运行 `npm run test:integration`。

```sh
python3 -m venv work/editor-tools
work/editor-tools/bin/python -m pip install --only-binary=:all: jupyterlab==4.7.0 ipykernel==7.4.0
npm run client:build
npm run build
PATH="$PWD/work/editor-tools/bin:$PATH" npm run test:integration -- --browser --editors
```

- [原生交接](../tests/reading/native-roundtrip.test.ts)通过实际 HTTP 验证交接、重连、并发保存、撤权和版本回查。`--editors` 使用[真实编辑器驱动](../tests/reading/native-editors.ts)操作 Vim 与 JupyterLab。
- `--browser` 还运行[浏览器协作场景](../tests/browser/platform-live-browser.mjs)和[扩展交互](../tests/browser/platform-extension-browser.mjs)。[项目协作回归](../tests/plugins/platform-compatible.mjs)覆盖 Agent 与人工编辑竞争。SSH、执行绑定及授权撤销另见 `npm run test:integration -- --full` 的[环境要求](../CONTRIBUTING.md)。
