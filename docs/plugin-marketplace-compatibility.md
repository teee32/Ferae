# 插件目录、兼容性与复验

Ferae 沿用已有账号、工作区安装、版本化授权和插件审阅流程。目录由部署管理员维护，默认未配置。开启插件后，工作区 owner 或 admin 可以查看目录、预览和管理安装。成员只使用已启用且获准的组件。浏览目录不会访问外部服务。独立 Workbench 的令牌和插件目录不可用于这里的 API。

## 在本地开始

在 Linux 使用 Node.js 24 和 `npm ci` 安装的根依赖。先按[部署说明](deployment.md)配置开发数据库、密钥、公开来源与独立前端允许列表。请使用一次性实例。以下命令从本机示例生成目录，启动 API 和任务处理器。

```sh
FERAE_PLUGIN_CATALOG_FILE="$(node tests/plugins/platform-marketplace-catalog.mjs work/catalog)" &&
  test -f "$FERAE_PLUGIN_CATALOG_FILE" &&
  export FERAE_PLUGIN_CATALOG_FILE &&
  PLUGINS_ENABLED=true HOST=127.0.0.1 RUN_WORKER=true npm run dev:server

```

从[独立客户端](frontend/extensions.md)以管理员会话读取目录，搜索 `report`、`csv` 或 `writing`。检查版本、归档摘要、转换诊断、权限增量和程序。CSV 和写作示例需要领域与前端权限，CSV 还需 `plot_csv`。Python 报告工具须按[执行指南](plugin-execution.md)先验证非 root 沙箱，再授权 `generate_report` 和相应环境。暂存后保存授权并确认启用。插件不会获得项目中的全部文件。

[示例生成器](../tests/plugins/platform-marketplace-catalog.mjs)输出目录配置的绝对路径，默认只读仓库内的三个示例。其余模式显式启用，变更模式时使用新目录，已有文件内容不同会报错。

```sh
# 下载 4 个固定提交的公开 ZIP，核对 SHA-256 后，作为只读本地镜像使用
node tests/plugins/platform-marketplace-catalog.mjs work/catalog-mirror --mirror

# 在允许直连 GitHub 的部署中，改为产品的 GitHub 下载适配器
node tests/plugins/platform-marketplace-catalog.mjs work/catalog-github --github

# 可选。下载固定 npm 发布包并在沙箱实际验证后，将已验证的产物加入目录
NODE_ENV=test node --import tsx --test tests/execution/platform-execution-memory.mjs &&
  node tests/plugins/platform-marketplace-catalog.mjs work/catalog-memory --memory
```

运行服务前将 `FERAE_PLUGIN_CATALOG_FILE` 设置为所需的配置文件路径。`--mirror` 与 `--github` 二选一。镜像下载器只对内置的固定公开地址使用 curl，允许沿用部署的 HTTPS 代理，不跟随重定向。再次运行时复查本地文件。无联网需求的主机可以离线复制整个目录。

## 管理目录

`FERAE_PLUGIN_CATALOG_FILE` 指向由管理员控制的普通文件。配置上限 1 MiB，最多 256 条，ID 唯一，`upload` 保留给用户上传。只在目录请求时读取配置。可以同时配置多种来源和同一插件的多个版本，版本间用不同 ID。每项必须有明确版本或提交、适配器以及实际归档字节的 SHA-256。以下为可直接使用的 GitHub 条目。

```json
{
  "schema_version": 1,
  "sources": [{
    "id": "brand",
    "title": "Anthropic Brand Guidelines",
    "source": "github",
    "repo": "anthropics/skills",
    "commit": "719bc4d770751e89b8937629f83a2f87bcdef070",
    "version": "719bc4d770751e89b8937629f83a2f87bcdef070",
    "ecosystem": "agent-skill",
    "entry": "skill:skills/brand-guidelines",
    "sha256": "c1e62c21caa10bc8fdc78b136cb9af9eb08aadc6451955f3cdc2b646fb905cd0"
  }]
}
```

保留 `id`、`title`、`version`、`ecosystem`、`entry` 和 `sha256`，按部署方式选择文件来源。`description` 可选，独立单包可以省略 `entry`。

| `source` | 额外字段与边界 |
| --- | --- |
| `local` | 只加 `"path":"brand.zip"`。路径相对于配置目录。拒绝上跳、绝对路径、符号链接和硬链接。Linux 还会按已打开的文件描述符复核真实路径。上传者不得写配置或目录。 |
| `https` | 只加 `"url":"https://packages.example.org/brand.zip","filename":"brand.zip"`。URL 必须固定，不允许凭据、查询串或片段。显式 `"private":true` 才可访问该来源的私有或回环地址。内部 HTTPS 仍须通过证书校验，可通过 `NODE_EXTRA_CA_CERTS` 加载受信任 CA。需登录的目录请由管理员在受信环境同步到 `local`。 |
| `github` | 只加 `repo` 和 40 位小写十六进制 `commit`。通过 GitHub codeload 读取指定提交 ZIP。不支持分支名、标签、Git 子模块、安装脚本或自动认证。 |

远端来源复核全部 DNS 结果，连接固定在已检查地址，保留 TLS 主机名检查。拒绝元数据服务、重定向、HTTP 内容编码和非 200 响应。产品不继承环境代理，不发送 cookie 或认证头。总时限 20 秒，每个 API 进程最多同时处理两次预览或导入。故障时拒绝安装，可以先核验再导入本地镜像。公有域名、私网目录、MCP 工具来源和执行环境分别授权。

单独上传支持 ZIP、tar.gz、tgz、SKILL.md 和受支持的 JSON。沿用 [归档检查器](../server/plugins/archive.ts)，不直接解压到宿主路径。归档及展开文件总量各 64 MiB，单文件 16 MiB，最多 2,000 个文件和 12 层路径。清单和单个技能各不超过 1 MiB。拒绝路径逃逸、大小写或 Unicode 别名、链接、超限归档和已识别的敏感配置。转换后复核合成文件的名称和大小。检查范围是选中后仍会存档的文件，包括根目录及嵌套的 Claude、Codex 市场清单、`.mcp.json`、`.app.json` 和清单引用的本地 MCP 或 Apps 配置。停用的组件也不能带入已识别的明文凭据。已从选择范围裁掉的兄弟目录不会影响导入。支持手动密钥占位符，检查过程不会解析为环境变量。凭据字段检查无法识别任意文本或程序中的秘密，上传前仍应清理私有文件和密钥。

## API 与更新

所有路径都以 `/api/v1` 开头。使用 Ferae 会话和现有 CSRF 机制。接口定义见 [contracts.ts](../server/platform/marketplace/contracts.ts)。

| 操作 | 请求与结果 |
| --- | --- |
| 搜索 | `GET /plugin-catalog?q=docs&ecosystem=codex-marketplace`。可按名称、介绍、来源 ID、条目路径、版本、仓库、提交或摘要搜索。返回公开展示信息，隐藏本地路径和私有地址。 |
| 预览 | `POST /plugin-catalog/:id/preview` 提交归档 SHA-256 和下文的 `expected`。服务器在下载前比对目录身份，再复核实际字节与生态。返回 201、`source`、`compatibility` 和存档包。 |
| 本地目录 | `POST /plugin-catalog/inspect` 以 multipart `file` 上传。只列出子项，不存档。选定后向 `POST /plugin-catalog/import?entry=…&sha256=…` 再提交同一文件，URL 参数要编码。建议始终回传摘要以防两次提交间文件替换。 |
| 普通包 | 既有 `POST /plugin-packages` 继续接受单个包。直接上传不会跟随清单里的外部链接。 |
| 升级前比较 | `GET /plugin-packages/:id/compatibility` 读取最近 100 个来源记录和相对当前已启用同名安装的新增权限。`GET /plugin-packages/:id` 可查看完整程序、依赖版本和文件索引。 |
| 安装和授权 | `POST /plugins` 提交 `package_id`。同一未移除包重复安装返回原安装。`PUT /plugins/:id/grant` 带当前 `version` 和全量所需授权。HTTPS MCP 先授权服务，用 `POST /plugins/:id/prepare` 发现目录，再审核并授权具体工具。 |
| 启用、停用与卸载 | `POST /plugins/:id/enable` 提交当前 `version` 与 `catalog_digest`。`POST /plugins/:id/disable` 或 `DELETE /plugins/:id` 提交当前 `version`。版本冲突需刷新。 |

### 防止选中条目被替换

从列表选取上文的 GitHub 来源后，向 `POST /api/v1/plugin-catalog/brand/preview` 发送下面的请求。旧调用仍可只提交 `sha256`。同一 ZIP 可以含多个插件，建议新客户端一并提交列表返回的来源身份。

```json
{
  "sha256": "c1e62c21caa10bc8fdc78b136cb9af9eb08aadc6451955f3cdc2b646fb905cd0",
  "expected": {
    "source": "github",
    "ecosystem": "agent-skill",
    "version": "719bc4d770751e89b8937629f83a2f87bcdef070",
    "entry": "skill:skills/brand-guidelines",
    "repo": "anthropics/skills",
    "commit": "719bc4d770751e89b8937629f83a2f87bcdef070"
  }
}
```

若提供 `expected`，六个字段均须出现。未指定条目用 `entry: null`，本地和 HTTPS 来源的 `repo`、`commit` 均为 `null`。对象不完整返回 400。已有来源的身份或摘要发生变化返回 409。来源被移除返回 404。Ferae 会刷新列表，用户须重新选择。上游路径、下载凭据、私有地址不属于请求参数。

预览只保存经过验证的包和来源锁。迁移 `052-plugin-sources.sql` 按包记录来源、提交、原始归档摘要和所选子项。旧包没有来源记录时返回空数组。归档摘要与按文件索引计算的包摘要用途不同。多个来源或重新打包可能得到相同包。每个工作区内，同一目录 ID 和所选条目的初次预览会串行校验，已记录的版本不能换成其他归档，原归档也不能改写为其他版本。即使新归档解出不同的包 ID，此限制仍然生效。变更内容应使用新的版本或来源 ID。另一个工作区独立审阅。用户可以在同一版本中明确切换不同条目。多来源历史逐条显示版本、摘要、生态与转换诊断。繁忙返回 429，下载失败返回 502。

### 审阅权限和回退

切换时，独立客户端应显示当前与目标包的版本、摘要和已保存的授权。取消不会改变安装。客户端提交 `expected_active` 表明管理员审阅时看到的状态。值为 `null` 只允许从没有启用同名插件的状态激活。值为 `{ id, version }` 只允许替换这个工作区中同名安装的指定修订。任一端变化时返回 409，重新取得两端信息后再决定。切换与检查在同一事务中，拒绝不会撤销其他管理员刚启用的版本。

`admin.enable(id, version, catalogDigest, expectedActive)` 的第四个参数使用相同格式。CLI 首次启用可在摘要后追加 `none`。升级或回退时使用 `enable INSTALLATION VERSION CATALOG_SHA ACTIVE_INSTALLATION ACTIVE_VERSION`。这里的两个版本号都是安装修订，区别于清单中的发布版本。为兼容旧客户端，省略可选参数时仍只检查目标安装和目录摘要。多管理员环境请提供这个参数。

新包默认无授权。`compatibility.added` 比较当前已启用同名安装的实际授权。相同名称的技能从仅手动扩展到模型可调用，或从仅模型调用扩展到用户可调用，均需复核。执行器能导入包内辅助模块，故程序绑定包含整个包的摘要、依赖声明、参数、文件范围和超时。仅改变辅助文件也会触发程序复核。

HTTPS 服务器须有固定地址，最多绑定一个动态认证头，其余仅支持可打印的静态 X- 请求头。改变同源 HTTPS 路径或请求头也会更新绑定摘要。授权界面应只提供符合配置条件的组件，并保留已有授权的撤销入口。实际可用性仍取决于管理员允许的来源、密钥和实时工具目录。Worker 预览复用正式授权校验，入口超过 512 KiB、存在 BOM、资源摘要不符或要求宿主未提供的必需能力时，不会把界面和相关文件权限列为可授权项，独立可用的领域声明仍可审阅。

启用新版本时，原版本在同一事务内停用。若需回退，保留旧安装，重新审阅授权、确认目录，再以旧安装最新版本号启用。此时新安装会停用。回退不会恢复旧任务的授权修订。卸载后重装得到新的安装 ID，须重新授权。已发布文件继续受原有项目权限和不可变版本约束。卸载不会删除这些产物或包历史。

### 从早期示例目录升级

Ferae 1.0.1 使用独立的插件版本号。下列示例采用正式的扩展字段和 Worker 接口。Agent Plugins 的 `$schema` 仍为 1.0.0，插件协议仍为 1。已封存的包保留原始字节，旧安装可继续使用。具体字段见[升级已有插件](plugins/README.md#升级已有插件)。

| 发行物 | 当前版本 |
| --- | --- |
| CSV、写作、预算与统计工作台 | `isolated-csv`、`isolated-writing`、`isolated-budget`、`isolated-statistics` 均为 1.0.2 |
| 本机 HTML 示例、场景适配器和报告工具 | `circuit`、`writing`、`isolated-scenario`、`skill-report` 均为 1.0.1 |
| 可选 Memory 样例 | 上游程序与清单版本仍为 2.2.4，新归档的目录版本为 `2.2.4+ferae.1` |

先生成新目录，核对每个 ZIP 的 SHA-256，再切换目录文件。保留已有安装，重新预览、安装并授权新包。同一来源 ID、条目和版本对应不同字节时，服务返回 409。不要删除数据库中的来源锁。

[升级演练](../tests/plugins/platform-example-upgrade.test.mjs)读取[三份已发布的 1.0.1 归档](../tests/fixtures/plugin-upgrade)，逐个核对旧包摘要，再验证相同版本下修改 Worker 会遭拒。升级到 1.0.2 必须重新核对入口摘要并授权。回退到原安装后，旧工作台仍须获取最新授权修订，先前保存的项目版本按原权限可读。

```sh
# 使用一次性测试数据库，浅克隆可运行
NODE_ENV=test FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env \
  --import tsx --test tests/plugins/platform-example-upgrade.test.mjs
```

## Ferae 管理 SDK 与命令行

下文 SDK 和 CLI 示例使用 `brand`。默认示例目录只含 `report`、`csv`、`writing`。请先用 `--mirror` 或 `--github` 生成目录，或按[管理目录](#管理目录)手动配置 `brand`，将服务端 `FERAE_PLUGIN_CATALOG_FILE` 指向该文件并重启。

[公开 TypeScript SDK](frontend/sdk.md)使用 Ferae 的 `/api/v1` 和生成的请求、响应类型。`client` 是已登录的实例。退出、切换账号或卸载视图时调用 `lifetime.abort()` 并清除旧预览与选择。安装和授权由工作区 owner 或 admin 操作。不要使用 Workbench 令牌。

```ts
const lifetime = new AbortController()
const admin = client.pluginAdmin(lifetime.signal)
const { items } = await admin.catalog({ q: 'brand', ecosystem: 'agent-skill' });
// 保留实际展示给管理员的那一行，在用户明确选定后再调用。
async function inspectSelected(selected: (typeof items)[number]) {
  const preview = await admin.preview(selected)
  return admin.review(preview.id)
}
// 用户选定后传入对应行，显示 compatibility、sources 与 pkg。
// 再次确认暂存时才使用 admin.stage(review.pkg.id)。
```

[CLI](../domain-sdk/plugin-cli.ts) 使用 Node 24。在可信终端设置 `FERAE_ORIGIN` 和 `FERAE_SESSION_FILE`。后者指向权限 0600 的临时文件，仅保存会话 Cookie 值。切勿将会话写入命令参数、配置文件或版本库。反向代理下可设 `FERAE_PUBLIC_ORIGIN`。仍兼容 `VIBE_ORIGIN`、`VIBE_SESSION` 和 `VIBE_PUBLIC_ORIGIN`。只接受 HTTPS 或本机回环 HTTP，拒绝重定向。CLI 不打印服务端错误正文，省略原始服务器声明、认证和进程参数等敏感字段。通过[插件管理接口](frontend/extensions.md)查看授权范围，密钥在受信客户端的保险箱中单独处理。

以下示例针对上文的 `brand`。`jq` 用于从已查看的列表中选出完整一行，不重新查询。逐步执行，手动把预览返回的 `id` 填入 `PACKAGE_ID`，暂存返回的 `id` 填入 `INSTALLATION_ID`。每次变更后重新核对该安装的 `version` 和 `catalog_digest`，分别更新 `VERSION`、`CATALOG_DIGEST`。

```sh
npm run --silent plugin:cli -- capabilities
rows=$(npm run --silent plugin:cli -- catalog brand agent-skill)
printf '%s\n' "$rows" | jq '.items'
# 看过来源、版本、SHA-256 和条目后，选中对应 ID
printf '%s\n' "$rows" | jq -e '.items[] | select(.id == "brand")' |
  npm run --silent plugin:cli -- preview
npm run --silent plugin:cli -- review "$PACKAGE_ID"
npm run --silent plugin:cli -- stage "$PACKAGE_ID"
# 示例仅授权一项技能。version 必须来自刚审阅的安装
jq -n --argjson version "$VERSION" '{version: $version, skills: ["brand-guidelines"]}' |
  npm run --silent plugin:cli -- grant "$INSTALLATION_ID"
npm run --silent plugin:cli -- show "$INSTALLATION_ID"
npm run --silent plugin:cli -- enable "$INSTALLATION_ID" "$VERSION" "$CATALOG_DIGEST" none
```

- 单包用 `upload FILE`。支持 ZIP、tar.gz、tgz、SKILL.md、opencode.json 和 opencode.jsonc，拒绝非普通文件、末段符号链接和超过 64 MiB 的文件。多条目包先运行 `inspect FILE`，将选中的 `items[]` 通过标准输入送给 `import FILE`。后者要求条目名和原始归档 SHA-256。SDK 对应 `upload(file)`、`inspect(file)` 和 `importEntry(file, row)`。
- `packs` 列出存档包，`list` 列出安装。`review PACKAGE` 查看兼容性、权限变化、来源及文件索引。`stage PACKAGE` 重复调用返回已有安装，可能已有授权。`grant INSTALLATION` 接收完整 JSON，必填 `version` 和 `skills`，其他字段限于 `domain`、`frontend`、`execution` 和无需密钥的 `servers`。省略旧权限会撤销它们。服务端逐项校验。
- 匿名 HTTPS MCP 先明确授权服务和空 `tools`，再运行 `prepare INSTALLATION VERSION`。通过 `tools INSTALLATION` 审核发现结果，重新提交带当前版本和明确工具名的完整授权。带认证的服务器请在 Ferae 界面完成授权及后续维护。
- 升级时对新版本重走预览、暂存和授权步骤。回退时用 `show INSTALLATION` 重新审阅旧安装。两者都用 `enable INSTALLATION VERSION CATALOG_SHA ACTIVE_INSTALLATION ACTIVE_VERSION` 明确切换。前三项来自目标安装，后两项来自当前启用的同名安装。已启用的同名安装会在同一事务内停用。遇到 HTTP 409 时刷新状态并重新审阅，CLI 不自动重试。`disable INSTALLATION VERSION` 停用，`remove INSTALLATION VERSION` 卸载。用完后清除进程环境中的会话。

为纯 JavaScript stdio 服务准备独立插件，可用 [离线 npm 打包器](plugin-stdio-bundle.md)。管理员审阅入口与每个原始归档后，用 `npm run --silent plugin:bundle -- LOCK.json CACHE_DIR --out FILE.zip` 构建，再通过本页的上传与审核流程安装。

## 兼容范围

`direct` 表示原格式可由当前适配器读取。`converted` 表示需要本地转换。`configuration` 需要配置地址或认证。`environment` 需要独立执行环境。`partial` 会列出跳过的组件和迁移建议。`unsupported` 没有可用组件。`refused` 代表检查阶段明确拒绝的目录条目。严重的归档、凭据、版本或结构风险也会直接返回 4xx，并且不存档。兼容等级反映导入结果，每种等级仍须单独审阅和授权。`converted` 布尔字段可以与 `partial` 等其他等级一起出现。

| 生态 | 已实现 | 主要限制 |
| --- | --- | --- |
| `agent-plugin` | 1.0.0 清单和 1.1.0 兼容视图。识别技能、MCP、`ferae-domain` 领域与 `ferae-execution` 执行声明。兼容[已有插件](plugins/README.md#升级已有插件)。两种版本的含点名称均映射为清理后的前缀加原名 SHA-256 前 24 个十六进制字符。保留原始清单字节。 | 1.0.0 仍严格校验字段。1.1.0 的未知字段和未实现扩展仅作诊断。无效 MCP 结构会停用相应组件。格式错误的 JSON、明文凭据仍会阻止整包入库。不执行 hooks。 |
| `agent-skill` | 单个 `SKILL.md`、目录或打包仓库中显式选择 `skill:skills/name`。支持安全的 YAML 子集。兼容小写文件名。 | 只把审核通过的文本作为技能。`allowed-tools`、命令替换、参考文件和附带的脚本都不会自动取得执行权。 |
| `claude-plugin` | `.claude-plugin/plugin.json`、技能、用户触发的 Markdown 命令、声明式 MCP。 | 不执行 hooks、宿主程序、独立 Agent 或登录流程。依赖单独审核。插件名须符合原 Ferae 命名约定。 |
| `claude-marketplace` | `.claude-plugin/marketplace.json` 或单独 `marketplace.json`。选择 `claude:name` 和包内相对路径，检查 `pluginRoot`、清单名称和冲突项。允许只在目录内声明的技能子集。 | 外部仓库须单独锁定。拒绝安装命令和取认证头的脚本。未附带本地插件文件的目录仅可浏览。未实现全部 Claude Code 策略与组件合并语义。 |
| `codex-plugin` / `codex-marketplace` | `.codex-plugin/plugin.json`，`.agents/plugins/marketplace.json` 和 `api_marketplace.json` 的本地条目。选择 `codex:name` 或 `codex-api:name`，投影到技能和 MCP 适配器。 | 不导入 Apps、OAuth、hooks、自动引导或上游管理策略。多清单包请明确选择目标条目。 |
| `mcp-registry` | 单个 `server.json` 或公开目录响应的单页，最多 512 项。按 `registry:namespace/name@version` 选择。固定 Streamable HTTP 和受支持的认证头占位符。 | 跳过动态地址、旧 SSE、OAuth、依赖环境插值的请求头。拒绝弃用项。npm、PyPI、OCI 等元数据只报告包名与版本，不在线安装。 |
| `mcp` | 单独的 `.mcp.json` 或 `mcp.json`，按既有工具协议检查。 | HTTPS 需精确来源、工具和数据外发确认。本地 stdio 只支持已打包并获得沙箱授权的入口。不直接运行 `npx` 或 `uvx`。MCP Apps HTML 需另行适配。 |
| `opencode` | [JSON 与 JSONC](plugin-opencode.md) 格式的 `opencode.json` 或 `opencode.jsonc`。支持 `mcp.servers` 和旧 `mcp`、静态 HTTPS、受限认证占位符、已打包的单脚本 stdio。 | 只保留兼容声明、所需脚本和许可证。跳过交互式 OAuth、禁用项与动态命令。拒绝文件插值与冲突声明。不加载宿主 TS、npm 插件或环境。 |

兼容层把受支持的子集转换到 Ferae 已有的三种内部格式。`source` 和 `compatibility.ecosystem` 用于识别输入生态。请同时检查 `model.unsupported`、`model.execution`、`model.diagnostics` 和文件索引。需要本地代码时，按[离线执行清单](plugin-execution.md)重打包。需要独立前端时，按[宿主 SDK](plugin-frontend-sdk.md)迁移到声明式 Worker。

### 共享目录与组件选择

多个可选的 Claude Marketplace 条目可以使用同一个本地目录。如果目录里没有独立插件清单，且当前条目声明了组件，导入时只发现所选条目声明的组件。举例来说，单独选择 `skills` 不会赋予同目录的默认命令或 `.mcp.json` 任何权限。需要 MCP 的条目应在 `mcpServers` 明确列出 `./.mcp.json` 或所需服务。预览会列出已忽略的入口。合法引用的配套文件和许可证仍可保留在包内。组件选择限制的是入口发现，不能代替对整个包的审核。未显式指定组件、只有一个条目使用目录或目录中有独立清单时，沿用原有的默认发现与清单检查。

已有版本仍然使用当时封存的内容和授权。如曾从共用目录导入插件，应先复查已启用的组件，必要时立即停用或撤销，再从固定来源重新预览和安装。导入器不会静默改写已安装版本。

这是 Ferae 的导入边界。[Claude 清单文档](https://code.claude.com/docs/en/plugins/manifest-reference#how-entry-fields-combine-with-plugin-json)分别说明了市场字段与独立清单的合并，以及[每类组件的默认目录](https://code.claude.com/docs/en/plugins/manifest-reference#how-each-key-combines-with-its-default-location)。Ferae 对共享目录采用更窄的选择范围。

### 旧版清单的扩展提示

Agent Plugins 1.1 的未知命名空间不提供执行权限。兼容性审阅会校验已封存的 `plugin.json`，并将当前导入器识别的未实现扩展提示补充到旧版诊断中。不会执行扩展、展示配置值或改写原始来源行。

## 真实样本和限制

本节记录此前在固定公开样本上观察到的导入与执行结果。执行权限、运行环境和外部端点可能变化。当前版本请按下文命令在[隔离测试环境](architecture/platform-validation.md)复验。

下面四个公开仓库的原始 codeload ZIP 按完整提交与 SHA-256 固定，校验值见[目录生成器](../tests/plugins/platform-marketplace-catalog.mjs)。测试通过真实 PostgreSQL 和 Ferae 的 Fastify 路由读取本地镜像。选取子目录或合成兼容清单发生在导入阶段。没有把上游安装命令作为测试步骤。

| 上游版本与许可证 | 导入、授权与实际执行 |
| --- | --- |
| [Anthropic Skills](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070) `719bc4d770751e89b8937629f83a2f87bcdef070`。`brand-guidelines` 与 `skill-creator` 为 Apache-2.0，其余按各自许可。 | `skill:skills/brand-guidelines` 直接识别一个技能。管理员只批准该技能，成员通过 `SkillProvider` 实际加载原文，停用后复用旧选择被拒绝。`claude:example-skills` 部分可用，导入 12 项，未带入其他条目的 docx 目录。不运行 Shell 或模型。 |
| [Microsoft Learn MCP](https://github.com/microsoftdocs/mcp/tree/866ce7dc865ce2097309b0e400c8b83502674d5f) `866ce7dc865ce2097309b0e400c8b83502674d5f`，代码 MIT，文档 CC BY 4.0。 | `codex:microsoft-docs` 与 `claude:microsoft-docs` 各识别 3 个技能和 1 个 HTTPS 服务。两者均为部分可用，脚本未自动授权。原包的外部服务直连失败。另打一个测试包，只把 `.mcp.json` 的服务地址指向受限 TLS 转接，校验其余文件一致后完成检索，先验证收窄的单工具，再[核对完整原始目录和真实双份输出](plugin-mcp-output.md)。 |
| [OpenAI Skills](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/gh-fix-ci) `49f948faa9258a0c61caceaf225e179651397431`。所选技能 Apache-2.0。 | `skill:skills/.curated/gh-fix-ci` 部分可用。导入 1 个文本技能，未运行附带程序，未取得 GitHub 凭据或访问用户仓库。 |
| [Exa MCP Server](https://github.com/exa-labs/exa-mcp-server/tree/54f2e2d196b21b4cfc6d6464aed220cdb7b16752) `54f2e2d196b21b4cfc6d6464aed220cdb7b16752`，3.7.0，MIT。 | Agent Plugins 1.0.0 根清单部分可用，识别 2 个技能和 1 个 HTTPS 服务。额外目录中的技能需另选。同归档 `registry:ai.exa/exa@3.7.0` 转换为 1 个待配置 HTTPS 服务。未提供任何密钥。 |

其他原始程序、重打包和领域示例如下。

| 样本与来源 | 验证范围 |
| --- | --- |
| [Anthropic 报告脚本](../tests/fixtures/plugin-skill-report) | 来自上述 `skill-creator` 提交的原始 Python 文件，附 Apache-2.0 许可并增加本项目执行清单。目录等级为 `environment`。授权 `generate_report`、受限环境和选定的 history.json 后真实生成 HTML。未执行完整技能评估。 |
| [Markdown 3.9 与 Pygments 2.19.2](plugin-python-bundle.md) | 从 PyPI 原始 wheel 转换为受限命令行工具，需要工具、本机环境和选中版本。真实 Python 在无网沙箱分别生成了 59 字节和 324 字节的 HTML。含原生扩展的 PyYAML 6.0.3 在打包阶段被拒。 |
| [MCP Apps Scenario Modeler 2.2.0](https://github.com/modelcontextprotocol/ext-apps/tree/28501ce9f6db6f3adf170915ebdbb2dac6915da3/examples/scenario-modeler-server) | 源码适配。上游的 `calculateProjections` 与 `calculateSummary` 在隔离 Worker 中执行。原始 React DOM 和服务端未加载。只批准领域及前端摘要，浏览器经两次确认分别保存参数 JSON 和带来源的 CSV，验证后续编辑及停用保留原始参数。详见 [TypeScript 移植](plugin-frontend-sdk.md#复用第三方-typescript-计算模块)。 |
| [官方 MCP Memory 2.2.4](https://www.npmjs.com/package/@modelcontextprotocol/server-memory/v/2.2.4) | 与 7 个固定 npm 依赖重新打包，在真实 Node 沙箱发现 9 个工具并读取空图。另对[带只读合成样例图的独立包](plugin-stdio-bundle.md#查询随包附带的知识图并回退)复核授权，调用 `search_nodes`，把结果交给报告节点，回退后复查原报告。两个包均保留上游许可，需要独立工具和环境授权。没有跨调用持久化保证。 |
| [官方 MCP Apps Budget Allocator 2.2.0](https://github.com/modelcontextprotocol/ext-apps/tree/7ddbd2d16feb3ed9150b58e02dbc19bb36f069b0/examples/budget-allocator-server)，npm 声明 MIT，上游根许可为 MIT 与 Apache-2.0 过渡。 | 原始 npm tgz 直接导入返回 422，未入库。下文的受限改编只使用五项静态分类数据，重新打包后获准使用领域、前端摘要和逐次选择的 CSV。原包 HTML、npm 脚本和服务端代码均未执行。 |
| [CSV 图表](../domain-sdk/examples/isolated-csv) 和 [Markdown 写作](../domain-sdk/examples/isolated-writing) 1.0.1（历史样本） | 项目自有示例，直接识别领域 Worker。CSV 请求 `plot_csv`，写作不需要工具。真实浏览器测试检查统一版本、审阅和停用。两者没有导入外部 UI。 |
| [Vue 电路示例](../examples/vue-rc/README.md) | 项目自有的 `vue-rc-filter` 使用 Vue 3.5.48 自定义渲染器，MIT 许可随包提供。直接识别为领域 Worker，需批准领域、入口摘要和可选的 `plot_csv`。在 Chromium 实际计算并保存 JSON、CSV 和 SVG，复算 401 个采样点。另用 Workbench 和 ngspice 对照两组参数。没有在宿主加载 Vue DOM 运行时。 |
| [Claude Code 仓库](https://github.com/anthropics/claude-code/tree/077956b3526cdaf334faf5aec8ddb768fa9d77a3)，商业使用条款，保留所有权利。 | 全库 ZIP 触发既有安全限制，未安装或分发。应由有权使用的管理员提供经过检查的独立插件归档。 |

另读取了[公开 MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?limit=10) 的一页实时清单，10 项均可列出。当次响应 SHA-256 为 `46a755499ffe189218f713e9e2d47e47132283775af372e20d1ea380a35d933d`，该页面会变化。仅验证目录解析，未批量安装其中的服务。

## Budget Allocator 迁移复验

[预算插件](../domain-sdk/examples/isolated-budget) 提供一个从公开应用迁移到受限 Worker 的实际例子。只处理 npm 的 `@modelcontextprotocol/server-budget-allocator@2.2.0` 发布包，来源提交 `7ddbd2d16feb3ed9150b58e02dbc19bb36f069b0`，原始归档 SHA-256 为 `9aa41ea254e04ac5a24c1a8b09207d34167fa34b686737df106bc4892dfbdcc6`。上游[声明与变更记录](../domain-sdk/examples/isolated-budget/NOTICE.txt)和[完整许可](../domain-sdk/examples/isolated-budget/UPSTREAM-LICENSE.txt)随改编包分发。

```sh
# 完全离线，包含已审阅的改编包
node tests/plugins/platform-marketplace-catalog.mjs work/budget-local --budget

# 从原 npm 发行包重新生成，确认没有引入新的程序
node --import tsx tests/plugins/platform-marketplace-catalog.mjs work/budget-converted --convert-budget
cmp work/budget-local/budget.zip work/budget-converted/budget.zip
sha256sum work/budget-local/budget.zip
```

转换器先检查 SHA-256 和 npm SHA-512，再由归档检查器检查类型和路径。只从 `package/dist/server.js` 的固定数据段匹配五项标识、名称、默认占比，重新序列化为受限数据。静态数据变化、名称或版本不符、生成结果与审阅过的 Worker 有任何差异都会失败。原始压缩包只供核验。目录指向只含四个文件的 `budget.zip`。预算插件 1.0.2 的本地 ZIP 的 SHA-256 为 `97ceb9a3b7138135c922c4b2113821c69bd45b2f89c9223b4ec9aa8466e9d9ae`。旧版 1.0.1 曾验证两种打包方式逐字节一致，其 SHA-256 为 `a87483cbacf830f59efd3e67f0e6a8d4e1474291a83406a7900a6b0640522ac8`。

启用 `isolated-budget` 时只授权领域与前端，无须环境、模型或工具。在独立应用挂载工作台，输入总额和五个占比，检查合计为 100%。金额按分、占比按百分之一百分点计算，用最大余数法分配尾差。用户确认后保存为 CSV，也可以显式选择该格式的历史版本。出现冲突时可另存副本。计算、CSV 格式、复核和宿主界面均为本项目新实现。没有移植上游 DOM、Chart.js、MCP UI RPC、模拟历史和行业基准。此转换器针对固定发行版，不支持加载任意 MCP Apps。

## 复验命令和网络边界

本地实测环境为 Linux、Node 24.22.1、PostgreSQL 17.12、pgvector 0.8.0。使用专用测试库，库名必须以 `_test` 或 `_e2e` 结尾。示例中的 `work/database-tests/.env` 仅供临时测试，先按仓库说明准备。运行浏览器验收时使用项目锁定的 Playwright Chromium 和独立测试配置。

```sh
npm run lint
npm run typecheck
npx --no-install tsc -p tests/tsconfig.platform.json
# 以下 upstream 入口会显式访问上游，在允许访问公开归档的测试环境运行
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx \
  --test --test-concurrency=1 tests/plugins/platform-marketplace*.test.ts \
  tests/plugins/platform-marketplace-upstream.mjs tests/plugins/plugin-*.test.ts tests/plugins/domain-install.test.ts \
  tests/plugins/mcp.test.ts
# 单独验收预算插件。须已按平台验收说明安装和构建两个 SDK，准备 Chromium
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test tests/browser/platform-extension-browser.mjs
```

首轮 Node 专项有 50 项通过，0 失败、0 跳过。覆盖数据库、原有插件及权限回归、真实原始归档、已审阅 Worker 的离线 SDK 夹具，以及一次本地私有 HTTPS MCP 端到端调用。上游归档测试由命令显式指定，首次通过网络下载，后续核验 `work/platform-upstream` 缓存。常规 `.test.ts` 测试无外网依赖。浏览器验收单独计数。

额外的宿主回归共 26 项通过，0 失败、0 跳过。验证研究任务不引入安装解析器、权限撤销立即生效、读取受限的 Worker 版本和工具确认流程。研究任务使用本地协议测试服务与临时数据库。

```sh
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx \
  --test --test-concurrency=1 tests/plugins/domain-manifest.test.ts \
  tests/plugins/platform-frontend.test.ts tests/research/research-task.test.ts
```

[客户端和 CLI 专项验收](../tests/plugins/platform-plugin-cli.test.ts) 单独运行，2 个顶层测试及 OpenCode 和并发切换 2 个子测试通过，0 失败、0 跳过。使用真实 Fastify HTTP 服务、本机临时端口、PostgreSQL 测试用户与 CLI 子进程。样本为测试构造的双条目 ZIP 和单包 tar.gz，覆盖同摘要切换条目、显式授权、重复暂存、升级、回退、停用、卸载、重装、修订冲突和跨工作区拒绝。没有使用外部模型或真实登录凭据。

```sh
npm run typecheck:domain
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx \
  --test --test-concurrency=1 tests/plugins/platform-plugin-cli.test.ts
```

上游专项只在 `work/platform-upstream` 复用固定的 `brand.zip`、`docs.zip`、`fix-ci.zip`、`exa.zip` 与 `budget.tgz`，逐包复核摘要。每次使用独立临时目录生成当前检出的 CSV、写作和报告示例，结束后清除本次临时目录。旧检出留存的本地示例和目录文件保持原样。上游归档摘要不符仍会拒绝，没有自动替换。管理员直接运行目录生成命令时应选择新目录，已有不同内容时仍会收到 `Existing mirror differs`。

早期客户端在独立测试库和虚拟通行密钥下通过 4 项 Chromium 用例。涵盖阅读流程、选择本地技能、同摘要同版本切换条目时拒绝陈旧选择并显式重选，以及 Worker 和 HTTPS 请求头的授权审阅。现行接口测试见[身份绑定](../tests/plugins/platform-marketplace-bindings.test.ts)和[CLI](../tests/plugins/platform-plugin-cli.test.ts)，独立浏览器验收见[平台对照](architecture/platform-validation.md)。历史授权面板的呈现和焦点仍需新客户端验证。

- **产品链路**使用本地 HTTPS MCP 测试服务，在真实 Ferae 和 PostgreSQL 上从 Registry 导入，授权、发现、审核工具并通过 `RemoteProvider` 调用。未确认外发来源时拒绝，停用后旧选择被拒绝，并确认没有第二次发包。另用本地 TLS 归档服务验证私有来源、摘要、重定向、编码和大小限制。
- **真实公开服务**可单独运行 `node --import tsx tests/plugins/platform-marketplace-probe.mjs`。该诊断仅向固定公开 URL 发送协议元数据及固定检索词 `Azure Functions triggers`，不传用户文件、凭据或模型上下文。端点可能在以后变化。脚本只报告状态，不以诊断程序退出码认定上游可用。
- **本次外部结果**为 Ferae 的直接连接策略对 Microsoft Learn 和 Exa 都返回 `transport_error`，对 GitHub codeload 的直连也受云环境网络限制。独立 curl 允许沿用系统 HTTPS 代理，按 MCP `2025-11-25` 与 Microsoft Learn 完成初始化、通知、列举工具及调用 `microsoft_docs_search`，HTTP 状态依次为 200、202、200、200，发现 3 个工具，检索返回 1 个内容块。Exa 未携带密钥，初始化返回 401。没有为产品增加代理或放宽 DNS、安全策略。没有在这些测试中请求真实模型。

### MCP 单事件回复

Ferae 接收已授权 Streamable HTTP POST 返回的单条 `text/event-stream` 消息。仍按现有规则验证 HTTPS、来源、DNS 的全部地址、连接地址、凭据和实时授权。旧版 SSE 传输需要另开连接，仍不支持。

- HTTP 200 的事件内容只能是 UTF-8。允许省略事件类型或指定一次 `event: message`，支持多行 `data:` 和 LF、CRLF、CR 换行。最后必须有空行和完整的 HTTP 响应结束标记。拒绝注释、`id:`、`retry:`、未知字段、空事件、多事件和尾随数据。
- [解码器](../server/plugins/mcp-single-event.ts)只接受一个 JSON-RPC 2.0 响应对象。外层字段须唯一，`id` 的类型和值必须与当前请求相符，且只能包含 `result` 对象或标准 `error` 对象中的一个。拒绝服务端请求、通知、数组、继续交互及密钥回显。检查通过后才向 SDK 返回单个 JSON 回复。初始化通知的 HTTP 202 回执必须为空，不能夹带事件。
- 每次操作的全部响应体共用原有 2 MiB 限额，计入事件格式字节。每条消息最多 1024 行，JSON 嵌套最多 64 层。外发、输出和超时限额不变。第一条消息完整但连接持续不结束时也不会交付结果。取消和超时会关闭连接。没有新增 GET、重连、重试、进度流或恢复游标。
- [本机 TLS 回归](../tests/plugins/platform-marketplace-transport.test.ts)覆盖 2025 协商、2026 发现、分段 UTF-8 输入、格式或请求 ID 不符、密钥回显、预算和真实连接关闭。可用 `node --import tsx --test --test-concurrency=1 tests/plugins/mcp.test.ts tests/plugins/platform-marketplace-transport.test.ts` 单独复验。此子集共 13 项，计入上文 Node 测试。

依据 [MCP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 与 [WHATWG 事件流语法](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream)核对响应格式。检查了项目锁定的 [@modelcontextprotocol/client 2.6.0](https://www.npmjs.com/package/@modelcontextprotocol/client/v/2.6.0)（Apache-2.0）源码中事件处理及重连路径。为让宿主在交付前检查完整回复，Ferae 仅实现上述有限子集。

### Ferae 调用真实 Microsoft Learn

本项为单独的联网验收。**Ferae 原生直连未通过。通过受限的测试适配器，Ferae 实际取得 10 条 Learn 检索结果。** 默认测试和生产服务都不加载这个适配器。此项与本地 HTTPS 夹具及首轮 50 项各自计数。

```sh
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx \
  --test tests/plugins/platform-marketplace-remote.mjs
```

[验收程序](../tests/plugins/platform-marketplace-remote.mjs)需要专用测试库、OpenSSL、curl 和正常受信任的 HTTPS 出站。它读取 `work/platform-upstream/docs.zip` 或下载固定的 [Microsoft Docs ZIP](https://github.com/microsoftdocs/mcp/tree/866ce7dc865ce2097309b0e400c8b83502674d5f)。原包 SHA-256 为 `78fa23d8fa0f8ef4615fd6cea8a7ae064ef0febbe1ad721faa88ff9f295c3c31`。该测试仅检索固定公开短语 `Azure Functions triggers`，不使用模型、账户凭据或项目数据。

1. 先以 `codex:microsoft-docs` 导入原包，核对官方端点 `https://learn.microsoft.com/api/mcp`。通过 Node 的 `http.client.request.start` 只读诊断通道观察到 Ferae 的来源和 DNS 校验已通过。TCP 连接返回 `ECONNREFUSED`，没有进入 TLS 握手。当前云环境配置了 HTTP(S) 出站代理。Ferae 的 [MCP transport](../server/plugins/mcp-transport.ts) 检查全部 DNS 结果，固定连接地址，并使用 `agent: false` 的 HTTPS 直连。它不会自动借用该代理。Exa 的直接探测也观察到相同的 TCP 错误。
2. 显式创建另一份测试包，仅替换 `.mcp.json` 中的服务器地址。检查两个包的 ID 不同，其他文件的路径、大小与摘要一致。该测试端点是[临时回环 HTTPS 服务](../tests/plugins/platform-marketplace-remote-adapter.mjs)，仅绑定 `127.0.0.1`，使用随机端口、随机路径和仅测试进程信任的一次性证书。Ferae 仅批准这个回环来源。测试拒绝把原来源确认用于修改后的包。测试结束即关停端点并移除测试 CA。
3. 测试适配器只向固定的 Microsoft Learn 端点发起五种预设 MCP 请求，最多 16 次，其中工具调用限一次。使用云环境已有 HTTPS 代理和 CA，启用 TLS 校验，不跟随重定向。请求头为固定的 JSON 内容类型、可接受 JSON 或 SSE，以及 `MCP-Protocol-Version: 2025-11-25`。上游客户端标识、请求 ID 和载荷重新构造。拒绝带认证或 Cookie 的本地请求，不向外传递本地头、用户参数、会话或 `_meta`。
4. 官方 `server/discover` 返回 JSON-RPC `-32601`，SDK 通过真实 `initialize` 和 `notifications/initialized` 完成协商。4 次初始化通知均收到空的 HTTP 202，另外 12 次 POST 各收到一条 SSE 消息。程序去掉 curl 追加的状态行，将官方响应体原始字节交给正式单事件解码器。适配器恢复本地请求 ID 并按下述规则限制目录和结果，仍通过本地 TLS 返回上游使用的 `event: message` 和 `data:` 格式。Ferae 在真实 HTTPS 连接上再次接收并校验每条 SSE 回复。
5. 管理员安装、只授权该服务器、准备目录，再只批准 `microsoft_docs_search` 并启用。准备、启用及成员首次调用前各实时读取一次 `tools/list`。三次均收到 3 个工具。同一上游目录摘要为 `c05fbcd5ddd5206905a79f263393750672b69d310fd4e32a24a241c0c58a95fc`。适配器只公开搜索工具，将输入收窄到上述唯一检索词。这次初验使用旧的单类型校验器，无法直接处理上游可空输出。初验适配器核对实际字段后，仅接受标题、正文和 Learn HTTPS 链接三个字符串字段。后续[完整目录复验](plugin-mcp-output.md)已使用正式可空输出校验，保留两个结果字段与三项原始工具定义。
6. 成员未确认或错误确认来源时均被拒绝。明确确认回环来源后，沿用 Ferae 的 `RemoteProvider` 与正式 MCP 客户端调用。真实上游 `tools/call` 只发生一次。核对官方原始文本 JSON 和 `structuredContent` 一致，再用单份结构化结果避免重复。此次取回 10 条，字段完整。原始文本 SHA-256 为 `9e34ecb4c957af1b0e714da94a1f11f356975717fb382a11b26bbceb2a987556`。重新序列化后，Ferae 收到的内容与投影结果 SHA-256 均为 `fd2e90b74bc15fdf766070bee47446634f8605c062d05c07ba7610c7973bf0f9`。改用其他检索词、停用后复用原选择均未发出额外请求。

该步骤检查实时内容的一致性，不固定搜索排名或正文。复验时程序打印阶段状态、工具数、字段是否一致和当次摘要。上游协议或数据变化可能导致拒绝。它不证明产品能直连该服务或支持任意 SSE、联合类型或外部代理。没有修改生产网络策略、信任根或允许清单。

## 上游依据

| 依据 | 版本、许可与取舍 |
| --- | --- |
| [Agent Plugins 规范与 schema](https://github.com/agentplugins/agent-plugins-spec/tree/3d00b03add3144cf21697ece5b233cb2af41d886) | 核对 1.0.0、1.1.0 schema 和 1.1.0 规范。文档及示例 CC BY 4.0，代码与 schema Apache-2.0。采用规范字段和目录，保留宿主的显式授权。 |
| [Agent Skills 规范](https://agentskills.io/specification)及[参考解析器](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/skills-ref/src/skills_ref/parser.py) | 参考元数据和目录校验。代码 Apache-2.0，文档 CC BY 4.0。复用现有受限 YAML 解析器。 |
| [Claude 插件文档](https://code.claude.com/docs/en/plugins-reference)与[市场文档](https://code.claude.com/docs/en/plugins/marketplace-reference) | 依据公开文档和[官方目录样本](https://github.com/anthropics/claude-plugins-official/tree/c9308d8f85c0dd11919e9c9620743e5246980241)确认路径、strict 和来源结构。官方目录仓库根为 Apache-2.0，链接插件另有许可。未复制商业客户端实现。 |
| [Codex 插件文档](https://developers.openai.com/codex/plugins)、[清单加载器](https://github.com/openai/codex/blob/cc0c91dddb3385d6cf7c2c26fe0ab48e3932cbf4/codex-rs/plugin/src/manifest.rs)与[目录加载器](https://github.com/openai/codex/blob/cc0c91dddb3385d6cf7c2c26fe0ab48e3932cbf4/codex-rs/core-plugins/src/marketplace.rs) | Codex 代码 Apache-2.0。核对 [.agents/plugins 目录](https://github.com/openai/plugins/tree/e9ae26d8afef9899c8e7cf6b3d50b1755d337cf3)和 Codex 应用声明，目录仓库未确认统一根许可，未复制或分发。 |
| [MCP Registry OpenAPI](https://github.com/modelcontextprotocol/registry/blob/1e0d63e338afc5684bbe64280a15e1fe6267ff1c/docs/reference/api/openapi.yaml)与[记录格式](https://github.com/modelcontextprotocol/registry/blob/1e0d63e338afc5684bbe64280a15e1fe6267ff1c/docs/reference/server-json/generic-server-json.md) | 项目代码从 MIT 过渡到 Apache-2.0，文档 CC BY 4.0。采用版本化记录、状态和端点结构，避免外部目录触发下载安装。 |
| [OpenCode MCP 配置源码](https://github.com/anomalyco/opencode/blob/3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4/packages/core/src/config/plugin/mcp.ts)与[文档](https://opencode.ai/docs/mcp-servers) | 代码 MIT。仅转换声明式配置，避免宿主进程直接执行插件。 |

表中规范与源码用于确认输入结构。权限策略、审阅、隔离、诊断分级及转换属于本项目的实现选择。上游更新后须重新核对版本、实际下载摘要、权限和许可证。

### 重复测量目录与工具发现

资源空闲时用独立临时库单独运行，不与上面的功能验收叠加计数。

```sh
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx \
  --test tests/plugins/platform-marketplace-performance.mjs
```

每项先预热 3 次，再串行采样 50 次。包括 4 条来源的目录、同一报告包的重复预览、256 条来源的目录，以及真实 TLS 下本地单工具 MCP 测试服务的发现。目录和预览经过已登录的 Fastify 注入请求与 PostgreSQL，无浏览器或外网往返时间。脚本输出成功样本的 P50、P95、总请求数、失败率、进程 CPU 时间、采样 RSS 峰值和该连接池的期末连接数。失败时脚本退出非零。指定 `FERAE_CATALOG_SMOKE=1` 只验证每项一次，不输出性能样本。
