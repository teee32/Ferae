# 独立命令行与原生编辑器

客户端开发包的 `cli/` 可以拷到另一台机器。需要 Linux 或 macOS、Node.js 24 和 npm。编辑文件时还需要本机可读写的私有工作目录，默认用 `vi`。服务端不需要安装这些程序。工具通过 [Ferae API](../openapi.json) 使用当前用户的权限。

## 准备一次独立会话

1. 从信任的渠道取得开发包，核对发布方提供的清单摘要，在开发包根目录运行 `sha256sum -c SHA256SUMS`。
2. 在 `cli/` 下运行下面的安装与离线检查。唯一的第三方运行依赖为锁定版本的 Zod。
3. 用[受信任客户端的登录流程](../frontend/authentication.md)为当前用户建立会话。命令行接收该原生客户端从自己登录响应中管理的 `ferae_session` 值（已有会话升级时可沿用原令牌）。仅把值写入权限 `0600` 的临时文件，私有父目录用 `0700`。不要在脚本里写真实值，不要从网页 JavaScript 读取 HttpOnly Cookie。只有浏览器应用时，直接用 [Web SDK](../frontend/sdk.md) 完成操作。
4. 将下面的地址、会话文件路径和项目 UUID 替换为自己的值。命令行会验证服务 origin，禁止向非回环明文 HTTP 或重定向目标发送会话。登录态过期或用户切换后重新认证。结束后在账户的会话列表撤销这次登录，再清理本地私有文件。

```sh
cd cli
npm ci --ignore-scripts
npm test
export FERAE_ORIGIN=http://localhost:3000
export FERAE_SESSION_FILE="$XDG_RUNTIME_DIR/ferae/session"
export FERAE_PROJECT_ID="$PROJECT_UUID"
node scripts/work-client.mjs tools "$FERAE_PROJECT_ID"
node scripts/work-client.mjs list "$FERAE_PROJECT_ID"
```

`FERAE_ORIGIN` 取完整 origin，不带路径、尾部斜杠或 `/api/v1`。反向代理的外部地址不同时，`FERAE_PUBLIC_ORIGIN` 要与服务信任的一条 origin 精确一致。每个设置先读 `FERAE_*`，再兼容 `VIBE_*`。会话的优先顺序为 `FERAE_SESSION_FILE`、`FERAE_SESSION`、`VIBE_SESSION_FILE`、`VIBE_SESSION`。文件不可读时直接失败。建议使用文件，避免向子进程传播环境中的会话值。外部 Agent 的 Bearer 令牌只用于外部协议，不能代替用户会话。

## 下载一个项目版本

```sh
node scripts/work-client.mjs head "$ARTIFACT_ID"
node scripts/work-client.mjs version "$VERSION_ID"
node scripts/work-client.mjs get "$VERSION_ID" report-copy.md
```

`ARTIFACT_ID` 是持续演进的产物 ID，`VERSION_ID` 固定某个已封存版本。下载前先看 `kind`、`byte_size` 和 `sha256`。选择不存在的目标文件。失去项目或来源访问权限后停止下载，丢弃对应的缓存和预览。

## 接回 Markdown 或 Notebook

项目版本编辑入口支持可编辑的 Markdown 和 Jupyter Notebook。首次签出创建私有目录，保存原始字节和不含会话的 `handoff.json`。这个文件记录项目、产物、基线版本与指纹。保留它才能安全回传。

```sh
umask 077
node scripts/native-project.mjs checkout "$VERSION_ID" local-edit
vi local-edit/source.md
node scripts/native-project.mjs return local-edit
```

Notebook 用兼容 nbformat 4 的编辑器打开 `local-edit/source.ipynb`。不要执行未受信任的内核代码。保持原文件名，保存并关闭编辑器后再回传。提交时核对基线，沿用输入版本列表，通过 `expected_version_id` 防止覆盖。对同一交接和同一组字节重试会复用同一个写入键。

| 结果 | 接下来做什么 |
| --- | --- |
| `published` | 保存返回的 `head.id` 作为新版本，原始引用保留旧版 ID |
| `unchanged` | 本地内容等于原件或最新版本，无需再提交 |
| `conflict`，退出码 2 | 本机改动仍在，当前远端版本另存为 `incoming-…`。取回旧基线进行三方比较，由用户合并后基于最新版本重新签出 |
| `SAVE_PENDING` | 确认保存结束，排除软链接、硬链接、文件仍在变化、超限或内容不完整再试 |
| 401、403、404 | 停止重试，重新确认用户、项目和可见范围。保留用户自己的未保存修改，禁止给别的登录者显示旧内容 |

另一种对象是通过 `/api/v1/native-sources` 创建的私有源文件。下例会在可写项目中创建一个真实的 Markdown 源文件，并交给本机编辑器。私有源文件和项目版本是两个独立对象，ID 不能互换。

```sh
SOURCE_ID=$(node --input-type=module <<'JS'
import { cliSetting, cliSession, client } from './scripts/work-client.mjs'
const api = client(cliSetting('ORIGIN'), cliSession(), cliSetting('PUBLIC_ORIGIN'))
const saved = await api.post('/native-sources', {
  project_id: cliSetting('PROJECT_ID'), filename: 'note.md', channel: 'manual',
  content_base64: Buffer.from('# First draft\n').toString('base64')
})
console.log(saved.artifact_id)
JS
)
node scripts/native-vim.mjs "$SOURCE_ID" private-edit
```

支持 UTF-8 的 `.md`、`.markdown` 和 `.ipynb`，原件最多 8 MiB。客户端先校验交接、大小和 SHA-256，编辑结束后以 500 ms 间隔检查两次稳定读取。服务端再次检查权限、版本和编辑边界。临时文件或备份副本不可替代原件。网络中断时先查询该源文件的交接历史，确认是否已经接收。

## 跟踪任务并恢复

```sh
node scripts/work-client.mjs status "$RUN_ID"
node scripts/work-client.mjs follow "$RUN_ID"
node scripts/work-client.mjs follow "$RUN_ID" "$LAST_EVENT_CURSOR"
```

游标以字符串保存，只能用于原运行和原用户。`watch` 失联即退出，`follow` 支持有限重连，持续失败后从快照核实状态。需要中止时使用 `node scripts/work-client.mjs cancel "$RUN_ID"`，继续观察到终态及真实停止确认。重提任务会执行新操作，不能用来查询进度。完整约定见[事件与流](../frontend/events-and-streaming.md)和[任务与授权](../frontend/agents.md)。

另附 `handoff-client.mjs`、`rc-client.mjs` 与 `chart-demo.sh`。图表演示需要 jq、项目写权限和已配置的工具，会创建真实版本。只在可丢弃项目里运行 `bash scripts/chart-demo.sh --handoff`，随后可用 `bash scripts/chart-demo.sh --resume` 从同一项目恢复。
