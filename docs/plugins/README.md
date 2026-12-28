# 开发第一个 Ferae 插件

[前端接入](../frontend/README.md) · [插件管理和执行环境](../frontend/extensions.md) · [隔离界面宿主](../frontend/extension-host.md) · [Agent 协作](../frontend/agents.md) · [OpenAPI](../openapi.json)

这份指南从空目录制作一个只含文本的检查技能，并声明它可配合项目制图工具使用。管理员检查并启用包，普通项目使用者核对展开文本，停用后重新检查旧选择。整个示例无需模型、SSH 或执行器。完整调用模型前还需单独的提供方授权和任务确认。

## 1. 创建两个文件

在空目录根下保存 `plugin.json`。名称使用小写字母、数字和连字符。发布修改版时递增版本并保留旧包的摘要。

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "chart-review",
  "version": "1.0.0",
  "description": "提供制图前的检查清单",
  "extensions": {
    "ferae-domain": {
      "schema_version": 1,
      "api_versions": [1],
      "inputs": ["text/csv"],
      "outputs": ["image/svg+xml"],
      "tools": [{ "name": "plot_csv", "required": false }],
      "capabilities": []
    }
  }
}
```

`ferae-domain` 描述输入、输出和依赖。这里的 `plot_csv` 是可选依赖。只有在当前用户的项目目录里实际发现它时，客户端才显示对应操作。文本技能可以独立使用。

在同目录下创建 `skills/recheck/SKILL.md`，路径和技能名保持一致。用 `disable-model-invocation: true` 限定只能由用户主动选择。

```markdown
---
name: recheck
description: 逐项复核图表的输入与单位
disable-model-invocation: true
---
列出需要复核的数值列、单位、缺失值和来源版本。
本次检查的重点是 $ARGUMENTS。
缺少原始数据时仅给出检查清单，不声称已核对数据。
```

保持正文可读，不在技能中存储密钥、账号、命令或工作区路径。整个包只使用这两个普通文件，不含启动脚本、前端程序、网络目标和远程服务。仅发布单项纯文本技能时也可以把 `SKILL.md` 单独放在归档根目录，省略插件清单和领域声明，授权请求相应省略 `domain`。

## 2. 在目录根打包

用 Python 3 标准库写出固定顺序、固定时间戳的 ZIP，根目录不要再套一层文件夹。

```python
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile, ZipInfo

output = Path("chart-review-1.0.0.zip")
with ZipFile(output, "w") as archive:
    for path in ("plugin.json", "skills/recheck/SKILL.md"):
        entry = ZipInfo(path, (2026, 1, 1, 0, 0, 0))
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, Path(path).read_bytes())
print(sha256(output.read_bytes()).hexdigest())
```

从可信渠道向审核者提供归档及其 SHA-256。服务还会计算规范化包摘要 `digest`。这两种摘要的输入不同。不得以用户填写的插件名称或版本字符串代替摘要。

## 3. 在独立客户端审核

使用[已登录的 SDK 客户端](../frontend/sdk.md)，工作区需要启用插件。示例按流程拆成函数，逐个绑定到相应的操作按钮。每次显示明细后都等待用户决定，不能把全部步骤接成一次自动授权。

```js
export async function uploadForReview(client, file, expectedSha256) {
  const admin = client.pluginAdmin()
  const capabilities = await admin.capabilities()
  if (!capabilities.enabled || !capabilities.can_manage) {
    throw new Error('服务未启用插件或缺少管理权限')
  }
  const bytes = await file.arrayBuffer()
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  const digest = Array.from(new Uint8Array(hash),
    n => n.toString(16).padStart(2, '0')).join('')
  if (digest !== expectedSha256) throw new Error('归档摘要不匹配')
  const pkg = await admin.upload(file)
  return admin.review(pkg.id)
}

export async function stageReviewed(client, review) {
  const { pkg } = review
  if (pkg.name !== 'chart-review' || !pkg.model.domain ||
      !pkg.model.skills.some(s => s.name === 'recheck')) {
    throw new Error('请重新核对包内容')
  }
  return client.pluginAdmin().stage(pkg.id)
}

export function grantChecklist(client, staged) {
  return client.pluginAdmin().grant(staged.id, {
    version: staged.version, skills: ['recheck'], domain: true,
  })
}

export function activateChecklist(client, ready) {
  if (ready.state !== 'ready' || !ready.catalog_digest) {
    throw new Error('请先核对准备状态和工具目录')
  }
  return client.pluginAdmin().enable(
    ready.id, ready.version, ready.catalog_digest, null
  )
}
```

1. 从文件选择器取得 ZIP `File`。执行 `const review = await uploadForReview(client, file, sha256)`。按纯文本查看 `review.pkg`、文件清单、`review.compatibility`、来源和不支持的能力。来源与审核预期不同就停止。在 `GET /api/v1/plugin-packages/{id}/files/{path}` 中逐段编码路径，核对实际 `SKILL.md` 内容。
2. 用户同意暂存后执行 `const staged = await stageReviewed(client, review)`。首次安装应为 `staged`，权限为空。同一包已经暂存或安装时会返回对应记录，不要自动重置其授权。
3. 明确选择技能和领域能力后调用 `const ready = await grantChecklist(client, staged)`。本例无需额外程序准备。用 `client.pluginAdmin().tools(ready.id)` 检查目录和 `catalog_digest`。含远程服务的包应按[准备流程](../frontend/extensions.md#审核和启用插件)复核新目录。
4. 用户核对后调用 `const active = await activateChecklist(client, ready)`，检查 `active.state === "enabled"`。最后的 `null` 防止静默替换已启用的同名安装。有意升级时先核对差异，再传被替换安装的 `{ id, version }`。出现 409 时重新加载，不自动批准变化后的内容。

## 4. 在项目中预览并验证撤权

```js
export async function previewChecklist(project, installationId) {
  const { skills = [] } = await project.agents.options()
  const skill = skills.find(s => s.installation_id === installationId &&
    s.name === 'recheck')
  if (!skill) throw new Error('此安装在当前项目不可用')
  return project.agents.previewSkill({
    installation_id: skill.installation_id, package_id: skill.package_id,
    grant_revision: skill.grant_revision, name: skill.name,
    arguments: ['温度列的单位'],
  })
}

export function disableChecklist(client, active) {
  return client.pluginAdmin().disable(active.id, active.version)
}
```

1. 通过有项目写权限的账号调用 `const preview = await previewChecklist(project, active.id)`，预览文本应包含“温度列的单位”。可在新会话中使用同一个安装 ID 重新发现。SDK 核对文本摘要。不要执行文本中出现的命令，也不要把提到的文件名当成读取授权。
2. 如需交给模型，把原样的 `preview.selection` 放入一个 `kind: "model"` 节点的 `skill`，设置 `approval: true`，绑定已选提供方和修订。发起人必须看到展开文本和来源范围后再确认。技能不授予文件访问、联网或工具执行权限。
3. 测试项目验证完毕后，由管理者明确停用测试安装，调用 `await disableChecklist(client, active)`。重新读取选项应看不到该安装。用旧 `preview.selection` 再请求 `project.agents.previewSkill` 应失败。停用时关闭旧界面和未提交的审批，核对执行中任务的独立结果。既有产物不会因停用而自动删除。

## 5. 扩展边界

| 想增加的能力 | 接入方式 | 运行前应核对 |
| --- | --- | --- |
| 自定义预览、保存和工具按钮 | 领域清单指定 `frontend` 入口。按[隔离宿主](../frontend/extension-host.md)传递受限操作 | 入口字节摘要、必要的工具、项目权限、固定安装和当前授权修订 |
| 已登记的项目工具 | 使用领域声明指出依赖，在项目目录选择固定版本。程序由服务部署者另行登记 | 输入顺序、输出类型、目标环境、幂等键、审批和取消回执 |
| 随包程序 | `extensions["ferae-execution"]` 声明程序入口、运行时、输入输出和限额。按[执行环境](../frontend/extensions.md#linux-运行个人实验和固定工具)选择受支持的隔离方式 | 包内文件摘要、可执行内容、依赖、输出文件和工具名称。绝不因导入即执行 |
| MCP 工具 | 按[双向 MCP 协议](../frontend/extensions.md#两个方向的-mcp)区分插件端工具与外部访问 Ferae 的客户端 | 目标来源、允许调用的名称、参数、输出、调用限额、所需凭据及重放安全性 |

验证发布前至少覆盖一次正常使用、摘要变化、过期修订、无权限用户、启用冲突、停用后旧入口失效，以及服务没有所需运行时的情况。可识别某种包格式不代表其中任意脚本、安装钩子、外部命令或联网请求都会生效。以当前服务返回的能力、兼容性和已授权目录为准。

## 升级已有插件

Ferae 1.0.1 保留插件协议第 1 版。服务可以直接读取旧包，无需编辑已封存的清单、重打包或重写授权。新插件使用下表的正式名称。

| 接口 | 新包使用 | 旧包兼容 |
| --- | --- | --- |
| `plugin.json` 的领域扩展 | `extensions["ferae-domain"]` | `extensions["vibe-domain"]` |
| `plugin.json` 的执行扩展 | `extensions["ferae-execution"]` | `extensions["vibe-execution"]` |
| 隔离 Worker 内的宿主对象 | `Ferae` 或 `@ferae/client/platform` 的 `connect()` | `Vibe` 指向同一个冻结对象 |
| 沙箱内的目录变量 | `FERAE_INPUT_DIR` 和 `FERAE_OUTPUT_DIR` | `VIBE_INPUT_DIR` 和 `VIBE_OUTPUT_DIR` 分别指向同一 `/input` 和 `/output` |

每项清单扩展只能使用一个名称。若同一扩展同时出现新旧字段，即使值相同也会拒绝导入。领域和执行扩展可以分开迁移。旧版宿主只认识旧接口，先更新服务和应用内的扩展宿主，再发布使用新名称的插件。需要兼容旧 Worker 宿主时，通过新版 `connect()` 获取对象。

重新打包时，即使只改了字段名，也要视为新发行物。保留旧包和安装，更新目录版本及 ZIP 摘要，核对包摘要、前端入口、程序和权限后重新授权。回退时重新启用保留的安装，并获取最新授权修订。详见[公开仓库的目录升级与回退](https://github.com/1GggG1/Ferae/blob/main/docs/plugin-marketplace-compatibility.md#从早期示例目录升级)。
