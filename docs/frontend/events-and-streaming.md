# 任务中心、SSE 和断线恢复

[接入指南](README.md) · [事件 Schema](../api/events.json) · [异常处理](errors.md) · [浏览器完整示例](../../examples/browser/public/flows.js)

[个人记忆的后台任务](memory.md)独立使用 `/api/v1/memory/jobs/{id}/events`。通过 `client.memory.jobEvents` 读取 `memory_job` 快照，`client.memory.job` 重新查询，`client.memory.cancelJob` 取消。不要传给普通研究作业接口。

下表的路径省略各自宿主的 `/api/v1`。先判断用户在观察的是后台作业、项目运行、协作节点、单次问答，还是独立环境中的实验。选择对应资源的状态接口和事件通道。仅凭连接结束、HTTP 200 或进度达到 100% 都不能判断成功。

| 对象 | 从哪取得 ID，如何恢复 | 实时通道与结果 |
| --- | --- | --- |
| 解析、编译、索引、分析、研究作业 | 上传回执的 `job_id` 或 `POST /jobs` 等返回的 `id`。用 `GET /jobs?status=…&offset=0&limit=…` 和 `GET /jobs/{id}` | `GET /jobs/{id}/events` 发送 `job` 最新快照。检查 `result`、目标修订及业务输出。`/jobs/{id}/outcomes` 查看最近至多 100 次结果 |
| 工作流 | 启动图或模板取得 Job ID。`GET /jobs/{id}/visual-workflow` 查看可视化运行和当前待审动作 | 同一 `job` 通道。`/jobs/{id}/steps` 对研究任务和工作流返回步骤、尝试、工具、输入、证据与用量 |
| 项目 Run | `POST /runs` 的 `id`，按 `/projects/{id}/runs` 找回，`GET /runs/{id}` 复查 | `GET /runs/{id}/events` 发送 `run` 快照。检查 `stage` 和 `result.version_id`，按版本读回封存输出 |
| Agent 协作 | `POST /projects/{projectId}/agent-groups` 的组 ID，`GET /agent-groups/{id}` 读组和任务 | `GET /agent-groups/{id}/events` 按序发送 `agent` 事件。需要旧日志时 `GET /agent-groups/{id}/history?cursor=…`。按 `tasks[].run_id` 查询节点步骤 |
| 单次问答 | `POST /conversations/stream` 直接得到 SSE 响应，完成时得到回答 ID | `progress` 仅报告阶段。`complete` 含校验后的回答与引用。中断后从 `GET /conversations` 查询历史。无游标、无重放 |
| 多轮会话 | `POST /threads/{id}/messages` 得到消息 ID，`GET /threads/{id}` 轮询该消息 | 按 `sequence` 排序，维护 `request_key` 和草稿版本。详见[问答](conversations.md) |
| 个人 Linux 实验 | 在项目环境的 `/execution/environments/{id}/tasks` 创建，保存项目、环境及任务 ID | 轮询对应任务，按任务文件名请求产物，发布是独立写入。详见[执行环境](extensions.md) |
| 独立 Workbench | 使用该宿主的空间和 Task ID。`GET /workspaces/{space}/tasks/{id}` | 同一路径后接 `/events`。使用该宿主的 Bearer 和整数序号。见本页末尾 |

## 作业状态与审批

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: 取得执行权
    queued --> waiting_authorization: 需要模型许可
    running --> waiting_authorization: 缺少可用许可
    running --> queued: 等待子任务、审批或恢复调度
    queued --> cancelled
    running --> cancelled
    waiting_authorization --> cancelled
    running --> succeeded
    running --> failed
    queued --> failed
    failed --> queued: 明确重试且获准
    cancelled --> queued: 明确重试且获准
    waiting_authorization --> queued: 授权后恢复
```

这是客户端应识别的主要路径。快照可能跳过中间环节。`queued` 下要继续看 `progress.stage`，工作流的 `waiting_approval` 或 `paused` 要停下来显示动作，重新拉取当前预览。`waiting_authorization` 需要用户确认模型许可，两种等待不能互相替代。`succeeded`、`failed` 和 `cancelled` 是本次尝试的终态。失败或取消后有些本地作业可在同一 ID 下再次执行。

- 项目 Run 额外检查 `unknown`。它表示外部执行结果未确定。持续查阅同一次回执和服务器提供的核对方式，不提交第二次收费操作。`queue_ms`、`execution_ms`、`publication_ms` 是分阶段耗时，未知值不能显示为零。
- 任务组可在节点等待确认时仍为活动状态。处理 `plan_review`、`waiting_approval` 时重新读取计划或任务并核对版本。组终态包括 `partial`，需要分别展示可用和失败的输出。完整节点状态图、暂停、恢复和不确定执行见 [Agent 工作台](agents.md#状态事件与恢复)。
- 已终止的工作流不能靠重新点击旧审批继续。检查实际动作和当前输入版本，按[重跑规则](workflows.md)创建新的操作，不能复用已失效的授权。

## 从一次上传跟踪到解析终态

以下是可直接放进浏览器工程的 TypeScript。输入来自[上传回执](uploads.md)，可在刷新后从同一账号保存的作业 ID 恢复。`render` 成功返回后才收到下一帧。不会在网络波动时重新提交原始文件。

```ts
import { ApiError, type FeraeClient, type Job } from '@ferae/client'

const stopHere = (job: Job) =>
  !['queued', 'running'].includes(job.status) ||
  ['waiting_approval', 'paused', 'unknown'].includes(String(job.progress?.stage))

export async function observeJob(
  client: FeraeClient, jobId: string,
  render: (value: Job) => void, signal: AbortSignal,
) {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted()
    try {
      const { data } = await client.api.GET('/api/v1/jobs/{id}', {
        params: { path: { id: jobId } }, signal, cache: 'no-store',
      })
      if (!data) throw new Error('未找到作业快照')
      render(data)
      if (stopHere(data)) return data
      let cursor = data.event_cursor
      for await (const job of client.jobEvents(data.id, { cursor, signal })) {
        if (job.event_cursor !== cursor || stopHere(job)) render(job)
        cursor = job.event_cursor
        if (stopHere(job)) return job
      }
      throw new Error('事件流已结束，请重新读取作业')
    } catch (error) {
      signal.throwIfAborted()
      const transient = error instanceof TypeError ||
        (error instanceof ApiError && [429, 502, 503, 504].includes(error.status))
      if (!transient || retry >= 3) throw error
      const backoff = 500 * 2 ** retry + Math.random() * 200
      const wait = error instanceof ApiError ? error.retryAfterMs ?? backoff : backoff
      await new Promise<void>(resolve => setTimeout(resolve, wait))
    }
  }
}

export async function parsed(
  client: FeraeClient, file: { id: string, revision_id: string, job_id?: string | null },
  signal: AbortSignal, render: (value: Job) => void,
) {
  if (file.job_id) {
    const job = await observeJob(client, file.job_id, render, signal)
    if (job.status !== 'succeeded') return { job }
  }
  const { data } = await client.api.GET('/api/v1/documents/{id}', {
    params: { path: { id: file.id } }, signal, cache: 'no-store',
  })
  return { revision: data?.revisions.find(item => item.id === file.revision_id) }
}
```

检查 `revision.parse_status === 'ready'` 后再加载该版的块。未返回目标修订时不要回退到当前版。普通解析作业也可直接用 `client.waitForJob(id, { signal })`，该函数会在失败、取消或需要授权时返回快照，调用方必须检查状态。带等待审批阶段的工作流用 `project.workflows.status` 和 `subscribe`，参见示例中的 `observeWorkflow`。

## 读懂事件、保留游标

```text
id: 24
event: job
data: {"id":"e84d40a7-013e-4d55-8bbc-afcb6cc181b2","event_cursor":"24","status":"succeeded"}

event: complete
data: {"id":"e84d40a7-013e-4d55-8bbc-afcb6cc181b2","status":"succeeded"}

```

上面省略了 `job` 的其他字段，仅展示帧格式。主服务使用 UTF-8 的 `text/event-stream`。空行分隔帧，可能有注释、心跳、多行、分块和跨读取的字符。不要按一次 `read()` 或单个换行直接解析 JSON。浏览器可用 SDK 绑定会话的 `fetch`，需要手工处理帧时用 `client.events(path, { cursor, signal })`。原生 `EventSource` 无法设置自定义 CSRF 头或发起 POST。

1. 作业和项目运行以快照为准。SSE 的 `id` 对应 `event_cursor`，保持十进制字符串，不转 JS Number、不加一。重连用 `Last-Event-ID` 或 `?cursor=…`，前者优先。相同游标可能收不到新快照，**终态会重发**并带 `complete`。按对象和游标去重，监听结果不能重复触发发布或计费。
2. Agent 通道按游标之后的事件有序发送，服务端按 200 条分批。若页面需要完整旧日志，从已处理的事件游标读取历史，再从最后成功合并的 `cursor` 开始 `project.agents.watch`。只关注现状时从组快照的 `event_cursor` 开始。事件不等同于整个组，审批前重取 `show`。
3. 在实际应用快照、存储日志后才推进对应游标。客户端更新界面时只保留同一账号和任务的一个活跃订阅，丢弃旧连接迟到的结果。`complete` 可能表示失败或取消，最后一次快照是判断依据。
4. 中途 `event: error` 可能在 HTTP 200 后到达。普通任务和问答含 `code` 与 `message`，Agent 仅保证 `code`。SDK 转成异常。`session_expired`、`access_changed` 等需要停止订阅并重查身份或权限。过慢的连接可能关闭，应从最新可读状态恢复。
5. 仅问答 `POST` 的 `complete` 带业务结果。`retrieving → generating → validating` 表示阶段，不能假设逐字输出。中断时读历史，不自动重发。MCP 是独立的无状态 Streamable HTTP 接口，不能作为此处的事件订阅。

## 取消、失败、撤权与下载

| 用户意图 | 应执行的动作 | 检查 |
| --- | --- | --- |
| 离开页面或停止监听 | 终止 `AbortController`，销毁监听器 | 不修改服务器任务。回来后读取快照 |
| 取消本人作业 | `client.cancelJob(job.id)` 即 `POST /jobs/{id}/cancel` | 读取回执，必要时继续观察。实际已成功就展示成功。外部停止回执与资源释放可能更晚 |
| 取消自己发起的项目 Run | `client.project(projectId).cancel(run.id)`，通过作业取消端点 | 重读 `GET /runs/{id}`。外部任务不能经 `/jobs/{id}/retry` 重放 |
| 取消某节点或任务组 | `POST /agent-groups/{id}/actions`，使用刚复核的 `revision` 及适用的 `task_key` | 拉取组状态与依赖节点，查看是否仍有运行、阻塞或未知项 |
| 重试失败、取消或等待授权的本地作业 | 排除权限、上游和资源问题后显式 `POST /jobs/{id}/retry` | 已绑定的输入和模型修订继续使用。`workflow_child` 要回父流程，`new_run_required` 需新建运行，`job_not_retryable` 重查状态 |
| 运行中插件停用或授权撤销 | 停用相关操作入口，重取可见插件、当前任务和执行回执，标明失败或待核对 | 不使用另一个插件替换当前执行，不发布本地缓存的候选输出。重新启用后由用户重新核对版本与授权 |
| 查看输出 | 查询所属资源声明的结果、分析、步骤或版本。`GET /artifact-versions/{id}` 后下载 `/content` | 检查项目、版本、封存时间及摘要。`artifact` 和 `observeAgent` 的[示例实现](../../examples/browser/public/flows.js)包含校验与下载 |

**独立 Workbench** 使用普通 SSE 消息和事件 `seq`，`Last-Event-ID` 优先于 `?after=`。按整数序号保存已处理位置。任务离开 `queued/running` 时流会关闭，`waiting` 仍需要用户审阅。`interrupted` 需要核对外部效果。执行审批或恢复后重新连接。[独立宿主教程](extensions.md#独立-workbench)提供单独的 SDK 调用。
