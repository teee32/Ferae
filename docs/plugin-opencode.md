# 迁移 OpenCode 的 MCP 配置

Ferae 可以从 OpenCode 的项目配置提取待审阅的 MCP 服务器声明。管理员可以单独上传 `opencode.json` 或 `opencode.jsonc`，也可以把配置放在 ZIP、tar.gz 的根目录或 `.opencode/` 下。只选一份配置。导入前移除私人设置与凭据，不要上传整个开发目录。

## 最小示例

将下列内容保存为 `opencode.jsonc`。此示例明确选择匿名访问 Microsoft Learn。导入只建立待审声明，连接与工具授权另行完成。

```jsonc
{
  "mcp": {
    "servers": {
      "microsoft-learn": {
        "type": "remote",
        "url": "https://learn.microsoft.com/api/mcp",
        "oauth": false,
      },
    },
  },
}
```

- 在[插件管理客户端](frontend/extensions.md)选择文件，经 `client.pluginAdmin().upload(file)` 上传。核对来源、诊断、服务器地址和权限，再决定是否授权。
- 使用 [管理员 CLI](plugin-marketplace-compatibility.md) 时，通过已有 Ferae 管理员会话连接。运行 `npm run --silent plugin:cli -- upload ./opencode.jsonc`，接着用返回的包 ID 执行 `review PACKAGE` 和 `stage PACKAGE`。单份配置走 `upload`。`inspect` 用于从含多个条目的归档里挑选组件。
- TypeScript 调用 `client.pluginAdmin().upload(new File([bytes], 'opencode.jsonc'))`。也可在[管理员目录](plugin-marketplace-compatibility.md)中添加 `ecosystem` 为 `opencode` 的本地或固定 HTTPS 来源，使用原始文件名、版本和原始字节 SHA-256。保留上游授权说明。配置中的 `enabled` 和 `allow` 不会授予 Ferae 权限。

静态远端只接受 HTTPS。部署管理员需要批准来源，工作区管理员需要复核工具目录并单独启用。[现有 HTTPS MCP 限制](plugin-loading.md)继续适用。若目标服务确实需要静态认证，可在该服务的 `headers` 里使用单个 `Authorization` 或 `x-api-key` 的 `{env:NAME}` 占位符，`Authorization` 还接受 `Bearer {env:NAME}`。在 Ferae 中另行绑定，勿在文件、参数或注释内写密钥。

## 兼容边界

| 上游声明 | Ferae 处理 |
| --- | --- |
| 旧版 `mcp.<id>`、新版 `mcp.servers.<id>` | 二选一。跳过 `enabled:false`、`disabled:true`、只有开关的占位项。拒绝开关冲突、重复键、混用目录或多份配置。 |
| 远端省略 `oauth` | 保留地址并报告差异。OpenCode 默认允许 OAuth，Ferae 不会自动登录。显式身份、交互式 OAuth、动态 URL、不受支持的头或固定协议会导致整条服务被跳过。 |
| 环境与文件替换 | 不读取进程环境，不读取引用文件。拒绝 `{file:…}` 和动态键。只在受支持的认证头中把占位符转成待绑定字段。其余可保留的头限安全的静态 `X-` 头。 |
| 本地 `command` | 仅考虑归档内已有的单文件 Node.js、Python 或 sh 入口和固定参数。示例 `["node","./server.mjs"]`。不继承工作区目录或启动环境。命令仍须满足[执行器](plugin-execution.md)的声明、沙箱与授权限制。 |
| `npx`、`uvx`、其他宿主程序、多文件依赖 | 不自动下载或运行。对审阅过的纯 JS stdio 发行包，可按[离线打包说明](plugin-stdio-bundle.md)另行固定版本、依赖与摘要。需要 OAuth 或不兼容传输的服务先保留在原宿主。 |
| OpenCode 原生插件、提供方、权限、技能、超时、共享连接 | 不加载 TypeScript、不执行安装脚本、不继承权限。超时由 Ferae 管理。静态转换只保留生成的兼容清单、声明中选定的本地单文件入口和可识别的根目录许可文件。 |

两个扩展名都接受 UTF-8 JSONC 注释与尾逗号。配置限 1 MiB、32 层、32,768 个容器及值、128 个服务器。解析时检查解码后的键、重复或大小写冲突、危险原型键、注释和禁用项中的已知凭据。检测有局限，仍须人工排除私密内容。包内不保存原始配置和注释，生成的清单包含原配置 SHA-256。不会读取其他目录做配置合并。若多个格式入口冲突，请把所选声明和必需文件单独导出。

## 依据与真实样本

以下已测结果、失败记录和测量来自 `079661574794a3fff9b2910374d75deadf1de40f:docs/plugin-opencode.md`，仅反映当时的输入与环境。当前版本请按文末命令在[隔离测试环境](architecture/platform-validation.md)复验。

核对 [OpenCode 的配置说明](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/services/site/src/docs/content/config.mdx)、[新版](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/services/site/src/docs/content/mcp-servers.mdx)及[旧版 MCP 文档](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/services/site/src/docs/v1/content/mcp-servers.mdx)。在同一提交的 [配置解析](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/packages/core/src/config.ts)、[变量替换](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/packages/core/src/config/variable.ts)、[兼容转换](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/packages/core/src/config/normalize.ts)和 [MCP 客户端](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/packages/core/src/mcp/index.ts)确认了上述语义。采用 [Microsoft jsonc-parser 3.3.1](https://github.com/microsoft/node-jsonc-parser)（MIT），在生成对象前遍历键、注释、值与深度。环境解析和自动连接会带入宿主权限，故未移植。

下表链接固定至实际提交及文件，摘要针对未经修改的单份声明。未将上游项目源码或配置重新分发。

| 复验 ID 与上游 | 许可 | 原始 SHA-256 | 真实审阅结果 |
| --- | --- | --- | --- |
| [opencode · anomalyco/opencode](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/.opencode/opencode.jsonc) | MIT | `c1c4e3544716f4ee4fa58e88a04001a7fc2d3a55e3cbdbe7457333da6171ec86` | 不支持。尾逗号可解析，MCP 目录为空，不读取本地引用。 |
| [beep · beep-effect/beep-effect](https://github.com/beep-effect/beep-effect/blob/e3f1684ce4fde3993964f41f7cf843f7364c35ed/opencode.jsonc) | Apache-2.0 | `09b6047ce9bb9e630c20455ec4a3df4552251c0edddd4744b1e1381673d2df30` | 部分。新版目录保留一条 ui-skills HTTPS，提示 OAuth 差异。 |
| [racing · racedirector/iracing-data-api](https://github.com/racedirector/iracing-data-api/blob/5043689c61be4a355fc30772244f0badb4cfd1f9/opencode.jsonc) | MIT | `af099a51fed3768e529270dfcef8a46958117e890e6fc2122893ffa5c9f7ebfa` | 不支持。HTTP 和 pnpm 均已禁用。 |
| [kronk · ardanlabs/kronk](https://github.com/ardanlabs/kronk/blob/2f07da1915f6f9d36f2bb0761aafa9bcae9ab986/.agents/default/opencode/opencode.jsonc) | Apache-2.0 | `fb8825e64f76a14aa7f8b57d1f4ab994e5682280f3ea4d082e2d09a463d27324` | 不支持。跳过本机 HTTP 与 gopls 命令。 |
| [libris · PlagueHO/libris-maleficarum](https://github.com/PlagueHO/libris-maleficarum/blob/3722a8c83ba454b6f32f139f1b25f9f34d206c59/.opencode/opencode.jsonc) | MIT | `ffd2d25221cbe6731432f5a6ba94c833cf25e6a792d7b562ea7011aa48736e90` | 部分。保留 Learn 和 6 条 GitMCP，跳过两条 npx。 |
| [zure · Zure/az-infra-harness](https://github.com/Zure/az-infra-harness/blob/dcce37ab101a0d87a9bf5930e6dc9217412147db/opencode.json) | Apache-2.0 | `ad63f1368bca0e4105662cef53eb47e98dc206168dea91640da51d6c3dba09fb` | 部分。旧版保留一条 Learn，丢弃上游全部技能授权。 |

使用隔离 PostgreSQL 与真实 Ferae HTTP API，六份原文件均通过目录预览与 SDK 上传，两条路径复用同一包。三份配置共生成九条待审 HTTPS 声明。已复核普通成员访问与未批准来源返回 403、陈旧摘要返回 409、含测试凭据的注释返回 422 且没有落库。Zure 样本的 Learn 来源获准后，工具列表仍为空。未启用安装、未调用远端工具、未执行任何上游命令。单独的 Learn 查询实测见 [MCP 互操作记录](plugin-mcp-output.md)。

## 复验

先按仓库测试说明准备一次性数据库与 `work/v2-tests/.env`。将原文件放入 `work/opencode-samples/<复验 ID>/opencode.jsonc`，仅 zure 使用 `opencode.json`。可设 `VIBE_OPENCODE_CACHE` 指向自备缓存。也可仅对第二条命令设 `VIBE_OPENCODE_FETCH=1`，允许测试脚本通过 curl 从固定的 GitHub 原始文件地址读取缺失声明，不跟随重定向，不保存下载副本。两种方式都检查摘要。

```sh
node --import tsx --test tests/v2/platform-opencode.test.ts
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx \
  --test --test-concurrency=1 tests/v2/platform-opencode-upstream.mjs
```

当时的定向验证 22 项通过，0 失败，0 跳过。包括 [OpenCode 本地边界](../tests/v2/platform-opencode.test.ts) 5 项、[上游声明](../tests/v2/platform-opencode-upstream.mjs) 1 项与 6 个子测试，以及原有市场转换、敏感配置和真实归档回归 10 项。另从锁定地址重新读取六份公开文件，逐一确认与离线缓存及上表摘要一致。该组验证范围为解析、SDK 与服务端，未计入浏览器、CLI 和远端工具执行测试。
