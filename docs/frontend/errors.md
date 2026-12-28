# 错误处理、重试与排查

[前端指南](README.md) · [错误码索引](../api/error-codes.md) · [HTTP 契约](../openapi.json) · [事件恢复](events-and-streaming.md)

个人记忆还需处理设置和条目版本冲突、分享撤回、来源变化及任务终态。见[记忆错误处理](memory.md)。

## 先看错误来自哪里

- 主服务普通 HTTP 失败优先读状态码和 `error.code`，再给出本地化操作建议。例如 `409` 的正文可能是 `{"error":{"code":"VERSION_CONFLICT","message":"…"}}`。大小写属于协议。只用 `message` 做辅助说明，不解析它做判断。
- SDK 的 `ApiError` 继承 `DomainError`。读取 `status`、`code`，有 `Retry-After` 时 `ApiError.retryAfterMs` 已换算成毫秒。校验和浏览器设备调用也可能在发起 HTTP 之前失败。
- SDK 的 `WasmUnavailableError`（`WASM_UNAVAILABLE`）来自本地 WebAssembly。检查[页面与 Worker CSP](sdk.md#页面和-worker-的-csp)，不要重试凭据或发送文件至其他服务。
- `202` 是接收回执。已接收的作业、节点或消息可能在几分钟后进入 `failed`，读取对象的 `status`、`error_code`、`error` 和步骤。`partial` 需分别列出已完成和失败的输出。
- SSE 已返回 `200` 后仍可有 `error` 事件，按帧中的 `code` 处理。流中断不等于取消。模型和工具失败时，不能伪造回答、补写成功或把草稿展示为发布结果。
- `HEAD`、字节范围不满足、反向代理错误、TLS、浏览器预检及网络错误可能没有 JSON。`/health` 的 `503` 是 `{"status":"unavailable"}`。独立 Workbench 和 MCP 使用各自的协议，不能用主服务的解析器处理所有响应。

## 常见状态和下一步

| HTTP 与常见代码 | 常见原因 | 用户操作与重试条件 |
| --- | --- | --- |
| 400 `INVALID_REQUEST`、`invalid_request`、`INVALID_FIELD` | 类型、枚举、主机、格式或范围不符 | 用[请求示例](../api/requests.md)和当前部署 Schema 纠正，不原样重发 |
| 400 `CHALLENGE_EXPIRED`、`CHALLENGE_INVALID` | 认证步骤太久、切换了主机、凭据与挑战不匹配 | 检查 RP ID 与前端 origin，用户重新发起认证，重新申请选项 |
| 401 `AUTH_REQUIRED`、`SESSION_CHANGED` | 未登录、过期、账号变更或提交绑定了旧会话 | 中止旧请求和订阅，锁箱并清空私人内容。重新获取 `/auth/me`，必要时用户重新登录。旧写入不自动交给新账号 |
| 403 `ORIGIN_REJECTED`、`CSRF_REQUIRED` | 来源未获准、缺会话保护或代理改写请求头 | 检查可信来源、凭据模式、当前会话和代理。修复后只重试确认未执行的操作 |
| 403 `MANAGER_REQUIRED`、`PROJECT_READ_ONLY`、`DOCUMENT_READ_ONLY`、`PROJECT_MANAGER_REQUIRED` | 账号、项目和资料权限不一致 | 刷新能力和目标详情，隐藏不允许的动作。确有需要时由有权用户分享或调整角色，再重新确认操作 |
| 403 `scope_changed`、`source_unavailable`、`job_scope_changed` | 使用的来源被移除或当前范围已改变 | 停止展示旧内容与候选输出，重新选择当前可读的材料。不能仅靠重新登录解决 |
| 404 `PROJECT_NOT_FOUND`、`DOCUMENT_NOT_FOUND`、`REVISION_NOT_FOUND`、`job_not_found` | 资源不可见、已删除、ID 或宿主不匹配 | 从对应项目列表和原始修订重读。找不到时保留“已不可访问”的提示，勿猜测资源是否属于其他人 |
| 409 `VERSION_CONFLICT`、`version_conflict`、`draft_conflict` | 另一个页面已写入 | 保留本地输入，重读服务器最新版本，让用户合并或重选，再以新版本提交。位置冲突按[专用协议](reading.md)解决 |
| 409 `REVISION_CONFLICT`、`revision_conflict`、`workflow_changed` | 资料、任务组或待审动作已变更 | 重新获取修订、动作预览、输入和摘要。旧确认失效，用户再次决定后才能继续 |
| 409 `IDEMPOTENCY_CONFLICT`、`idempotency_conflict`、`request_key_conflict` | 同一请求键绑定了不同内容 | 找回原请求和回执。确认是一项新操作时才使用新键。不能换键盲重试 |
| 409 `authorization_required`、`provider_revision_changed` | 当前模型修订没有有效执行授权或配置已更新 | 先让用户核对模型，必要时本地解锁并授权。重新读取原任务固定的修订。切换修订时创建新操作 |
| 409 `insufficient_evidence`、`thread_busy` | 缺少可引用原文或该会话正在回答 | 前者查解析、索引、可见资料与查询。后者读消息并等待终态，避免重复计费 |
| 409 `CHUNK_BUSY`、`CHUNK_CONFLICT`，410 `UPLOAD_EXPIRED` | 分片处理中、内容冲突或上传已过期 | 查服务端已确认分片。在处理中等待，同一块不改内容。过期后核对是否已发布，再创建新的上传 |
| 413 `document_too_large`、`SOURCE_TOO_LARGE` 或代理 413 | 请求、原件、解析器或代理超限 | 查 `uploads` 的文件和分片上限及代理配置。整体上传超过单请求限制时可用分片，单文件总上限仍然有效 |
| 415、422 `CHUNK_HASH_MISMATCH`、`office_conversion_failed`、`latex_compile_failed` | 内容类型、文件摘要或格式处理失败 | 核对原件与 MIME，重新选取同一文件校验摘要，修正源码或转换依赖。原件可读时仍提供原件 |
| 429 `RATE_LIMITED`、`UPLOAD_LIMIT`、`UPLOAD_BUSY`、`too_many_requests` | 实例限流、传输通道已满或会话过多 | 遵守 `Retry-After`。减少并发、合并轮询、恢复未完成会话。旧版可能仅返回通用代码，仍按 429 处理 |
| 500 `INTERNAL_ERROR` | 服务未能完成操作 | 保存时间、服务版本、操作名及脱敏标识，先查是否已写入。安全的读取可有限退避 |
| 502 `model_auth_failed`、`model_rate_limit`、`model_request_failed` | 上游拒绝密钥、限制调用或异常 | 分别检查上游授权、用量和可用性。更换密钥要重新确认模型修订和许可。不要自动重放付费操作 |
| 503 `compiler_unavailable`、`pdf_service_busy`、`server_stopping`，504 `processing_timeout`、`call_timeout` | 依赖未启用、繁忙、停止中或超时 | 核实部署能力和任务状态。安全读请求按间隔重试。外部送达不明时核对回执 |
| 507 `UPLOAD_STORAGE_BUDGET`、`UPLOAD_STORAGE_FULL` | 临时上传预算或实际存储不足 | 暂停新传输，取消用户确认可放弃的会话，联系运维。空间可用后先检查既有上传 |

## 用 SDK 分派界面动作

```ts
import { ApiError, DomainError } from '@ferae/client'

export function recovery(error: unknown, readOnly: boolean) {
  if (error instanceof DOMException && error.name === 'AbortError') return 'stopped'
  if (error instanceof DOMException && error.name === 'NotAllowedError') return 'device-confirmation'
  if (!(error instanceof DomainError)) return 'check-network-or-input'
  if (error.status === 401) return 'restore-account'
  if (error.status === 403 || error.status === 404) return 'recheck-scope'
  if (error.code === 'authorization_required') return 'ask-permission'
  if (error.code === 'model_auth_failed') return 'review-provider'
  if (error.code === 'insufficient_evidence') return 'review-sources'
  if (error.status === 409) return 'reload-and-compare'
  if (error.status === 413 || error.status === 507) return 'check-limits'
  if (readOnly && [429, 502, 503, 504].includes(error.status)) {
    return { retryAfterMs: error instanceof ApiError ? error.retryAfterMs : null }
  }
  return 'inspect-operation'
}
```

读请求也要限制重试次数，用户已离开页面时立即停止。例如 0.5 秒、1 秒、2 秒并加入少量随机延迟。若服务端提供更长的等待时间应遵守它。对支持幂等的提交，仅在同一账号、同一操作、同一输入且确认需要重试时使用原键。未经确认的审批、授权、发布、模型调用和删除不能由通用重试器接管。

## 无响应时如何定位

1. 浏览器开发工具查看请求是否发出。`TypeError` 可能发生在 DNS、TLS、CORS、混合内容、地址格式或断网。先用匿名 `/health` 与 `/api/v1/system/capabilities` 对照，终端成功无法证明浏览器获准跨源访问。
2. 登录问题检查浏览器可信上下文、站点、RP ID、设备验证和反向代理。`NotAllowedError` 包含用户取消等情况，等待下一次用户操作。`SESSION_CHANGED` 需要结束旧界面，不能不停刷新页面。
3. 任务长时间不动时重读快照及阶段，检查审批、执行许可、依赖和队列。下载中断时对同一修订或封存版本恢复字节范围，核对 ETag。`416` 应检查服务端实际文件长度。
4. 记录发生时间及时区、版本、方法、模板路径、状态码、业务码、是否可复现和脱敏的阶段。禁止附上 Cookie、CSRF、WebAuthn 挑战、模型密钥、解锁材料、未脱敏 HTTP 跟踪文件或用户原文。
