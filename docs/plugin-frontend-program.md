# 同包工作台与离线程序

[isolated-statistics](../domain-sdk/examples/isolated-statistics) 是本仓库原创的双授权示例。用户在 独立客户端的隔离工作台选择或编辑 CSV，批准把单个固定版本交给同包 Python 程序，再在 [isolated-writing](../domain-sdk/examples/isolated-writing) 中打开生成的 Markdown。统计只用 Python 标准库，无需外部模型、软件包下载或联网。

## 安装与运行

使用开启插件和后台任务处理的 Ferae 服务。按[隔离宿主](frontend/extension-host.md)在独立客户端挂载示例。在允许用户命名空间的 Linux 非 root 账号下配置 `PLUGINS_ENABLED=true` 和 `FERAE_PLUGIN_SANDBOX=bubblewrap`。检查 `GET /api/v1/plugin-capabilities` 返回的环境和 Python 可用性。不可用时先核对[执行要求](plugin-execution.md)。

在仓库根目录打包。使用空输出目录，CLI 拒绝覆盖原文件。只有显式指定 `--programs` 才会打包脚本。

```sh
npm ci
npm ci --prefix server/workbench
mkdir -p work/ui-statistics
npm run --silent domain -- check domain-sdk/examples/isolated-statistics --programs
npm run domain -- pack domain-sdk/examples/isolated-statistics --programs --out work/ui-statistics/statistics.zip
npm run domain -- pack domain-sdk/examples/isolated-writing --out work/ui-statistics/writing.zip
```

1. 管理员[上传与审阅](plugins/README.md)统计包，核对 `plugin.json`、`ui/main.js`、`scripts/csv_summary.py` 及摘要。另行安装写作包并批准其领域和前端。
2. 统计包需要 `domain: true`，`frontend` 指定已核验的入口 `sha256` 和 `tools: ['csv_summary']`，同时明确批准 `execution: { tools: ['csv_summary'], environments: ['bubblewrap'] }`。按安装的当前修订保存，核对目录后启用。仅授予其中一项不能执行程序。
3. 在可写项目挂载 `isolated-statistics`。点击「打开 CSV 版本」并选定输入，或粘贴[样本](../domain-sdk/examples/isolated-statistics/sample/observations.csv)。选择程序和环境后点击「生成统计报告」。若数据有改动，先核对并保存 CSV。宿主须单独列出运行所用的工具、版本、环境和输入。拒绝运行不影响已保存的 CSV。
4. 批准运行，核对样本的有效记录 4 条、缺失记录 1 条、中位数 13.5、平均值 15 和总和 60。复制界面上的完整报告版本 ID。
5. 选择「isolated-writing → 打开 Markdown 版本」，用版本 ID 查找并确认读取。可继续编辑和保存。统计工具每次成功运行都创建独立报告。修改 CSV 并重新计算，或停用统计插件后，项目中仍有相应权限的用户可继续打开原报告。

版本 1.0.1 允许保留并发修改。当其他人已经保存相同 CSV 的新版本时，工作台保留当前输入，并提供「另存 CSV 副本」。确认后，新产物的输入仍包含最初选定的版本，其他人的保存不受影响。拒绝另存后可以重试。另存成功也需要再次明确选择运行，随后由宿主单独复核程序与输入。

从旧包升级时请复核新入口摘要和执行授权，再启用新安装。已生成的报告仍固定到运行时选择的版本。

## 数据契约

CSV 使用 UTF-8，允许 BOM。上限为 512 KiB、两列表头和 20,000 条数据。第一列为非空标签，第二列为可带正负号的十进制数，整数部分 1 至 12 位，小数部分最多 6 位。空数值计为缺失，至少要有一个有效数值。科学计数法、NaN、多余列和无效行会导致运行失败。报告用十进制计算，最多保留 6 位小数，恰好居中时舍入到偶数。报告仅写入计算值、固定说明和原始输入的 SHA-256，避免将标签或表头解释为 Markdown。

[工作台脚本](../domain-sdk/examples/isolated-statistics/ui/main.js) 从 `Vibe.ready` 返回的 `context.tools` 选择绑定，将原样的 `tool`、`version`、`environment` 与单个 CSV 版本 ID 交给 `Vibe.run`。没有可用绑定时只提供 CSV 操作。工作台用 `Vibe.subscribe` 订阅状态，再用 `Vibe.read` 获取完成后的固定版本。它不接收宿主会话、命令行、执行日志或数据库连接。

[离线程序](../domain-sdk/examples/isolated-statistics/scripts/csv_summary.py) 从 `/input/observations.csv` 读取所选版本，仅向 `/output/summary.markdown` 写报告。文件扩展名对应宿主的 `csv` 和 `markdown` 类型，领域清单声明 `text/csv` 与 `text/markdown`。设定 `base_id: null` 会新建产物。结果的 `input_version_ids` 指向输入的准确版本。宿主负责检查权限、调度、取消和发布，详见[前端 SDK](plugin-frontend-sdk.md)及[执行边界](plugin-execution.md)。

## 验收与原型

按[平台专项](architecture/platform-validation.md)准备独立测试数据库和本机隔离环境，再执行下面的检查。第一条使用真实执行器及数据库核验双重授权和发布边界，第二条检查独立示例的输入与输出。

```sh
VIBE_INTEGRATION_TESTS=1 VIBE_PLUGIN_REQUIRE_SANDBOX=1 node --env-file=work/v2-tests/.env --import tsx --test tests/v2/platform-program-ui.test.ts
node --import tsx --test tests/domain/platform-statistics.test.ts
```

旧版 Chromium 交互在 `079661574794a3fff9b2910374d75deadf1de40f:tests/v2/platform-program-ui.e2e.ts`。原用例检查拒绝操作不创建任务、异常退出不发布报告、修改数据后旧版本仍可读。新客户端请用上面的 CSV、授权流程和[独立宿主](frontend/extension-host.md)实测审批、另存副本、切换与重开。
