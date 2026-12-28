# 从用户操作理解 Ferae 的对象

[开发者指南](README.md) · [字段字典](../api/fields.md) · [权限](permissions.md) · [接口目录](../api/operations.md)

假设研究者在一个项目里上传论文，引用其中一页，启动统计任务，然后把报告交给团队。这里有三条需要分别保存的线索。第一条是当前用户在哪个项目内有权做什么，第二条是观点来自哪一版原文，第三条是哪个动作产生了哪个版本。下面的路径相对于主服务 `/api/v1`。

## 身份、项目和资料

```mermaid
flowchart LR
    W[Workspace 工作区] --> U[User 账号]
    W --> P[Project 项目]
    U -->|所有者或成员| P
    U -->|所有者| D[Document 资料]
    P <-->|可关联到多个项目| D
    D --> R[Document Revision 修订]
    R --> F[File 原件]
    R --> B[SourceBlock 原文块]
    B --> L[Locator 位置]
    B --> C[Citation 引用]
    C --> Q[Conversation 个人问答]
    U --> Q
    U --> A[Reading Position 和 Annotation]
    A --> R
    A --> L
    P --> N[协作笔记]
    N -.主动分享摘录.-> A
```

| 业务对象 | 创建、读取与权限 | 页面应保存什么，怎样处理变化 |
| --- | --- | --- |
| User 与 Workspace | 首次注册初始化工作区，此后邀请成员加入。`GET /auth/me` 给出账号、工作区和空间角色，`GET /members` 列出成员 | `user.id` 和 `workspace_id` 区分缓存。同一会话不能任意切换空间。停用或变更角色后重查会话，勿继续展示此前的数据 |
| Project | 有创建权的用户 `POST /projects`，成员查看 `GET /projects`、`GET /projects/{id}`。父子关系用 `parent_id`，子项目也要核查权限 | 保存 `id`、`version`。归档可恢复，删除受依赖和活动任务限制。移除成员或退出项目视图时丢弃无权访问的内容 |
| Document | 上传建立资料，`GET /documents/{id}` 查看元数据、修订和有效权限。一份资料可以属于多个项目，文档写入权由所有者控制 | 保存 `id` 和元数据 `version`。解除项目关联只影响该关联。`DELETE /documents/{id}` 删除整份资料及其修订，影响所有关联项目，需独立确认 |
| Document Revision 与 File | 保存新内容创建新修订，`revisions[]` 按历史列出。用 `GET /documents/{id}/file?revision_id=…` 取那一版原件。派生 PDF 另有标识 | 同时保存资料 ID 和 `revision_id`。`current_revision_id` 只给出现在的入口。原名可重复，文件名和哈希都不能代替业务 ID |
| SourceBlock 与 Locator | 解析完成后按修订请求 `GET /documents/{id}/blocks`。块是可检索的原文单元，定位器描述该版中的页、区域、CFI 或文本区间 | 保存返回的块 ID、修订及完整 locator。页号、块序号与字符偏移不可互换。索引结构和摘要不改变原文，失效时重取证据 |
| Reading Position | 可阅读该资料的用户以 `PUT /documents/{id}/position` 记录自己的位置，`GET` 同一路径恢复 | 保存对应修订、locator、进度和最新 `version`，提交携带操作 ID。以后到达的有效位置为准，包括回读 |
| Annotation | `POST /documents/{id}/annotations` 创建个人书签、标注或笔记，按修订列出并基于版本变更 | 以 `id` 和 `version` 合并。`deleted_at` 是删除墓碑，清除显示内容，保留必要的版本判定以防旧请求让它重现 |
| Project Note | 有项目写权限的人在 `/projects/{id}/notes` 创建或改动。可显式带上符合条件的摘录 | 存 `id` 和 `version`。发布后按项目可见，个人标注不会整体共享。删除、冲突或失权后重读项目笔记 |
| Citation | 搜索定位和回答中的引用都指向可读来源。回答的 `citations[]` 由服务端核验 | 保存 `document_id`、`revision_id`、`source_block_id`、`locator` 和引句。用[原文回跳](search.md)核对，不能自动替换为现在的相似段落 |
| Conversation 与 Message | `POST /conversations` 或 `/conversations/stream` 提交一次问题。一个历史条目包含 `question`、`answer` 和引用 | 用 `id` 去重，`GET /conversations?project_id=…` 只重读本人仍有权查看的历史。普通问答没有可追加消息的独立 Message ID。可在界面拆成两条气泡 |
| Thread 与 Message | 本人通过 `POST /threads` 建立项目多轮会话，向 `/threads/{id}/messages` 提交问题，`GET /threads/{id}` 回读可见历史和压缩检查点 | 存会话 ID、消息 ID、顺序、请求键及独立草稿版本。中断、过期或无权的消息应按响应标记处理。连续提问见[问答与分析](conversations.md) |

[协作与项目](projects.md) · [资料上传与状态](uploads.md) · [定位与批注](reading.md) · [模型问答](conversations.md)

## 模型和许可

```mermaid
flowchart LR
    P[Passkey] -->|登录| S[会话]
    K[本地密码或可用的 PRF] -->|在客户端解锁| V[Vault]
    V -->|解密密文| C[Credential]
    M[Provider] --> R[提供方修订]
    R --> C
    S -->|有管理权且明确同意| G[Execution Grant]
    C -->|临时或长期执行| G
    R --> G
    G --> J[服务端模型调用]
```

| 对象 | 谁创建和维护 | 查询与生命周期 |
| --- | --- | --- |
| Vault 保险箱与解锁信封 | 客户端创建密钥并封装给有权解锁的用户，`/vaults` 仅展示可见保险箱 | 按 `vault_id`、`version` 刷新。账号恢复与解密分离。关闭客户端或切换会话要清除解锁状态，移除成员不能令其已知的明文失忆 |
| Credential 凭据 | 在设备上输入和加密。`secret` 表示密文，绑定所属配置 | 没有供前端取回明文的通用读取接口。只按需在内存解密。密钥曾对外可见时应在上游轮换 |
| Provider 提供方 | 管理者在可管理的保险箱里配置地址、协议、模型、用途及密文 | `GET /providers` 获得 `id`、`revision_id` 和权限。任务固定提交时选择的修订。改变配置或删除后重新检查选择和许可 |
| Execution Grant 执行许可 | 有权用户显式选择临时或长期执行。严格模式只在客户端操作，不签发执行许可 | 保存服务器签发的许可 ID、提供方修订和授权范围。临时许可有时限且执行密钥只在对应进程内存中，长期许可持续至撤销等失效条件。锁定本地保险箱与服务端撤权分别处理 |

完整构造、共享、撤权、恢复和密钥轮换见[保险箱与模型授权](vault-and-credentials.md)。

## 执行和产物

```mermaid
flowchart TD
    U[用户] --> G[Agent Group]
    G --> T[Agent Task]
    T --> A[Agent Run]
    U --> W[Workflow 图或模板]
    W --> J[Job 本次运行]
    J --> X[子任务或计算]
    U --> R[Run 项目工具执行]
    A --> K[Tool]
    X --> K
    R --> K
    K --> E[Execution Environment]
    E --> D[候选输出]
    D -->|必要审批和服务端检查| V[Artifact Version]
    V --> H[Artifact 的当前版本或历史]
    G -.-> S[Event]
    J -.-> S
    R -.-> S
```

| 业务对象 | 如何产生和查看 | 最新状态、结束和处理 |
| --- | --- | --- |
| Job 后台作业 | 上传、分析或工作流可能创建 Job。也可 `POST /jobs` 提交允许的种类。发起人通过 `/jobs` 和 `/jobs/{id}` 查看自己的作业 | 存 `job.id` 和 `event_cursor`。跟踪进度、授权、失败或取消，终态后读 `result`、步骤或输出。任务接收回执不能证明已经执行 |
| Run 项目运行 | `POST /runs` 为工具提交明确的输入版次和参数。可见项目运行从 `/projects/{id}/runs` 和 `/runs/{id}` 读回 | 记录 `run.id` 和所返回的关联标识。通过运行通道订阅，发起人按[事件指南](events-and-streaming.md)操作。项目允许查看的摘要和私人执行上下文分开 |
| Agent | `/projects/{projectId}/agent-options` 返回可选工具和执行选项。以一个节点表示一个明确的目标、工具、资源、输入和预算 | 在任务组内保存 `key` 和依赖，用返回的节点执行标识看步骤。具名工具可以独立运行，无需先创建常驻 Agent |
| Agent Group 与 Task | `POST /projects/{projectId}/agent-groups` 创建一个或多个有序依赖节点。组和内部过程属于发起人 | `group.id`、`revision`、`tasks[].key`、`tasks[].run_id` 和 `event_cursor`。`GET /agent-groups/{id}` 刷新。仅用 `/agent-runs/{run_id}/…` 查节点运行。终态可能为部分成功 |
| Workflow | 图描述步骤和连线，模板记录可复用输入，每次运行绑定本次输入。可编辑的图和运行记录各自有权限 | 保存图或模板 ID 和版本、每次运行的 Job ID。编辑新版本不会重写已固定的执行。按[流程教程](workflows.md)预览、审批和重跑 |
| Tool、Plugin | 工具是可调用的具体操作，可来自内建目录或经审核的插件。管理员安装、授权和启用插件，用户从允许的目录选择 | 保存操作、版本、环境及必要的安装 ID、授权修订。插件升级、停用、撤权后重读目录与任务，不能把旧授权转给新包 |
| Execution Environment 与独立 Task | 主服务的 `/projects/{project}/execution` 显示可用环境，用户在自己的环境创建实验任务。Workbench 在另一台宿主拥有自己的 Task | 使用所属宿主、空间、环境、任务这一组 ID。按本人权限读日志和文件。取消后复查状态，删除环境前核对需保留的结果。Workbench ID 不可作为主服务作业 ID |
| Artifact 与 Version | 上传项目输入、工具运行、显式发布或接受建议会产生项目文件及版本。`/projects/{id}/artifacts` 列出可见文件 | `artifact_id` 标识逻辑文件，`version_id` 固定内容。`/artifacts/{id}` 查头部和历史，`/artifact-versions/{id}/content` 下载指定版。更新头部不抹去历史 |
| Approval 审批 | 由待执行动作、输入、策略及身份触发。用户查阅当前预览再做决定 | 保存所属对象 ID、操作摘要和修订。动作变化、失效或拒绝后丢弃确认，重新取预览。有些场景允许预先批准一组列举的动作，不能扩展到其他操作 |
| Event 事件 | 服务在状态变化或阶段完成时产生。事件可见性取决于当前资源权限 | 游标属于一个宿主、用户、通道和对象。持久任务可重连，问答只输出当前响应。断线后先取快照，再决定是否继续订阅 |

**文档和产物如何区分？** 论文在资料库有固定修订、原文块和阅读记录。工作流输出的 CSV 或报告在项目中有文件版本、来源和审查记录。需要把报告作为新资料检索时，先核实可见范围和选用版本，再显式导入文件，保存两种 ID 的对应关系。仅在服务器返回实际关联后展示来源关系。

**删除与不可见如何区分？** 取消任务会阻止后续允许被取消的执行，已封存的历史遵循其自身保留规则。没有公开删除操作的对象不能靠移除本地行来删除。`404` 也可能表示当前用户失去权限。清理相关缓存，保留不含正文的操作关联，避免暴露他人的记录。
