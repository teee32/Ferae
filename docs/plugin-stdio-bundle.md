# 把离线 npm stdio 服务打包给 Ferae

[命令行](../domain-sdk/stdio-bundle/cli.ts)和[Node TypeScript 接口](../domain-sdk/stdio-bundle/index.ts)适用于管理员已经审阅的纯 JavaScript MCP stdio 服务。使用 Node 24 和仓库锁定的工具依赖。打包进程只读本地清单和原始 npm 归档，不解析远端来源、不运行包管理器、不加载插件、不执行生命周期脚本。结果是一个含 `ferae-execution` 声明的 Agent Plugins 1.0.0 ZIP。打包本身不授予任何权限。

## 最短复现

以下以官方 [Memory 2.2.4](https://www.npmjs.com/package/@modelcontextprotocol/server-memory/v/2.2.4) 为例。准备一个受管理员控制的本地目录，放入[样例锁](../tests/fixtures/plugin-memory/releases.json)对应的 8 个原始 `.tgz`，保留 npm 发布字节。输入文件名由名称和版本推导，把作用域中的 `/` 换成 `_`，例如 `@modelcontextprotocol_server-memory-2.2.4.tgz`、`zod-4.6.7.tgz`。先从可信渠道独立核对 SRI 和许可。包元数据与归档自行声明的摘要都不能替代可信发布记录。

已有 `work/platform-memory` 缓存时可直接使用。下面命令的 `jq` 仅将 **已固定的** 发行列表加入锁文件，整个过程可以离线运行。输出目录必须存在，目标 ZIP 必须是新文件。

```sh
mkdir -p work/bundle-review
jq '{name:"memory",server:"@modelcontextprotocol/server-memory",entry:"dist/index.js",releases:.}' \
  tests/fixtures/plugin-memory/releases.json >work/bundle-review/memory.json
npm run --silent plugin:bundle -- work/bundle-review/memory.json work/platform-memory \
  --out work/bundle-review/memory-2.2.4.zip
sha256sum work/bundle-review/memory-2.2.4.zip
```

确认命令成功退出，保留标准输出的一行 JSON。`archive_sha256` 对应上传的 ZIP，`package_sha256` 对应 Ferae 根据文件路径、大小和内容计算的包摘要。`entry_sha256` 固定实际 JavaScript 入口。`releases` 包含每个 npm 发布包的名称、版本、SRI、实际 SHA-256、许可文件和忽略的脚本数量。`executed:false` 表示尚未执行。输出以独占创建、权限 `0600` 和同目录硬链接发布，现有目标不会被覆盖。标准输出失败也会返回非零码，此时 ZIP 可能已写入，仍须复核摘要。错误不回显包内容或输入路径。

按[插件管理 CLI 说明](plugin-marketplace-compatibility.md#ferae-管理-sdk-与命令行)提供临时 Ferae 管理会话，切勿将凭据写入锁文件或命令行。先查阅[执行环境要求](plugin-execution.md)，只有具备合格 Linux Bubblewrap 和 seccomp 边界的非 root 主机才能执行本例。

```sh
npm run --silent plugin:cli -- upload work/bundle-review/memory-2.2.4.zip
npm run --silent plugin:cli -- review "$PACKAGE_ID"
npm run --silent plugin:cli -- stage "$PACKAGE_ID"
# 核对安装 ID 与当前 version 后，只授予明确选中的 memory 和 bubblewrap
jq -n --argjson version "$VERSION" \
  '{version:$version,skills:[],execution:{tools:["memory"],environments:["bubblewrap"]}}' |
  npm run --silent plugin:cli -- grant "$INSTALLATION_ID"
npm run --silent plugin:cli -- show "$INSTALLATION_ID"
npm run --silent plugin:cli -- enable "$INSTALLATION_ID" "$VERSION" "$CATALOG_DIGEST" none
```

上传后核对 `source.sha256`、`digest` 与上述两个摘要。使用上传返回的包 `id` 和暂存返回的安装 `id`。授权是全量替换。启用前把 `VERSION`、`CATALOG_DIGEST` 更新为刚审阅的安装 `version`、`catalog_digest`。**安装目录摘要与 stdio 工具列表摘要不同。** 在项目内先执行 `mcp.action=list`，审阅本次工具列表与 `mcp.catalog_digest`，再显式选工具、参数和该摘要调用。版本、授权、工具目录变动均须重新核对。

## 锁格式和接口

`name` 同时用作 Ferae 插件和工具的标识符。`server` 指向 `releases` 中唯一的入口包。`entry` 必须是包内相对路径且与其 npm `bin` 的某个值一致。输出版本固定为该入口包的确切版本。`releases` 包含入口包和全部运行时及同级依赖，每项只有 `name`、`version`、`integrity`。`integrity` 必须是 `sha512-` 加标准 Base64 摘要。用普通 JSON，不包含下载地址、命令、参数、凭据、环境变量或任意本地路径。

```ts
import { bundleStdio, readStdioLock, type StdioLock } from './domain-sdk/stdio-bundle/index.js';

const lock: StdioLock = await readStdioLock('work/bundle-review/memory.json');
const { zip, review } = await bundleStdio(lock, 'work/platform-memory');
// zip 是 Buffer。review 仅包含审阅元数据。此时没有安装或启动任何服务。
```

- 按包名固定顺序，拒绝重复身份、缓存文件名冲突、缺失依赖、未引用的额外包、版本范围不符、额外锁字段和重复 JSON 键。仅支持可平铺的一份稳定版本 `x.y.z`。依赖和 peer 约束只识别精确版本、`^主版本`、`^x.y.z`、`~x.y.z` 或 `||` 中匹配的一项。没有版本搜索、npm 别名、原生构建、平台包、可选或内嵌依赖支持。开发依赖不安装。
- 解包复用 [Ferae 归档检查](../server/plugins/archive.ts)。只接受 `package/` 布局。保留主包发布文件、声明和许可证，其他依赖保留原始压缩字节。拒绝链接、路径冲突、已打包的 `node_modules`、隐藏文件、已有插件组件、原生模块和安装钩子。已有 `prepare` 等开发脚本以元数据形式保留，始终不执行。
- 入口只允许 `.js`、`.cjs`、`.mjs`。支持 JSON、文档、许可证、源码映射和依赖携带的 TypeScript 源文件。每个被检查的文本文件至多 1 MiB。检查可识别的令牌、私钥、配置与 JavaScript 字面量。静态检查不能发现所有秘密、动态构造或混淆代码。请在可信环境中审阅全部原始归档，确认没有私有资料，并遵守每个包的许可。
- 每个输入归档至多 16 MiB，输入合计及上传 ZIP 各至多 64 MiB。最多 16 个依赖，展开共 4,096 文件、32 MiB。每个原始归档及结果还受 Ferae 文件数、路径深度等约束。打包后调用 [normalizeImport](../server/platform/marketplace/normalize.ts) 和 [prepare](../server/platform/execution/prepare.ts) 静态复核实际安装声明及只读模块树。没有文件输入、输出或出站网络权限。能打包不代表所有 Node API、动态导入或 MCP 方法都能在沙箱内工作。

## 当前打包摘要

Ferae 1.0.1 使用前述八个锁定归档生成的结果如下。打包器输出 `executed: false`，仅检查清单、归档与依赖。主包入口、上游文件与依赖字节不变。扩展字段名更新后，ZIP 与包索引的摘要都会变化。管理员应按新摘要审核和授权。自动化回归使用[同一组校验值](../tests/fixtures/plugin-memory/artifacts.json)。

| 样例 | ZIP SHA-256 | 文件索引 SHA-256 |
| --- | --- | --- |
| Memory 2.2.4，14 个文件，4,005,244 字节 | `e94dda3ca3915068d77333c2e3604d6fd85806f2c1438e9efca7625e3b2d1fdf` | `7c14bcba581db108e60355e8d2edb6662f2f2b9d2be975236401be366e055b89` |
| [附加合成知识图](#查询随包附带的知识图并回退) | `303f1a79053db28a2a1dc42d3a415529d99ff93b236324542c51e6ee057f5bf8` | `d5c36ea7a6b0245ca9ae5c689888415556883de74085aa6dc6745bdd20afc5e4` |

## 官方样本与验证记录

下表保留旧版清单的 ZIP、索引及当时的 Linux 执行结果。它们只适用于当时的发行物。当前包请用上方摘要核对，在[隔离测试环境](architecture/platform-validation.md)复验实际执行。

使用原始 [Memory 2.2.4](https://www.npmjs.com/package/@modelcontextprotocol/server-memory/v/2.2.4) 和锁定的七个依赖。Memory 的 `LICENSE` 说明 MIT 向 Apache-2.0 过渡及文档许可，已原样保留。MCP Core、Node、Server 和 OpenTelemetry API 的发布清单声明 Apache-2.0，Hono、`@hono/node-server`、Zod 声明 MIT。各依赖的 LICENSE 保留在原始 tarball 内。

| 核对项 | 实测 |
| --- | --- |
| 与当时的[独立打包测试](../tests/execution/platform-execution-memory.mjs)生成的 Memory ZIP 比较 | `cmp` 逐字节相同。没有改写主包 JS 或任何依赖 |
| ZIP | 4,005,243 字节，14 个文件，`d77192e581d99ef89cbe0e05ddd729472331e1bb394ceda206ef8ef472353723` |
| Ferae 文件索引 | `b550cec96ff817f598a878ad58596575e48bff5c4f14e5f6f1af3d72c272251e` |
| 依赖展开 | 7 个原始包，2,260 文件，18,992,870 字节 |
| MCP 目录 | 9 个工具，`81db469bfe6897e108345dcc105ac2e5d52cbef6975d361b87adb7a131f923f7` |
| `read_graph({})` | 真实返回 `{"entities":[],"relations":[]}`。未验证写入或跨调用持久性 |

普通 [CLI 测试](../tests/plugins/platform-stdio-bundle.test.ts)使用合成归档覆盖确定性、依赖闭包、身份错误、路径、链接、敏感字段、容量及输出错误。5 项通过，0 失败或跳过。使用新 ZIP 复跑[宿主执行回归](../tests/plugins/platform-plugin.test.ts)，云命令沙箱内首次运行未通过沙箱能力探针。在允许非特权命名空间的独立非 root 环境重跑，4 项通过，0 失败或跳过，包含真实官方 Memory 调用。没有放宽执行器限制，也没有调用外部模型。

[独立上游验收](../tests/plugins/platform-stdio-bundle-upstream.mjs) 另计 1 项通过、0 失败或跳过。以两个真实 Node CLI 进程从离线 npm 原包重新打包并上传到临时 HTTP 服务，确认上传没有自动创建安装。测试复用合成的 Ferae 管理员会话和真实 PostgreSQL，显式暂存、授权、启用，在新项目发现工具并调用 `read_graph`，最后停用。CLI 使用 `node --import tsx` 直接启动，未通过 npm 别名执行。

```sh
node --import tsx --test tests/plugins/platform-stdio-bundle.test.ts
# 仅使用本机专用空测试库，服务器和 MCP 进程都需可用的 Bubblewrap 边界
export FERAE_PLUGIN_MEMORY_CACHE="$PWD/work/platform-memory"
export FERAE_INTEGRATION_TESTS=1 FERAE_PLUGIN_REQUIRE_SANDBOX=1
node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 \
  tests/plugins/platform-stdio-bundle-upstream.mjs
FERAE_PLUGIN_MEMORY_ZIP="$PWD/work/bundle-review/memory-2.2.4.zip" \
  node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 \
  tests/plugins/platform-plugin.test.ts
```

## 查询随包附带的知识图并回退

上述验收还会对同一个 npm 版本做第二次独立安装。测试把合成的两条实体和一条关系写进 `dist/memory.jsonl`，这是 Memory 2.2.4 随入口解析的默认路径。该文件只读，使用公开样例文本。测试逐份比较两个包的入口、其余上游文件、离线依赖、许可证和清单。除这一份新增数据外所有文件的原始字节均相同。这个安装是为测试重新打包的样本，不能当作上游自带数据。不要把个人数据放进工作区共享的插件包。

| 旧版清单对应的核对对象 | 历史 SHA-256 |
| --- | --- |
| 两个包共同的 `dist/index.js` | `c2f7c11e923063b2bae9d4e0a56756666251ba42b646a9fa63d9cb0f0d38457c` |
| 附加样例数据后的 ZIP | `7526ce988e4e8703edcf3a02eac67018d95fc26bca74b9ed60100e8809eb585d` |
| 新包在 Ferae 中的内容摘要 | `386e387ca3d44c8a397ed33c5f1ac6b714e31b7265afa4974803b2018f87ef77` |
| 经批准发布的 588 字节 Markdown | `a61514649f78fbdc3b1a5af6fdcda1c65a9f3d2741844bf031cb22e0aaf8db83` |

两个包的工具目录摘要相同。仅暂存第二个包时没有授权，试运行被拒绝。授权并切换后，在独立标准流进程中重新列出工具，再调用 `search_nodes({"query":"cooling"})`。真实上游实现返回匹配实体及与它相连的一条关系，不包含另一实体的无关观察。任务组只共享该次结果。报告节点在获得批准前没有派发，发布的 Markdown 经下载核对包含匹配的观察和关系，不含未命中的观察。

回退到没有样例文件的安装后，同一检索返回空图，停用的包不能再派发。项目中之前发布的报告逐字节相同。整个过程没有挂载外部图目录、写入服务器记忆或给标准流进程访问项目文件的权限。
