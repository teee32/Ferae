# 把 PyPI 纯 Python 命令行工具带到 Ferae

[离线打包器](../domain-sdk/python-bundle/index.ts)把已审阅的 wheel 和一个固定的 `console_scripts` 入口转换为 Agent Plugins 1.0.0 ZIP。打包主机只需 Node 24 与仓库锁定依赖。打包器不启动 Python、不联网、不执行安装脚本、不调用 pip。正式执行复用 [Ferae 插件授权和 Linux 沙箱](plugin-execution.md)，由宿主提供明确选中的不可变输入并发布输出。每个包只声明一个工具。

## 从现成样本开始

假设管理员已独立核对发行版本、许可和下文 SHA-256，原始 wheel 位于私有目录 `work/python-bundle/cache`。在仓库根目录操作，已有输出不会被覆盖。

```sh
npm run --silent plugin:wheel -- domain-sdk/python-bundle/examples/markdown.json \
  work/python-bundle/cache --out work/python-bundle/markdown-3.9.zip
npm run --silent plugin:wheel -- domain-sdk/python-bundle/examples/pygments.json \
  work/python-bundle/cache --out work/python-bundle/pygments-2.19.2.zip
```

也可使用 [Node TypeScript 接口](../domain-sdk/python-bundle/index.ts)。

```ts
import { readPythonLock, bundlePython, type PythonLock } from './domain-sdk/python-bundle/index.js';

const lock: PythonLock = await readPythonLock('domain-sdk/python-bundle/examples/markdown.json');
const { zip, review } = await bundlePython(lock, 'work/python-bundle/cache');
```

`zip` 是待审阅的 Buffer，`review` 包含文件数、输出包与入口的摘要、原始发行包 SHA-256、许可文件列表、解释器版本和输入输出范围。CLI 写新文件，权限 `0600`，成功时在标准输出返回一行审阅 JSON。I/O 失败返回非零退出码，标准输出写入失败时目标文件可能已经生成。请核对全部摘要再上传。具体固定参数保存在锁文件及生成的 `plugin.json`，不会打印进程环境或将参数复制到审阅日志。

按[插件管理 CLI 说明](plugin-marketplace-compatibility.md#ferae-管理-sdk-与命令行)配置临时 Ferae 管理会话。先用 `capabilities` 确认宿主可用的执行环境。本例由非 root 账号运行，启用了真实 Bubblewrap 和 seccomp。以下以 Markdown 为例，按返回值逐步操作。

```sh
npm run --silent plugin:cli -- upload work/python-bundle/markdown-3.9.zip
npm run --silent plugin:cli -- review "$PACKAGE_ID"
npm run --silent plugin:cli -- stage "$PACKAGE_ID"
jq -n --argjson version "$VERSION" \
  '{version:$version,skills:[],execution:{tools:["render-markdown"],environments:["bubblewrap"]}}' |
  npm run --silent plugin:cli -- grant "$INSTALLATION_ID"
npm run --silent plugin:cli -- show "$INSTALLATION_ID"
npm run --silent plugin:cli -- enable "$INSTALLATION_ID" "$VERSION" "$CATALOG_DIGEST" none
```

`PACKAGE_ID` 来自上传结果。用 `source.sha256` 核对 `review.archive_sha256`，用 `digest` 核对 `review.package_sha256`。暂存返回 `INSTALLATION_ID` 和当前 `VERSION`。启用前再次从 `show` 核对安装的 `version` 与 `catalog_digest`，更新最后两个变量。授权为全量替换。另一个示例需单独授权 `highlight-python`。提供给任务的是安装 ID、包内容摘要和选定的版本 ID。

```ts
const input = await sdk.save({ kind: 'markdown' }, '# Field notes\n\n**Measure** twice.\n');
const group = await sdk.agents.start({
  goal: '生成 HTML',
  tasks: [{
    key: 'convert', kind: 'tool', goal: '转换已选择的 Markdown',
    tool: 'render-markdown', version: review.package_sha256,
    installation_id: installationId, environment: 'bubblewrap', input_version_ids: [input.id],
  }],
});
```

`sdk` 由[已登录的客户端](frontend/sdk.md)调用 `client.project(project_id)` 创建。用 `sdk.agents.show(group.id)` 查看任务，`sdk.agents.execution(group.id, run_id)` 查看实际运行记录。成功时使用 `task.result.version_id` 下载产物。HTML 可能含有不可信的原始标签，请按文件处理，切勿将其注入主站 DOM。Pygments 按文本读取 Python 源文件，示例没有运行输入代码。

## 兼容范围与边界

- 两份完整锁文件分别为 [Markdown](../domain-sdk/python-bundle/examples/markdown.json) 和 [Pygments](../domain-sdk/python-bundle/examples/pygments.json)。`name` 是本地插件和工具名，`distribution` 从 `wheels` 唯一定位入口发行包。`python` 固定实际执行器的 Python 主次版本，示例用 `3.13`，入口导入前核对。切换解释器后需重新审阅依赖条件并生成新 ZIP。
- `command` 和 `target` 必须匹配 `.dist-info/entry_points.txt` 中的 `console_scripts` 名称和 `模块:函数`。要求入口模块文件存在，中间包都要有独立的 `__init__.py`，不能被同名模块遮蔽。只生成受限的直接导入和调用包装器，不支持属性链、GUI 入口、参数插值或动态安装。`args` 是固定参数数组。路径只能引用 `inputs`、`outputs` 中同名的 `/input/…` 和 `/output/…`，每个已声明文件都必须被使用。宿主按数组顺序提供输入版本。
- `wheels` 必须列出所有生效的依赖和原始文件名、准确名称、稳定版数字版本、SHA-256。只接受单一 `py3-none-any` 标记、Wheel 1.0 和 `Root-Is-Purelib: true`。逐文件检查 RECORD 的 URL 安全型 Base64 SHA-256 和长度，拒绝重复、遗漏、多平台标记、签名旁路文件及引号 CSV 路径。保留每个 wheel 的原始压缩字节和许可证。要求许可声明或许可证正文，拒绝空的版权和许可文件。
- 依赖只解析无额外功能的包名、`== != >= <= > <` 数值约束和逗号交集。环境条件只接受单个 `python_version` 主次版本比较或未启用的 `extra == ...`。不下载依赖，拒绝未锁定的依赖、版本冲突、额外发行包、同名模块根、动态来源及未知条件。不支持通用 PEP 440 版本求解、折行元数据、共享命名空间、原生扩展、安装布局 `.data`、`.pth`、`setup.py` 或启动钩子。
- 拒绝链接、路径逃逸、已识别的私密文件和字面凭据。静态检查无法识别所有编码、动态拼接和混淆。管理员必须审阅完整原始发行包，尤其是命令选项、对输入的解释方式和许可。不能用 wheel 格式或虚拟环境替代执行隔离。
- 复用 [归档检查](../server/plugins/archive.ts)、[静态依赖准备](../server/platform/execution/prepare.ts)和[共同的离线包终验](../domain-sdk/stdio-bundle/offline.ts)。最多 16 个 wheel，单包 16 MiB，打包输入和结果 ZIP 各 64 MiB 上限。单个被检查的文本文件最多 1 MiB，依赖合计展开最多 32 MiB、4,096 个文件。原有执行时限、进程、输入输出、网络及版本权限约束不变。

## 当前打包摘要

Ferae 1.0.1 使用 `ferae-execution` 声明工具。按上面的示例锁离线打包并复查文件索引，原始 wheel 和程序入口保持不变。以下摘要只验证打包产物。输出中的 `executed: false` 表示没有执行上游程序。升级时保留原包并重新审阅新包。

| 入口 | ZIP 字节数 | ZIP SHA-256 | 文件索引 SHA-256 |
| --- | ---: | --- | --- |
| `markdown_py` | 108,569 | `1f0961616ff376dcf88e4a0d4f4cdd7481a129263a8ea41b2827c6cf4cea99b0` | `ebee3cb4808cd2483e95ff03604a8a45af037619b803496c21f971a6272ef161` |
| `pygmentize` | 1,226,391 | `43602b20909f77cfed18b46e96c972bc3972955ada40ec3f676168d1c56f614f` | `9984a03c583c118a282e4259dea7a65e73adac2d8c6a21d8ead61c8e57790da8` |

## 官方原包、许可证与实测

以下记录保留原始 wheel 来源、旧版清单的归档摘要和当时的 Linux 执行结果。当前包请用上方摘要核对，并在[隔离测试环境](architecture/platform-validation.md)复验。

选择 Python-Markdown 项目的 `markdown.__main__:run` 与 Pygments 的 `pygments.cmdline:main`，直接核对 PyPI JSON、原始 wheel 内的 `METADATA`、`WHEEL`、`RECORD`、`entry_points.txt`、命令行源码和许可证。对照 PyPA [wheel 规范](https://packaging.python.org/en/latest/specifications/binary-distribution-format/)、[入口点](https://packaging.python.org/en/latest/specifications/entry-points/)与[核心元数据](https://packaging.python.org/en/latest/specifications/core-metadata/)。没有引入新运行依赖。以下链接供可信环境的管理员取得原包，离线工具不会访问它们。

| 发行包与来源 | 原始 wheel SHA-256 | 许可证及版权 |
| --- | --- | --- |
| [Markdown 3.9](https://pypi.org/pypi/Markdown/3.9/json) · [wheel](https://files.pythonhosted.org/packages/70/ae/44c4a6a4cbb496d93c6257954260fe3a6e91b7bed2240e5dad2a717f5111/markdown-3.9-py3-none-any.whl) · [上游](https://github.com/Python-Markdown/markdown) | `9f4d91ed810864ea88a6f32c07ba8bee1346c0cc1f6b1f9f6c822f2a9667d280` | BSD-3-Clause。The Python Markdown Project 2007、2008，Yuri Takhteyev 2004–2006，Manfred Stienstra 2004。保留 `licenses/LICENSE.md`。 |
| [Pygments 2.19.2](https://pypi.org/pypi/Pygments/2.19.2/json) · [wheel](https://files.pythonhosted.org/packages/c7/21/705964c7812476f378728bdf590ca4b771ec72385c533964653c68e86bdc/pygments-2.19.2-py3-none-any.whl) · [上游](https://github.com/pygments/pygments) | `86540386c03d588bb81d44bc3928634ff26449851e99741617ecb9037ee5ec0b` | BSD-2-Clause。2006–2022，作者详见保留的 `licenses/AUTHORS` 及 `licenses/LICENSE`。 |
| [PyYAML 6.0.3](https://pypi.org/pypi/PyYAML/6.0.3/json) · [Linux CPython 3.13 wheel](https://files.pythonhosted.org/packages/74/27/e5b8f34d02d9995b80abcef563ea1f8b56d20134d8f4e5e81733b1feceb2/pyyaml-6.0.3-cp313-cp313-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl) | `0f29edc409a6392443abf94b9cf89ce99889a1dd5376d94316ae5145dfedd5d6` | MIT。Ingy döt Net 2017–2021，Kirill Simonov 2006–2016。原包包含 `yaml/_yaml.cpython-313-x86_64-linux-gnu.so`，平台校验拒绝，未安装或执行。 |

| 实际程序 | ZIP SHA-256 | Ferae 包摘要 | 发布结果 |
| --- | --- | --- | --- |
| `markdown_py` | `604fc04271db6c0cf6748730ad9d63511e32a02d1125490ebfb47ba5195571ac` | `d6a1d8233fc1ec42e9180046b849a19242f171061897dd9b4d342ebd5ca3e545` | 标题与粗体 HTML，59 字节，`c638f4f41b44ea4fb140ac62d55e81dc062fa069dd6b179930d73f2ebd2a7c18` |
| `pygmentize` | `b5d409236da55ef05e84122eba5745fe672318e59c42c8baa6426b800e1d906b` | `bf17c3fbdef3b04b0240dfab149f9f55da1b1538f33e2b8ec3f6469ff76d3da1` | Python 函数高亮 HTML，324 字节，`701ac15392253b65b781c3f134e6a03edf33a270b9628de812deddc7587e0f8b` |

## 复验

[合成输入](../tests/plugins/platform-python-bundle.test.ts)覆盖依赖和归档拒绝路径、重打包确定性与无安装副作用。[上游离线测试](../tests/plugins/platform-python-bundle-upstream.mjs)要求上述三个原包和真实的非 root Linux 沙箱，使用实际 Fastify、PostgreSQL、临时测试身份及合成输入。两个独立的 Node CLI 进程分别打包与上传，随后由 Ferae 授权、执行、记录、发布和停用。验证停用后拒绝新任务，历史版本仍可下载。打包与执行均未调用外部模型或第三方在线服务。

旧版执行验收以 `node --import tsx domain-sdk/python-bundle/cli.ts` 运行 CLI 入口。Python 合成测试 5 项、上游测试 4 项均通过，上游数字含两个实际命令的父测试。原 [npm 打包器](plugin-stdio-bundle.md)回归 5 项及原始 Memory 服务 1 项通过，合计 15 项，0 失败、0 跳过。共用读写和校验代码后，Memory ZIP 与此前归档逐字节一致。

```sh
node --import tsx --test tests/plugins/platform-python-bundle.test.ts
# 仅使用本机专用 *_test 或 *_e2e 临时数据库
FERAE_INTEGRATION_TESTS=1 FERAE_PLUGIN_REQUIRE_SANDBOX=1 \
FERAE_PLUGIN_WHEEL_CACHE="$PWD/work/python-bundle/cache" \
  node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 \
  tests/plugins/platform-python-bundle-upstream.mjs
```
