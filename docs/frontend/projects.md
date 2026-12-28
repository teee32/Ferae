# 项目、空间成员和协作笔记

[接入指南](README.md) · [认证](authentication.md) · [权限](permissions.md) · 下一步 [导入资料](uploads.md)

目标是让一个团队从私有项目开始，选择协作者，分享资料，最后把个人摘录发布到项目笔记。只需登录，无需模型。本文的 TypeScript 代码可按顺序放在同一个模块中，传入[已恢复会话的 SDK 客户端](sdk.md)。下文 HTTP 路径均相对于 `/api/v1`。

## 先确定当前用户在哪个空间

工作区 `workspace_id` 来自 `client.auth.me()` 返回的 `user`。服务端按会话确定工作区，请求中不接受自行指定的工作区来切换身份。换账号或换服务时，清除列表、成员、草稿预览和附件缓存，重新获取能力。项目 ID 可以放在路由中，恢复页面时仍要请求详情。

| 用户要做什么 | 判断与操作 |
| --- | --- |
| 选择项目 | `GET /projects?status=active` 返回可见项目 `items`，可切换 `archived`，省略 `status` 查看两类。`document_count` 是项目关联资料数。空列表显示新建或等待邀请 |
| 创建项目 | `client.capabilities()` 中的 `account.can_create_project`。工作区 `owner`、`admin`、`member` 可创建，`viewer` 不可创建 |
| 阅读项目 | 项目所有者、显式成员，或同一工作区中能看到 `visibility=workspace` 项目的用户。普通私有项目不会因读者是空间管理员而自动开放 |
| 修改项目内容 | 以项目 `can_write` 为准。项目所有者、工作区可见项目的空间管理员或所有者、显式 `editor` 可以写。工作区 `viewer` 的只读限制优先 |
| 修改共享范围、成员或删除项目 | 同时检查 `can_write` 和 `can_manage`。后者表示项目所有者或工作区可见项目的空间所有者、管理员。`member_role` 仅表示显式成员关系，可以为 `null` |
| 管理工作区 | 已登录成员可用 `GET /members` 列出当前工作区的账号。`PATCH /members/{id}` 修改 `name`、`role`、`active` 需要空间管理权。`owner` 不能在此修改，只有 `owner` 可修改或任命 `admin`。角色变更或停用会撤销此人的会话 |

### 加载、新建与恢复

`loadProjects` 可以在启动时调用。用户点击创建时调用一次 `newProject`，把结果的 `id` 交给后面的函数。项目创建没有幂等键，提交期间禁用按钮。如果响应丢失，重查列表，让用户核对标题、创建时间和所有者。允许重名，避免凭标题自动选中或重发。

```ts
import type { FeraeClient } from '@ferae/client'

export async function loadProjects(client: FeraeClient, signal?: AbortSignal) {
  const { user } = await client.auth.me()
  if (!user) throw new Error('请先登录')
  const [info, projects] = await Promise.all([
    client.capabilities({ signal }),
    client.api.GET('/api/v1/projects', { params: { query: { status: 'active' } }, signal }),
  ])
  if (!projects.data) throw new Error('未收到项目列表')
  return { user, canCreate: info.account?.can_create_project === true, items: projects.data.items }
}

export async function newProject(client: FeraeClient, title: string, parent_id?: string) {
  const { canCreate } = await loadProjects(client)
  if (!canCreate) throw new Error('当前工作区角色不能新建项目')
  const { data } = await client.api.POST('/api/v1/projects', {
    body: { title, goal: '逐一核对研究结论的出处', visibility: 'private', parent_id },
  })
  if (!data) throw new Error('请重新读取项目列表确认创建结果')
  return data
}

export async function openProject(client: FeraeClient, id: string, signal?: AbortSignal) {
  const params = { path: { id } }
  const { data } = await client.api.GET('/api/v1/projects/{id}', { params, signal })
  if (!data) throw new Error('无法打开项目')
  const [members, notes] = await Promise.all([
    client.api.GET('/api/v1/projects/{id}/members', { params, signal }),
    client.api.GET('/api/v1/projects/{id}/notes', { params, signal }),
  ])
  if (!members.data || !notes.data) throw new Error('项目内容未加载完毕')
  return { project: data, members: members.data.items, notes: notes.data.items }
}
```

创建成功为 `201`，返回 `id`、`owner_id`、`workspace_id`、`status`、`parent_id`、`version` 和权限。`openProject` 同时用于点击、刷新和权限变化后重新读取。单独获取功能开关可用 `client.capabilities({ projectId: id })`。页面切换时中止上一次读取，并只接收当前路由的结果。

`PATCH /projects/{id}` 携带上一次读取的 `version` 和要改的 `title`、`goal`、`status` 等字段。归档用 `status: 'archived'`，恢复用 `'active'`。以 `200` 返回的新版本替换缓存。归档只改变状态，不能代替收回访问权。只有管理者能改变 `visibility` 或 `parent_id`。子项目可单独设置共享范围，不能从父子关系推断访问权。父项目需可写。移到根目录传 `parent_id: null`，移到自身或后代会收到 `400 PROJECT_CYCLE`。

## 邀请协作者与加入资料

先按[认证说明](authentication.md)邀请对方加入工作区。对方注册后，管理者从 `GET /members` 的 `items` 中选择 `active` 为真的成员。展示姓名和角色，用其 `id` 作为 `user_id`。项目的 `GET /projects/{id}/members` 只列显式分配的角色，不等于所有能看项目的人。

```ts
export async function setCollaborator(
  client: FeraeClient, id: string, user_id: string, role: 'viewer' | 'editor',
) {
  const { project } = await openProject(client, id)
  if (!project.can_manage || !project.can_write) throw new Error('需要项目管理权')
  const { data } = await client.api.POST('/api/v1/projects/{id}/members', {
    params: { path: { id } }, body: { user_id, role },
  })
  return data
}

export async function linkDocument(client: FeraeClient, id: string, documentId: string) {
  const { data } = await client.api.PUT('/api/v1/projects/{id}/documents/{documentId}', {
    params: { path: { id, documentId } }, body: {},
  })
  return data
}
```

- `POST` 新增或替换同一人的角色，返回 `200 { project_id, user_id, role }`。`DELETE /projects/{id}/members/{userId}` 移除显式成员。两者都应串行提交并重新读取成员。工作区可见项目仍可通过空间身份阅读，`viewer` 也不会抵消已有管理权。
- [上传时指定项目](uploads.md)会直接关联资料。把已有资料加入另一项目时，选中 `GET /documents` 中本人可写的资料，传 `documentId = item.id`。`PUT` 需项目和资料都可写，重复加入只保留一条关系，成功返回 `200 { project_id, document_id }`。该关系让项目读者能访问资料，包括可用的历史修订。先让用户确认共享范围。
- `DELETE /projects/{id}/documents/{documentId}` 只需项目可写，返回 `{ removed: true }`。这会解除关联，保留原资料及其他项目关联。资料所有者、仍能访问其他关联项目的人可能继续阅读。查看与编辑原文件时单独检查资料权限。

## 从个人摘录到协作笔记

项目读者可见笔记，能写项目的协作者可以修改或删除。个人阅读位置与标注保持个人范围。用户主动选择发布后，可以把[本人未删除的标注](reading.md)的 `id` 传给 `postNote` 的最后一个参数。也可以省略它先建立纯文本笔记。

```ts
export async function postNote(
  client: FeraeClient, id: string, key: string, title: string, body: string,
  annotation_id?: string,
) {
  const { data } = await client.api.POST('/api/v1/projects/{id}/notes', {
    params: { path: { id } }, headers: { 'Idempotency-Key': key },
    body: { title, body, annotation_id },
  })
  if (!data) throw new Error('请核对项目笔记列表')
  return data
}

export async function editNote(
  client: FeraeClient, note: { id: string, project_id: string, version: number }, body: string,
) {
  const { data } = await client.api.PATCH('/api/v1/projects/{id}/notes/{noteId}', {
    params: { path: { id: note.project_id, noteId: note.id } },
    body: { version: note.version, body },
  })
  if (!data) throw new Error('请重新读取协作笔记')
  return data
}

export async function startReview(client: FeraeClient, projectId: string, key: string) {
  const note = await postNote(client, projectId, key, '复核清单', '确认样本范围')
  return editNote(client, note, '确认样本范围、统计口径和引文修订')
}
```

1. 新建时按一次用户操作生成 `crypto.randomUUID()`，作为 `key` 保留到收到确定结果。标题 1–200 字符，正文最多 500,000 字符。`POST` 返回 `201`，保存 `id`、`project_id`、`user_id`、`version` 和返回正文。仅在创建结果未知时，用同一键和相同原请求重试 `postNote`。不要重跑含后续编辑的整段流程。`409 idempotency_conflict` 表示键已用于不同请求。
2. 附件一次只能选 `annotation_id` 或 `analysis_id` 之一。后者来自本人已成功的选区分析。来源资料需先加入目标项目，否则可能得到 `403 note_source_scope`。发布会保存摘录或分析快照，之后删除个人标注不能撤回已分享内容。正文会直接向项目读者显示，不要自动把敏感摘录复制到正文。
3. 刷新 `openProject`，笔记列表附带 `author_name`。`attachments[].unavailable` 表示当前用户无法取回来源，应隐藏旧摘录和定位。`stale` 表示修订或分析所依赖的索引发生变化，保留原始引用和修订提示，按[原文回跳](search.md)打开。
4. 修改带上开始编辑时的 `version`。若 `409 VERSION_CONFLICT`，保留本地草稿，重读列表按 `id` 找服务器版本。对照原文、草稿和最新内容，由用户合并后以新版本提交。找不到时停止覆盖，可让用户另存为新笔记。删除用 `DELETE /projects/{id}/notes/{noteId}?version=…`，收到 `200 { deleted: true }` 后刷新列表。协作笔记删除与个人标注的删除墓碑机制不同。

## 验证和异常恢复

用账号 A 创建私有项目，账号 B 应看不到。A 添加 B 为 `viewer` 后，B 可读笔记，写入会收到 `403 PROJECT_READ_ONLY`。把工作区普通成员 B 改为 `editor` 后测试编辑笔记，同时从 A 使用旧版本保存，确认收到冲突且两端草稿均未丢失。移除 B 后，B 重新加载该私有项目应收到 `404 PROJECT_NOT_FOUND`，并清除页面内容。若成员停用或跨空间，添加时可能返回 `404 MEMBER_NOT_FOUND`。普通编辑者管理成员会得到 `403 PROJECT_MANAGER_REQUIRED`。

需要销毁项目时，先让管理者核对关联内容。`DELETE /projects/{id}` 可能以 `409` 返回 `PROJECT_HAS_CHILDREN`、`PROJECT_HAS_CONVERSATIONS`、`PROJECT_HAS_ACTIVE_JOBS`、`PROJECT_HAS_ACTIVE_RUNS` 等。先处理子项目、研究会话、Agent 任务、作业或外部执行，等服务端确认终态。仅需从常用列表移除时可改用归档。成功响应为 `{ deleted: true }`，重新读取列表并清理项目缓存。

项目读权决定能否处理自己的私有作业。成员退出私有项目后，管理者也不能读取其提示或替其批准工作流。只有在管理者明确删除项目的事务中，服务才会清理发起人已经失去项目读权、没有活动执行或子任务且未被占用的授权等待、手动暂停和审批等待。若还有其他阻塞条件，清理一并回滚。只移除成员或归档项目时保留等待状态。项目对整个工作空间可见时，移除显式成员并不取消读权。

新建作业和 `POST /jobs/{id}/retry` 重新检查当时的项目、输入修订和委派权限。若提交期间资料移出作用域或权限被撤销，收到 `403` 或 `404` 时请先刷新可用资料和授权。外部运行需单独发起，切勿自动重复投递。

[接口目录](../api/operations.md) · [字段字典](../api/fields.md) · [请求示例](../api/requests.md) · [错误恢复](errors.md)
