# 研究任务、文本插件与远程 MCP

本文介绍纯文本技能和受限 HTTPS MCP。先看[可运行的插件教程](plugins/README.md)。插件目录与迁移诊断、受控离线程序和隔离工作台均有独立的授权条件，参见[目录](plugin-marketplace-compatibility.md)、[执行](plugin-execution.md)与[宿主](plugin-frontend-sdk.md)。本页沿用 L0 表示文本能力、L1 表示远端服务，后文的 L2 指早期程序执行设计。

## 升级和开关

1. 按[部署文档](deployment.md)备份数据库、数据目录和部署密钥。停掉所有旧应用与 worker，防止旧 worker 从同一队列领取新增的 `research_task`。
2. 安装当前锁文件依赖并用同一提交构建应用和 worker。由新版本正常启动迁移。即使不开插件也要应用 `020-plugin-loading.sql`。它保留 019 的所有任务类型，新增私有步骤、包、安装、工作区密钥及执行授权表。
3. 保持 `PLUGINS_ENABLED=false`，两张允许清单留空。登录后检查 `GET /api/v1/plugin-capabilities`。此时插件管理和选择入口隐藏，核心任务可用。启用 L0 时设置 `PLUGINS_ENABLED=true` 并重启。不需要 runner、宿主 shell 或 Docker socket。
4. L1 还需运营者设置 `TOOL_ALLOWED_ORIGINS`，填逗号分隔的 HTTPS origin，例如 `https://search.example.org`。端口参与匹配，不接受路径或通配符。环回与受支持的私网目标还必须同时列在 `TOOL_ALLOWED_PRIVATE_ORIGINS`。链路本地、已知云元数据目标始终拒绝。所有实例应使用相同配置。
5. 停用单个安装使用[安装管理接口](frontend/extensions.md)。紧急关闭插件时停掉所有实例，关开关、清空清单再启动。撤销可用密钥请在关闭前移除绑定或安装。关闭总开关不会删除历史或密文。已迁移的数据库用后续前向迁移修复，避免启动旧 worker 或直接删除表。

## 在独立客户端验证

- 在[模型与凭据](frontend/vault-and-credentials.md)中明确授权聊天模型。检查当前修订的工具调用能力，未声明或明确不支持时无法创建相应任务。支持 OpenAI Chat、OpenAI Responses、Anthropic 和 Ollama。模型需返回用量和合法的工具调用。
- 以成员账号按[研究任务示例](agent-harness-v2.md#用现有研究-agent-分析指定修订)选择已授权并完成解析的资料、问题和模型。先不附带插件，核对检索、读取、用量、回答与原文。每个任务绑定资料修订、索引指纹和模型修订。草稿、技能和远端返回值不能单独提供可核实引用。
- 管理员通过 `client.pluginAdmin()` 上传 ZIP、tar.gz 或单个 SKILL.md。多清单优先级依次是 Agent Plugins、Claude Code 安全子集和独立技能。先检查文件、摘要和忽略项，选择技能，核对授权和目录后启用。可以将以下 UTF-8 文本保存为 SKILL.md 测试。

```md
---
name: check-evidence
description: 对照原文核对结论
disable-model-invocation: true
allowed-tools: Bash(*)
---
请用资料检索工具核对 $ARGUMENTS，明确列出原文不支持的结论。
```

- 成员新建任务并选择技能，输入参数。在任务详情检查实际载入的正文和步骤。管理员停用后，成员刷新列表应看不到该安装，原任务不能继续调用它。重新启用会变更授权修订，旧任务不能自行换用新授权。
- 开启 L1 后，管理员可上传含远程服务器声明的包或粘贴只含公开配置的 `mcpServers`。勾选服务器、认证方式与限额，保存。需要认证时，解锁有管理权限的工作区保险箱，单独绑定密钥并确认临时授权或 Full access。显式请求工具目录，逐项审阅描述与结构，勾选允许的工具，保存并启用。只有确认可安全重复的工具才勾选幂等。
- 成员须明确选择工具、逐个确认外发 origin，并提供正数外发预算。调用参数可能含原文和草稿，共用远端账号的持有人能看到远端记录。工具不再需要时及时停用。手动核对、启用和任务启动都会比对归档目录，漂移后需重新获取并审阅。更换密钥会清除原工具授权，新授权须新建任务使用。

## 安全边界

- 归档按条目校验，使用有界内存暂存。最多 2,000 个文件、深度 12、单文件 16 MiB、合计 64 MiB，单个清单或审阅文本最多 1 MiB。原始文件按摘要保存。永远不要上传含真实凭据的文件或把凭据放入问题、参数和 URL，字段检查无法识别任意文本中隐藏的秘密。
- 解析和安装不会授予权限、安装依赖或运行脚本、hooks、stdio 和子代理。第三方程序需要独立的执行授权与隔离环境，安装后的自动 hooks 仍不受支持。模型可能受第三方指令误导。外发对象由部署清单、安装授权与任务确认共同限制。目录固定无法防止远端在描述不变时更改实际行为。
- 只支持官方 SDK 的两代 Streamable HTTP 握手或无状态模式，接受有界 JSON 响应，HTTP 200 的 POST 还可返回恰好一条与请求 ID 匹配、完整结束的 SSE 消息。每次发现或调用独立建连，跨调用依赖会话状态的服务不适用。仅支持无认证或静态 Authorization、x-api-key。OAuth、独立 SSE 通道、持续流、多条事件、交互式输入、sampling、动态地址及超出安全子集的 schema 均不可用。
- 临时执行副本仅存在于授权进程内存，进程重启即失效。Full access 的执行副本由服务端主密钥加密，直至撤销。运行中的远程请求在本进程停用时中止，其他进程轮询持久授权。每次 POST 在 DNS 校验后复查权限。已经发出的参数不能收回。
- 模型输入按序列化字节数加协议余量保守预留，用实际用量结算。缺少用量或超过预留时停止。L1 计量出站 JSON 请求体，包含发现和握手，不含 HTTP 头、TLS 和响应流量。失败或中断结果未知时保守扣除预留。已成功的步骤不重新调用，未知结果的非幂等步骤不盲重试。

## 验证

先在清洁的开发环境执行 [API 与独立客户端测试](architecture/client-handoff.md#现行验收顺序)。使用 `npm run test:integration` 运行下表的数据库回归。远程协议与工具循环用测试进程内的 HTTPS 服务和临时证书。使用 `npm run test:integration -- --browser` 运行独立站点验收，涵盖禁用插件时的行为、目录预览、真实安装与撤销。两次执行各自创建一次性数据库。

### 早期产品实测记录

以下统计来自旧版产品。原始验收方案见 `659f68e9a11bc26a88b9463688434d7b83a52a2a:docs/plugin-loading-design.md`。旧版 `plugins.e2e.ts` 与现行验收的差异见[历史页面交接](architecture/client-handoff.md)。

应用提交 `424383138b40b2bea043426cb0c18e0d5157f5d3` 在 Node 24、PostgreSQL/pgvector 和 Chromium 上通过验证。生成了 130 条 OpenAPI 路径，重复生成无差异。静态检查、构建和旧单测 18/18 通过，普通 V2 测试 212 通过、29 跳过。数据库回归 363 通过、10 跳过，跳过的是可选的原生处理器测试。独立的 019 → 020 升级测试另计 1 项通过。插件关闭、插件开启并配置测试 origin 的两轮 Chromium 验证各通过 5 项，包括凭据和引导套件。没有对接真实供应商账户。

### 原设计第 11 节与现行检查

下表文件均在 `tests/v2/`。另有 `plugin-upgrade.test.ts` 在临时数据库模式中从 019 升级，逐行比对 15 个旧类型、处理计划和任务数据，确认新增类型可写、任意未知类型仍被拒绝。单独复测时，先按[平台验收](architecture/platform-validation.md)准备临时数据库，再执行以下命令。

```bash
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx \
  --test --test-concurrency=1 tests/v2/plugin-upgrade.test.ts
```

| 项 | 测试文件 | 验收断言 |
| --- | --- | --- |
| 1 | plugin-archive.test.ts、research-task.test.ts | 路径逃逸、链接、超限整包拒绝，拒绝上传无落库或文件残留 |
| 2 | plugin-adapters.test.ts、research-task.test.ts | Claude 技能装载，hooks 只出报告，文件按文本显示 |
| 3 | plugin-adapters.test.ts、research-task.test.ts | 行内与块命令替换、计数及模型实际收到的正文 |
| 4 | research-task.test.ts | Bash 声明没有增加工具 |
| 5 | plugin-adapters.test.ts、research-task.test.ts | 固定 Exa 样本，清单优先级、逆序归一化和重复上传摘要 |
| 6 | research-task.test.ts | 启用和运行前检测目录漂移，进入 needs_review，模型未收到变更描述 |
| 7 | research-task.test.ts、mcp.test.ts | 模型、工具与外发预留不足时不派发 |
| 8 | research-task.test.ts、mcp.test.ts | 停用拒绝下一步，中止在途 TLS 请求，握手间撤权阻止发送 |
| 9 | research-task.test.ts | 资料撤权阻止下一次检索和最终发布，历史不可见 |
| 10 | plugin-secrets.test.ts、research-task.test.ts、mcp.test.ts | 金丝雀检查响应、日志、账本、SSE、输入和模型上下文，拒绝原样反射 |
| 11 | mcp.test.ts、research-task.test.ts | input_required 失败且没有后续模型请求 |
| 12 | mcp.test.ts | 重定向、私网 DNS、401 无额外请求 |
| 13 | research-task.test.ts、platform-program-ui.test.ts | 复核执行授权和程序边界。原 L2 未接线时的 503 仅属旧版行为 |
| 14 | platform-execution.test.ts、platform-plugin.test.ts | 另按[执行测试](plugin-execution.md)检查真实 Bubblewrap 与不可用时的拒绝 |
| 15 | research-task.test.ts | 非发起者包括管理员看不到任务、步骤与事件 |
| 16 | research-task.test.ts | 重试复用成功步骤，非幂等未知结果停止，幂等步骤可恢复 |
| 17 | research-task.test.ts | 关闭插件仍能完成核心任务，插件按需使用 |
