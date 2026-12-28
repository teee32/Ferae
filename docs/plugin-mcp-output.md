# MCP 结构化输出与 Microsoft Learn 复验

以下已测结果、失败记录和测量来自 `079661574794a3fff9b2910374d75deadf1de40f:docs/plugin-mcp-output.md`，仅反映当时的输入与环境。当前版本请按文末命令在[隔离测试环境](architecture/platform-validation.md)复验。

历史试验中，Learn 目录与检索结果的协议检查通过。原服务的 HTTPS 直连失败。联网验收使用受限的回环 TLS 测试服务，经许可的 HTTPS 出站访问微软。生产服务没有增加代理、重试或更宽松的网络策略。测试未调用模型，也没有使用个人查询或上游凭据。

## 真实目录

使用官方 [Microsoft Docs MCP 仓库](https://github.com/microsoftdocs/mcp/tree/866ce7dc865ce2097309b0e400c8b83502674d5f) 的 `codex:microsoft-docs` 条目，提交 `866ce7dc865ce2097309b0e400c8b83502674d5f`，ZIP SHA-256 为 `78fa23d8fa0f8ef4615fd6cea8a7ae064ef0febbe1ad721faa88ff9f295c3c31`。上游代码 MIT，文档 CC BY 4.0。只在本地导入，未在仓库分发上游代码或搜索结果。

在 `https://learn.microsoft.com/api/mcp` 上以 MCP `2025-11-25` 读取实际目录。准备、启用、调用前的目录校验共三次。三次 `JSON.stringify(result.tools)` 的 UTF-8 SHA-256 均为 `c05fbcd5ddd5206905a79f263393750672b69d310fd4e32a24a241c0c58a95fc`。该摘要对应在线服务当时返回的有序数组，可能独立于插件仓库发生变化。

| 工具 | 输入属性 | 原始输出 |
| --- | --- | --- |
| `microsoft_docs_search` | `query` 为字符串，带 `default: null` | 根对象中的 `results` 为对象数组。`title`、`contentUrl` 为字符串，`content_omitted` 为布尔值，`id` 和 `content` 为 `["string","null"]`，`extensionData` 为 `["object","null"]`。 |
| `microsoft_docs_fetch` | 必填字符串 `url` | 未声明 `outputSchema`。 |
| `microsoft_code_sample_search` | 必填字符串 `query`，字符串 `language` 带 `default: null` | `results` 为对象数组。`description`、`link`、`language` 为字符串，`content_omitted` 为布尔值，`codeSnippet` 为 `["string","null"]`。 |

`default` 是注释，宿主不会自动填入 `null`。目录声明字段可空不代表本次结果出现空值。实测仅批准并调用 `microsoft_docs_search`，当时的结果行包含 `title`、`content` 与 `contentUrl`。其他两项只发现和审阅，未执行。

## 实现范围

- [受限校验器](../server/plugins/schema.ts)分开处理输入与输出。[HTTPS](../server/plugins/mcp.ts)、[目录二次校验](../server/plugins/catalog.ts)和 [stdio](../server/platform/execution/stdio.ts) 共用输出规则。输入沿用原有单一类型，禁止在输入定义中使用数组形式的 `type`。根仍须为 `type: "object"`。目录固定、漂移检查和授权均使用原始输入输出定义。
- 只有嵌套输出字段和数组元素允许 `type` 恰好包含一个普通类型与 `"null"`，顺序不限。普通类型限 `string`、`boolean`、`integer`、`number`、`array`、`object`。`enum` 始终生效，`required` 约束属性存在。非空值继续检查长度、上下界、整数、数组元素、额外属性和必填字段。
- Schema 上限仍为 32,768 字节、嵌套深度 8。不编译外部定义，不解析远端引用，禁止 `$ref`、`pattern`、`oneOf` 和任意联合。结构化结果的未声明字段也检查 `__proto__`、`prototype`、`constructor`，最多 64 层容器。已有传输层的更低限制继续生效。未提供输出定义时也不能借开放对象携带这些键。
- [MCP 2025-11-25 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)建议同时返回结构化对象和序列化文本，客户端应按输出定义校验结构化结果。[JSON Schema 2020-12 第 6.1.1 节](https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.1) 允许唯一类型名数组。本次只支持上述可空子集。Ferae 仍按顺序保留文本块，成功时再追加序列化的 `structuredContent`。不删去不同的文本，不尝试解析任意工具正文来消除重复。原有字节限制、截断标记、错误处理与凭据检查继续生效。

## 实际验证边界

1. 原包保留官方地址。独立执行 Ferae 的原生目录发现，来源和 DNS 检查通过，TCP 收到 `ECONNREFUSED`，未进入 TLS，返回 `transport_error`。生产连接仍固定已验证地址，拒绝重定向，也不会借用系统代理。
2. [新增联网测试](../tests/v2/platform-mcp-output-upstream.mjs)仅修改 `.mcp.json` 中的地址，另行重打包并核对其他文件摘要。新的回环 HTTPS 端点使用仅测试进程信任的临时证书、随机端口与不可预测的路径。管理员导入并审阅全部三个工具，只授权一个。成员缺少来源确认、确认错误来源或选择未授权工具均被拒绝。
3. 回环服务只接受四组固定的 SDK 会话，共 16 次 POST。每组依次处理 `server/discover`、`initialize`、`notifications/initialized`，然后前三组调用 `tools/list`，最后一组只允许 `tools/call` 一次。唯一检索词为 `Azure Functions triggers`。外发请求复用[预先定义的匿名探针](../tests/v2/platform-marketplace-probe.mjs)，只按步骤构造固定请求，保留现有出站代理和 CA 检查。不会转发本地请求参数、头、ID、登录信息或 `_meta`。
4. Learn 对 `server/discover` 返回 `-32601`，通过 `initialize` 完成版本协商。四次通知返回 HTTP 202 空响应，另十二次均收到有限的 HTTP 200 SSE 响应。测试重新封装单个 SSE 事件并匹配本地 JSON-RPC ID。`result`、`error` 内的内容和字段未裁剪、未改类型。JSON 格式与传输字节可能变化。宿主仍按既有协议保留名称、描述与输入输出定义，未把上游展示属性变成额外权限。
5. 经真实 Fastify、PostgreSQL 及临时测试身份完成安装、审阅、授权、启用、成员调用与停用。`query: null` 仍被拒绝。停用后原选择不能继续调用。上次[收窄目录的验收](plugin-marketplace-compatibility.md#ferae-调用真实-microsoft-learn)保留为独立回归。旧夹具记录的 `upstream_output_supported` 仍以只支持单类型的 `supportedSchema` 判断。正式输出校验改用 `supportedOutputSchema`，本次新增测试经真实安装和调用验证其结果。

### 一次检索的实测结果

共 10 行，两个 JSON 的解析值相同，实际文本字节不同。下表记录一次响应，线上结果随时间变化。复验比较同一次上游调用和 Ferae 返回，两次不同日期的搜索不要求摘要相同。

| 内容 | UTF-8 字节 | SHA-256 |
| --- | ---: | --- |
| 原始文本块 | 29,454 | `9e34ecb4c957af1b0e714da94a1f11f356975717fb382a11b26bbceb2a987556` |
| `JSON.stringify(structuredContent)` | 28,983 | `fd2e90b74bc15fdf766070bee47446634f8605c062d05c07ba7610c7973bf0f9` |
| Ferae 返回，两者以一个换行拼接，无截断 | 58,438 | `aca0722ce13dc0f4a47f9f622b092ac79095073dff7a4d0272e4f0f0c85ca259` |

## 复验

[本地测试](../tests/v2/platform-mcp-output.test.ts)使用 HTTPS 夹具和固定的 Node stdio 测试进程，在没有外部服务的情况下检查校验边界、不同文本保留及拒绝路径。联网测试另行显式运行。先将已审阅、摘要匹配的[原包](https://codeload.github.com/microsoftdocs/mcp/zip/866ce7dc865ce2097309b0e400c8b83502674d5f)保存在 `work/platform-upstream/docs.zip`，并提供本机独占、名称结尾为 `_test` 或 `_e2e` 的 PostgreSQL/pgvector 数据库。需要 `curl` 和 `openssl`。

```sh
node --import tsx --test --test-concurrency=1 tests/v2/platform-mcp-output.test.ts
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx \
  --test --test-concurrency=1 tests/v2/platform-mcp-output-upstream.mjs
```

当时的定向复验共 23 项通过、0 失败、0 跳过。新增本地 4 项及上述 Learn 联网 1 项。旧 HTTPS MCP 7 项、单条 SSE 6 项、收窄版 Learn 1 项通过。在真实非 root Bubblewrap 中另选取原执行套件的 3 项 stdio/MCP 回归，并复测 [Memory 官方程序](plugin-stdio-bundle.md) 1 项，发现 9 个工具，目录摘要 `81db469bfe6897e108345dcc105ac2e5d52cbef6975d361b87adb7a131f923f7`。没有将同一测试的重复运行计入总数。
