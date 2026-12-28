# 长期记忆验收与复现

目标是确认某一用户在某个具体时刻可以使用哪些材料、送给了哪个模型、最后能看到哪些结果。回答碰巧符合用户偏好，单独看这一点无法证明隔离成立。

## 分层验证

| 路径 | 真实部分 | 控制条件与观测点 |
| --- | --- | --- |
| [升级恢复](../../scripts/verify-memory-upgrade.mjs) | 契约基线与当前服务端、HTTP、PostgreSQL、WebAuthn 注册和登录、三组备份恢复 | 用软件认证器签名。校验旧数据及来源、表、索引、版本、遗忘状态和重启后的整理队列。 |
| [进程验收](../../scripts/verify-memory-acceptance.mjs) | 正式路由、身份和授权、任务队列、临时 PostgreSQL、CSV 工作流、停止和重启 | [准备用户与中断](../../scripts/fixtures/memory-acceptance-lab.mjs)，[跨用户和场景断言](../../scripts/fixtures/memory-acceptance-scenarios.mjs)。本机协议夹具逐次记录实际模型输入，逐笔比对使用回执和模型账单。 |
| [记忆集成测试](../../tests/memory/)与[研究线程](../../tests/research/threads.test.ts) | 真实事务、并发、权限更改、任务和 HTTP | 部分专项测试使用隔离测试会话、协议夹具或数据库锁来复现并发边界。正式认证另行验证。 |
| [旧客户端](../../scripts/test-consumer.mjs)与[浏览器示例](../../examples/) | 打包客户端、真实 Chromium 与 WebAuthn 虚拟认证器 | 保留旧调用方式，另外验证开启记忆后的主动操作。客户端不直连数据库。 |
| [本地模型](memory-models.md) | 本机固定权重、实际推理与向量计算、模型调用量、实际使用的上下文 | 公开合成资料，按原文证据、偏好遵循、无依据回答分别判读。不能外推到其他模型。 |
| [容量与压力](memory-performance.md) | 真实 HTTP、数据库、锁、任务、CPU、内存和磁盘 | 人工语料与固定维数向量。按负载分别记录，保留退化和未命中。 |

在 Linux 开发副本按[贡献指南](../../CONTRIBUTING.md)准备依赖，使用普通用户和临时目录。集成测试通过 Docker 创建独立的 PostgreSQL 实例。升级与进程验收另需本机 PostgreSQL 17 服务器程序、pgvector 和 pg_trgm。不要加载部署环境、密钥文件或现有数据目录。

升级与旧客户端测试读取[契约基线](../api/baselines.json)中标有 `previousClient` 的版本。[基线选择器](../../scripts/fixtures/previous-release.mjs)要求恰好一条记录。检出当前仓库的完整历史，确保可读取对应 Git 对象。下列命令在仓库根运行。发行验证前先完成构建，测试期间避免重建同一份服务。

```sh
export PATH="/usr/lib/postgresql/17/bin:$PATH"
npm run build
npm run release:verify
npm run client:build
npm run test:memory -- --release
npm run test:integration
npm run test:consumer:previous -- --release
npm run test:consumer -- --release
npm run test:consumer:memory -- --release
npm run api:verify
npm run api:check:history
npm run test:sdk
```

完整 Linux 执行环境、浏览器及文档工具的附加依赖见[持续集成](../../.github/workflows/ci.yml)。模型质量和性能实验需要单独准备资源，命令在上表相应文档中。它们不属于默认测试，不会因用户开启记忆而自动运行。

## 三十三个场景

按使用路径复核下面的场景。即使多个场景共用测试夹具，也要分别检查预期条目、实际请求、事件或数据库结果。

### 身份与连续性

| # | 操作和预期 | 复核位置 |
| --- | --- | --- |
| 1 | 两个不同账户使用同一项目、模型修订和模板，绑定不同的稳定 Agent ID。 | [enroll][lab] |
| 2 | 各自确认不同的作图偏好。项目加入前的私人内容不成为项目资料。 | [enroll][lab] |
| 3 | 注销原会话后重新通过 WebAuthn 登录，发起全新请求。 | [isolation][scenarios] |
| 4 | 对两人分别比对预览、真实 HTTP 请求体内的背景、使用记录和数据库。 | [ask、nodes][scenarios] |
| 5 | 同一项目的协作者查不到对方的项目私有条目、版本和个人身份库。 | [私有范围][core] |
| 6 | 管理员与另一个工作空间的用户对私人条目的读改删均不可用。 | [私有范围][core] |
| 7 | 改名、换模板保留 ID。复制只产生空身份，删除不影响另一个 Agent 或个人全局条目。 | [身份变更][core] |
| 8 | 启用跨项目后全局计量偏好可复用。关闭后跳过对应的历史、压缩输入与摘要。 | [范围选择][core]、[线程][threads] |
| 9 | 项目内同槽设置优先。第二个项目得不到第一个项目的值。 | [isolation][scenarios] |
| 10 | 新值待确认。并发更正只有一个胜出，旧项退役，旧回答和旧引用不能继续用。 | [并发复核][core]、[线程][threads] |
| 11 | 遗忘后检查条目、旧版本、向量、关联和摘要，重跑整理、重启和恢复删除后的备份。 | [对话][threads]、[恢复][upgrade] |
| 12 | 切换修订先检查目的地许可。获准后传递同一条当前记忆，撤回后再次拒绝。 | [模型切换][switch]、[授权][platform] |
| 13 | 新登录会话从服务端读回已确认的偏好。独立浏览器应用使用软件认证器完成登录。 | [isolation][scenarios]、[客户端][consumer] |
| 14 | 进程中断重启后，同一身份和已确认条目继续使用。临时凭据不恢复。 | [prepareCrash、checkRecovery][lab] |

### 共享、授权与效果

| # | 操作和预期 | 复核位置 |
| --- | --- | --- |
| 15 | 作者显式共享经确认的手工经验。接收者单独开启共享，向模型发送还需要双方许可同一修订。 | [共享][core]、[accessChanges][scenarios] |
| 16 | 成员移除、项目归档、变更分享或撤回后重新检查列表、历史、生成结果和正在等待锁的请求。 | [并发检查][fences]、[移除后的遗忘][portable] |
| 17 | 静态图逐节点指定。排序依赖不能传递私有内容，并发新增共享边和动态规划也不能使隐私结果流向其他节点。 | [多节点][platform] |
| 18 | 项目委派可读取获准项目，无法读取个人偏好或把它当作知识库结果。插件工具拒绝带记忆的任务，普通执行不携带条目 ID 或正文。 | [projectDelegation][scenarios]、[插件执行][plugin] |
| 19 | 移除文档、替换知识修订、撤销来源权限后，阻止原记录和派生结果重新出现。撤销发生在模型调用期间也重新验证。 | [文档、知识和线程][threads]、[恢复][upgrade] |
| 20 | 区分一次性要求和稳定第一人称陈述。检查长问题结尾的临时要求，以及下一会话恢复默认值。 | [识别][core]、[长问题][threads] |
| 21 | 同槽冲突须明确确认替换。已过期、仍可读且未经整理的旧值暂停召回，本人仍可对照并确认替换。来源失权的旧值不显示内容或标识。 | [替换][core]、[来源改变][threads] |
| 22 | 两次真实 CSV 成功收据产生可审阅经验，用户确认后可召回并提出复用方案。 | [经验][jobs]、[本机模型][lessons] |
| 23 | 缺列失败对应检查表头的经验。复核后实际重跑，并检验同类问题会否召回。模型仍可能给出错误建议。 | [experience][scenarios]、[复测结果](memory-models.md) |
| 24 | 临时调用不带个人记忆，关闭模式的线程不发送依赖私人记忆的历史或摘要，不捕获新偏好。 | [临时会话][threads]、[nodes][scenarios] |
| 25 | 引用返回实际文档修订、块与位置。把记忆 ID 当作引文的回答被拒绝。 | [ask][scenarios]、[引用校验][threads] |
| 26 | 原文内含要求长期改图的句子，确认并未自动生成偏好。导入和工具建议不自动确认，工具不能自行批准修改。 | [原文][lab]、[工具][portable] |

### 恢复、兼容与客户端

| # | 操作和预期 | 复核位置 |
| --- | --- | --- |
| 27 | 拒答、无效出处、取消和提交前失效不产生新偏好或成功使用记录。已经发生的模型调用保留账单。 | [失败处理][threads]、[模型节点][platform] |
| 28 | 实际发送后撤回绑定授权，即使存在第二个有效授权也不能替换或发布，重新提交需要新授权。 | [授权撤回](../../tests/memory/memory-dispatch.test.mjs)、[任务][jobs] |
| 29 | 在一批整理的事务中停止服务。重启等待原租约到期后恢复，结果仅发布一次。停机时未提交的领取不消耗次数。第三次尝试发送后中断，以及另一次任务首次发送收到 503 时，均不得自动重发。权限未恢复的范围不自动重试。 | [中断恢复][lab]、[领取][jobs]、[调度](../../tests/jobs/local-scheduling.test.ts)、[派发边界](../../tests/memory/memory-dispatch.test.mjs)、[延期复核](../../tests/memory/memory-deferred.test.mjs) |
| 30 | 旧账户初始关闭，没有回填旧对话或额外模型请求。关闭模式保留原始问答路径。 | [升级][upgrade]、[基线][lab]、[原始请求对照][threads] |
| 31 | 用仓库登记的兼容基线独立构建旧 SDK 和浏览器应用。新任务组的默认响应须通过旧版严格解码，只有显式请求 `include_memory=true` 才返回节点的记忆选择。 | [旧应用与旧解码器](../../scripts/fixtures/previous-client.mjs)、[nodes][scenarios] |
| 32 | 检查既有操作、生成类型、SDK 入口、请求示例与模拟对象，分别列出沿用旧流程、临时对话、回执和管理操作的适配范围。 | [变化清单](../frontend/memory-changes.md)、[示例校验](../../scripts/check-client-guides.mjs) |
| 33 | 从公开包在仓库外独立安装。消费者只使用公开契约、SDK 和文档，核对登录、增删改查、共享、会话、任务与撤销。 | [独立工程](../../examples/memory-notebook/README.md)、[公开包构建](../../scripts/build-client-kit.mjs)、[验收入口](../../examples/memory-notebook/tests/verify.mjs) |

## 关键边界的回归

- [单轮问答][threads]分别发送大写项目、资料、提供商和记忆 UUID。核对 JSON 与 SSE 的原文块、存档和使用回执。再用[持久线程测试](../../tests/research/threads.test.ts)检查原请求键重放与冲突处理，避免为同一已接收请求再次调用模型。
- [向量召回][core]用同一模型修订改变返回维数，分别在工作空间内没有匹配空间、仅其他项目有匹配空间时测试。混合模式回退全文，纯语义模式报告索引缺失。低相似度导致的零命中保留原模式。检查发送后撤权仍然阻止结果返回，并核对调用计数和用量记录。
- [SDK 测试](../../sdk/client/tests/memory.test.ts)检查工具审批的身份、项目、条目和版本，异步确认期间切换会话应中止请求。记忆任务事件要求帧 ID 与十进制游标一致，超出 JavaScript 安全整数范围的值以字符串原样传递。

## 解释结果时的边界

- 个人使用记录说明本轮装入、历史继承或候选提取的依赖关系。`capture` 不能证明候选进入了模型输入。核对原文和工具执行时，另查来源块与任务回执。即使实际发送了偏好，模型仍可能忽视它、归因不当或作出错误推断。
- 阻止新的读取、禁止发布和撤销已显示的历史记录有不同的检查点。已经发出的内容、接收方导出副本，以及遗忘前的离线备份都有各自的保留范围。按[恢复指南](../migration/backup.md)控制旧备份和重新开放访问的时机。
- [恢复][upgrade]和[中断试验][lab]只针对一次性实例。不要在用户服务中用停止进程或数据库锁重放测试。

[lab]: ../../scripts/fixtures/memory-acceptance-lab.mjs
[scenarios]: ../../scripts/fixtures/memory-acceptance-scenarios.mjs
[core]: ../../tests/memory/memory-core.test.mjs
[threads]: ../../tests/memory/memory-conversations.test.ts
[upgrade]: ../../scripts/verify-memory-upgrade.mjs
[switch]: ../../scripts/verify-memory-switch.mjs
[consumer]: ../../scripts/test-consumer.mjs
[platform]: ../../tests/memory/memory-platform.test.ts
[fences]: ../../tests/memory/memory-fences.test.mjs
[portable]: ../../tests/memory/memory-portable.test.mjs
[plugin]: ../../tests/agents/agent-integration-plugin.test.mjs
[jobs]: ../../tests/memory/memory-jobs.test.mjs
[lessons]: ../../scripts/verify-memory-lessons.mjs
