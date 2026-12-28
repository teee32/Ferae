# Ferae 离线示例包

本套件包含两个可单独审阅的插件。每个 ZIP 只有一份清单和一个隔离 Worker。CSV 插件可以申请调用项目内的 `plot_csv`，写作插件可以把用户选择的图表版本加入 Markdown。二者都不需要模型密钥、网络权限或外部执行环境。

需要一个明确启用插件的 Ferae 实例、可写的测试项目和支持隔离宿主的独立 HTTPS 或 localhost 客户端。服务端只提供 API。客户端开发者可在 `SOURCE.json` 所指提交中查看 `docs/frontend/extensions.md`、`docs/frontend/extension-host.md` 和 `docs/plugins/README.md`。

## 核对来源

1. 通过可信渠道取得发布者提供的 SHA-256，先核对 `ferae-ui-kit.zip`，再将其解压到新的目录。进入 `ferae-ui-kit` 执行 `sha256sum -c SHA256SUMS`。
2. 检查 `SOURCE.json` 中记录的提交、源文件路径、文件摘要及各 ZIP 的摘要。同包校验只能发现内容变化，真实性要通过可信来源核对。
3. 检查 `plugin.json` 和 `ui/main.js`，确认两个包都没有额外程序和外部工具服务。新清单使用 `ferae-domain`。已安装包中的 `vibe-domain` 仍按原协议读取。修改代码后应递增插件版本并重新审核。

## 安装与批准

1. 部署管理员按需开启 `PLUGINS_ENABLED=true`。确认执行任务的 worker 在线，当前项目可以发现 `plot_csv`。管理员用已登录的 `@ferae/client` 创建 `const admin = client.pluginAdmin()`，检查 `await admin.capabilities()` 中的 `enabled` 和 `can_manage`。
2. 对 `isolated-csv.zip` 与 `isolated-writing.zip` 分别调用 `const pkg = await admin.upload(file)`。只选择单个插件 ZIP。用 `const review = await admin.review(pkg.id)` 查看兼容性、能力和来源，核对 `review.pkg.files` 的字节摘要。
3. 管理员确认暂存后执行 `const staged = await admin.stage(pkg.id)`。若已有安装，先检查其状态和版本，避免覆盖已有决策。审核者选定入口和允许的工具后，再调用以下函数。传入审阅过的 `ui/main.js` 的 SHA-256。CSV 制图传入 `['plot_csv']`，只编辑 CSV 或使用写作插件时传入 `[]`。

```js
export function approveWorker(admin, staged, sha256, tools) {
  return admin.grant(staged.id, {
    version: staged.version, skills: [], domain: true,
    frontend: { sha256, tools },
  })
}
```

4. 用 `const ready = await admin.show(staged.id)` 检查状态已为 `ready`，通过 `admin.tools(ready.id)` 复核工具。首次启用时，用户明确确认后执行 `await admin.enable(ready.id, ready.version, ready.catalog_digest, null)`。遇到冲突就停止并重读当前安装、授权及工具目录。
5. 在独立客户端用 `@ferae/extension-host` 挂载已启用的工作台。每次挑选版本、保存、发起任务和取消都要由可信宿主提示用户确认。不得把会话、服务地址以外的连接凭据或未经选择的文件内容发给插件。

### 可选的本地目录

部署者可把 `catalog.json` 和两份插件 ZIP 放在由管理员维护、服务可读、普通用户不可写的同一目录，避免符号链接和硬链接。保留已有目录配置，按需选用单包上传。

- 直接运行 Node.js 时，将 `FERAE_PLUGIN_CATALOG_FILE` 指向 `catalog.json` 的绝对路径。
- 使用 Compose 时，设置 `FERAE_PLUGIN_CATALOG_DIR` 为宿主上的目录绝对路径，确保容器内用户可读。保留原 profiles，在 Compose 命令中加上 `-f compose.yaml -f deploy/compose.plugin-catalog.yaml`。先用 `config --quiet` 检查，再用同一配置部署。备份和恢复进程还需传入 `FERAE_COMPOSE_OVERRIDE_FILE="$PWD/deploy/compose.plugin-catalog.yaml"`。另行保管目录和插件 ZIP，恢复时复核目标机器的目录和摘要。
- 通过 `admin.catalog({ ecosystem: 'agent-plugin' })` 找到与 `SOURCE.json` 的包 ID、版本和摘要一致的条目。用户选择后用 `admin.preview(row)` 获取包并从上面的审阅步骤继续。预览本身不授予权限。

## 验收固定版本

在同一项目的 CSV 工作台输入以下数据。

```csv
month,count
Jan,12
Feb,18
Mar,15
```

1. 选择“生成 SVG”，分别核对并批准保存 CSV 和制图任务，记录图表版本 ID。
2. 在 Markdown 工作台输入报告正文，选择“引用 SVG 版本”，在可信宿主中选定刚生成的版本。保存前核对正文、引用和本次保存是否包含完整草稿。
3. 重新打开 CSV，修改数值并生成另一幅图表。再次打开原报告，核对引用仍然指向第一份图表的版本 ID。再次读取图表时重新确认指定版本。停用插件后，宿主应关闭并拒绝旧授权操作，历史版本仍受项目权限控制。

## 从源码复建

在指定提交的干净检出中使用 Node.js 24 和锁定依赖。从仓库根目录执行以下命令。若目标位置已经存在，另选新目录。打包工具会按本地目录重新导入产物并核对入口、能力、文件摘要与外层归档，不会连接运行中的服务或自动启用插件。

```sh
npm ci
npm ci --prefix server/workbench
mkdir -p work
node --import tsx scripts/platform-ui-kit/build.mjs work/ui-kit
(cd work/ui-kit && sha256sum -c ferae-ui-kit.zip.sha256)
```

只做本地复核时运行 `node --import tsx scripts/platform-ui-kit/build.mjs --verify`。此模式要求两份插件示例和提交中的源文件一致，在临时目录中打包和复验，结束后删除临时内容，不产生发布包。
