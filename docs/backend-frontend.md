# 使用原生浏览器接口提交运行和恢复事件

[前端指南](frontend/README.md) · [科研任务](frontend/research.md) · [流式事件](frontend/events-and-streaming.md) · [CLI 示例](../examples/standalone.md)

这份示例面向已有同源会话的客户端，使用原生 fetch 和 EventSource。需要跨源、账号切换保护或自定义请求头时，优先使用 [SDK](frontend/sdk.md)。取消操作返回通用 Job，未绑定的资料、项目、提供方或结果可能为 null。

## 验证

维护者在仓库根目录安装依赖后，使用 `node scripts/check-backend-contracts.mjs` 编译下方 TypeScript 并检查两种宿主操作及取消回执。`npm run api:check:history` 比较完整历史中的公开契约。`npm run test:integration -- --browser` 使用独立测试库、真实 Chromium 和已构建服务验证相同示例的 SSE 重连、换会话、撤权和历史制图交接。依赖见[维护指南](../CONTRIBUTING.md)。

## 上传与源码保存

在后端增量中，普通上传在提交修订前再检查账号、项目写入权限或资料所有权。对已有资料上传时，如果从开始传输至提交期间头修订发生变化，`POST /api/v1/documents/{id}/revisions` 返回 `409 REVISION_CONFLICT`。保存 Markdown 或 LaTeX 源码时，`PUT /api/v1/documents/{id}/source` 仍用编辑开始时的 `revision_id` 判断 `409 revision_conflict`。两个入口都应保留本地修改，取得新修订并提示用户合并。

解析排队与保存文件是两件事。上传收到 `201` 后保存 `revision_id`。若另一位编辑者已经排入解析，`job_id` 可能为 `null`，源码保存的成功响应则可以省略该字段。不要订阅别人的任务，也无需重新上传。通过 `GET /api/v1/documents/{id}` 找到 `revisions[].id` 等于该 `revision_id` 的记录，读取它的 `parse_status`。若提示 `failed`，有权的用户可以重新发起解析。若在提交期间连接中断，先从资料及版本列表核对保存结果。

## 浏览器示例

从部署的 [OpenAPI](openapi.json) 生成 `generated-api.d.ts`，放在同一个前端目录。也可以直接从 `@ferae/client` 导入同名类型。用户要先完成[登录](frontend/authentication.md)，并在项目有写权限、已选可见 CSV 版本、已获准使用 `plot_csv`。首次动作创建新的幂等键。示例中的 `onClosed` 负责刷新当前访问权限和快照。页面退出或账号变化时调用返回的清理函数。

```ts
import type { operations } from './generated-api';

type Submit = operations['post_runs']['requestBody']['content']['application/json'];
type Run = operations['post_runs']['responses'][202]['content']['application/json'];

export async function submitRun(input: Submit, key: string): Promise<Run> {
  const response = await fetch('/api/v1/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    const code = problem?.error?.code ?? 'http_' + response.status;
    throw Object.assign(new Error(code), { code, status: response.status });
  }
  return response.json();
}

export function observe(runId: string, cursor: string, render: (run: Run) => void,
                        onClosed: (reason: string) => void) {
  const path = '/api/v1/runs/' + encodeURIComponent(runId);
  const stream = new EventSource(path + '/events?cursor=' + encodeURIComponent(cursor));
  stream.addEventListener('run', (event) => {
    const run: Run = JSON.parse(event.data);
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) stream.close();
    render(run);
  });
  stream.addEventListener('complete', () => stream.close());
  stream.addEventListener('error', (event) => {
    if (event instanceof MessageEvent) {
      stream.close();
      onClosed(JSON.parse(event.data).code);
    } else if (stream.readyState === EventSource.CLOSED) {
      onClosed('stream_closed');
    }
  });
  return () => stream.close();
}

export async function plot(project: string, csvVersion: string, actionKey: string) {
  return submitRun({
    project_id: project, input_version_ids: [csvVersion], kind: 'svg',
    tool: 'plot_csv', version: '1', environment: 'local',
  }, actionKey);
}
```

用 `const key = crypto.randomUUID()` 开始一次动作。调用 `const run = await plot(projectId, csvVersionId, key)` 后先显示返回的快照，再用 `observe(run.id, run.event_cursor, render, onClosed)` 订阅。每次更新记住运行 ID 和最新的 `event_cursor`，保留至多 19 位的十进制字符串，勿转成数字。离开组件时调用返回的关闭函数。不要把客户端凭证写到 URL。

## 按动作查接口

以下路径统一加 `/api/v1`。项目 ID 使用 Ferae 创建项目时的返回值。`input_version_ids` 只接受同项目已封存的版本。手动上传可省略输入，运行至少要有一个输入，两者最多 64 个。

| 动作 | 调用与前端处理 |
| --- | --- |
| 续传文件 | `POST /artifact-uploads` 传 Idempotency-Key 及 project_id、kind、byte_size、sha256。响应 `id` 即版本 ID。`GET /artifact-uploads/{id}` 可查进度。已有 `sealed_at` 时直接使用该版本。否则按 `chunk_bytes` 分块，从 0 编号，跳过 `received_chunks`，对缺块 `PUT /artifact-uploads/{id}/chunks/{index}`，带 `X-Chunk-SHA256`，最后 `POST /artifact-uploads/{id}/complete` |
| 手动编辑 | `GET /artifacts/{artifact_id}` 返回头版本。更新时同时传 `artifact_id` 和 `expected_version_id`，后者填编辑开始时的版本 `id`。`GET /projects/{project_id}/artifacts` 只列最近封存的 200 个头版本，对应字段为 `items[].id` 和 `items[].head_id` |
| 手改后重跑 | 第二次调用用新键和新的 CSV 版本 ID。要更新同一图，再传上次图的 result.artifact_id 与 expected_version_id 等于上次图的 result.version_id |
| 恢复运行 | `GET /projects/{project_id}/runs` 每页最多 100 条，用 `?before=上一页末项的运行ID` 翻页。刷新页面后先用 `GET /runs/{id}` 显示快照，再用其游标订阅。非终态且游标相同时流会等待更新。过期游标补最新快照，终态总会重发。自动重连的 Last-Event-ID 优先于查询参数 |
| 下载固定版本 | `GET /artifact-versions/{version_id}` 查来源和 SHA-256，末尾追加 `/content` 下载。引用使用 result.version_id，避免旧笔记指向变化的头版本 |
| 取消 | 创建者 `POST /jobs/{id}/cancel`，以返回的 Job 状态为准，已完成的结果保持成功。共享快照没有创建者字段，恢复历史运行时可按需用 `GET /jobs/{id}` 确认自己能访问该私有作业 |
| 删除项目 | `DELETE /projects/{id}` 优先检查子项目和会话。活动外部运行或未确认的停止请求返回 `409 PROJECT_HAS_ACTIVE_RUNS`。提示用户等候或归档，勿自动重试删除。删除成功会一并移除项目历史运行和产物 |
| 等待暂存空间 | 后端新增 `status=queued`、`stage=waiting_capacity`。保留运行 ID 和游标继续观察，可取消。不要重复提交。只有单份结果超过硬上限时才会报 `artifact_too_large` |
| 项目交接 | `GET`、`PUT /projects/{projectId}/handoff`，新会话 `GET /threads/{id}/handoff`。PUT 只传 `version`、`decisions`、`todos`、`selected`、`suggestions` 五个字段。请勿直接回传 GET 的整个对象 |

交接中的 `version` 沿用读取时的数字，首次为 0。`decisions` 和 `todos` 是字符串，`suggestions` 是未确认建议的字符串数组。`selected` 的每项只传 `{artifact_id, version_id}`，每份产物选一个项目内已封存版本。多传 `run_id` 会收到 `400 invalid_handoff`。按版本读取来源即可取得 `run_id`，手工保存的版本为 `null`。

### 冲突与重试

更新已有产物时，提交运行、创建上传草稿或封存上传都可能因目标头版本与 `expected_version_id` 不符而返回 `409 version_conflict`。仅输入产物有了新版时，运行仍可使用已绑定的旧输入。已受理的运行若在发布时冲突，快照变为 `failed`、`error_code=version_conflict`，执行器草稿会被清理。保留本地修改，重新读取头版本，合并后用新键提交。`tool_unavailable` 表示工具版本或环境不可用，执行中停用也可能导致发布失败。旧版仍可下载。`execution_ms`、`model_tokens` 等为空时显示未知。

仍有项目写权限时，同键重发会找回原运行，包括已失败的运行。不同输入复用原键会收到 `409 idempotency_conflict`。`429 queue_full` 时暂停提交。`status=unknown` 或 `status=queued` 且 `stage=waiting_external` 时继续观察原 ID。外部运行调用 `POST /jobs/{id}/retry` 会收到 `409 new_run_required`。先核实外部任务是否已执行，用户确认重跑后再用新键提交。

### 权限与事件流

提交者失去写权限导致运行失败时，有权观察的人看到 `failed` 和 `error_code=access_changed`。后端按原绑定请求停止已派发的任务。失败和取消都不能证明远端进程已退出。私有作业的 `404 job_not_found` 只停用取消操作，工具目录的 `403 PROJECT_READ_ONLY` 只停用提交入口。以共享运行接口判断能否继续阅读。项目向整个工作区开放时，移除编辑者后该用户仍可能有读权限。

原生 EventSource 无法读取握手失败的 HTTP 状态和响应体。处于 CONNECTING 时等待自动重连，永久关闭时重新 `GET /runs/{id}`。`401` 需重新登录，`404` 表示运行不存在或当前不可见，此时清除受限缓存。流内收到带数据的 `error` 事件时读取 `data.code`。遇到 `access_changed` 立即清除该运行的受限内容和订阅，遇到 `stream_failed` 保留 ID 和游标稍后恢复。

### 上传和下载

`429 upload_busy` 时保留请求键等候空间，`413 artifact_too_large` 需缩小文件或调整部署上限。分块和整份文件的 SHA-256 都用 64 位小写十六进制。分块收到 `429 UPLOAD_BUSY` 时按 Retry-After 重试，`422 CHUNK_HASH_MISMATCH` 时核对后重传该块。完成时遇到 `409 upload_incomplete` 先复查权限和已收分块。上传分块时若收到 `409 version_conflict`，先查询原上传。并发封存也会触发此错误，已有 `sealed_at` 时直接使用该版本。已收分块不能原地改写。遇到 `409 chunk_conflict` 或 `422 upload_hash_mismatch`，先核对本地文件。确认不再需要该草稿时，执行 `DELETE /artifact-uploads/{id}` 释放空间，再用正确指纹和新键上传。

生成类型将 `application/octet-stream` 标为 string。上传时用 fetch 发送原始字节并设置 `Content-Type: application/octet-stream`，下载读 `response.body`、Blob 或 ArrayBuffer。HEAD 也可直接用 fetch，当前生成客户端未列出该操作。下载开始前的 HTTP 错误按 JSON 的 `error.code` 处理，范围错误 `416` 为空响应，应检查 Content-Range。传输中断时丢弃未经完整校验的结果。
