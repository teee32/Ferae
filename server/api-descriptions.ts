import type { JsonSchema } from './api-schema.js';

// Path names are stable wire identifiers. Explain the resource selected by
// each placeholder instead of implying that every identifier is a UUID.
const pathNames: Record<string, string> = {
  kind: '记忆回执类别，取 conversation、message、checkpoint 或 agent_job。', targetId: '回答、消息、检查点或 Agent 节点的 run_id。',
  userId: '工作空间用户 ID', noteId: '项目笔记 ID', documentId: '资料 ID',
  boundaryId: '编辑保护边界 ID', version: '来源版本标识', session: '当前操作的会话标识',
  itemId: '批量导入项 ID', index: '从 0 开始的分片序号', page: '从 1 开始的 PDF 页码',
  stepId: '工作流步骤 ID', projectId: '授权范围内的项目 ID', entryId: '知识条目 ID',
  client: '外部客户端 ID，不能传访问令牌', proposalId: '待审提案 ID', messageId: '会话消息 ID',
  project: '授权范围内的项目 ID', action: '执行环境操作名，取值见本操作说明',
  task: '固定的执行任务 ID', name: '该任务返回的可下载产物名', server: '已授权的 MCP 服务标识',
};
const parameterNames: Record<string, string> = {
  'x-csrf-token': '登录后从 GET /api/v1/auth/me 取得。用于绑定当前会话，无 Origin 的会话写请求必须发送。',
  'idempotency-key': '一次逻辑操作的唯一键。重发相同输入时沿用，用户发起新操作时更换。',
  'x-chunk-sha256': '当前分片原始字节的 SHA-256，小写十六进制。',
  'last-event-id': '最后处理成功的事件 ID。仅对同一个流恢复，按字符串原样传递。',
  'range': '单段字节范围，例如 bytes=0-1023，终点包含在内。',
  'if-range': '先前响应的校验标识。版本不匹配时重新获取整个资源。',
  'if-none-match': '缓存响应的 ETag。匹配时返回 304。',
  status: '仅返回具有指定状态的记录。', version: '最近一次读取的版本号，用于写入时的并发检查。',
  project_id: '项目 ID。服务端根据当前成员权限限制范围。', document_id: '资料 ID，区别于其修订 ID。',
  include_memory: '仅在本人查看任务组详情时返回各节点请求的记忆范围和版本。实际使用另查回执。',
  include_archived: '是否纳入归档项。', include_deleted: '是否返回删除标记。', include_completed: '是否包含已完成项。',
  q: '查询文本，使用 URL 查询参数编码。', year_from: '出版年份下界（含）。', year_to: '出版年份上界（含）。',
  format: '限定资料格式。', limit: '请求的最大条数。仍须检查响应是否还有下一页。', offset: '从 0 开始跳过的条目数。',
  revision_id: '资料的不可变修订 ID。定位历史原文时应显式传入。', before: '上一页返回的边界标识，用于读取更早记录。',
  after: '同一查询上一页返回的 next_after，原样传递。',
  cursor: '上一次成功处理的游标，不做数值运算。', block_id: '当前修订中的原文块 ID。', view: '结构投影，outline 只取大纲。',
  query_mode: '关键词检索或面向问题的检索。', mode: '本操作采用的处理或检索方式。',
  provider_id: '当前账号有权使用的提供商配置 ID。', author: '作者筛选条件。', tag: '资料标签筛选条件。',
  path: '所选资源内的相对路径。', scope: '仅查询所选范围内有权查看的数据。', history: '历史记录筛选方式。',
  id: '在当前上下文中要定位的记录标识。', access: '访问范围筛选条件。', job_id: '持久任务 ID。',
  before_sequence: '排他性的序列号上界，用于向前翻页。', ecosystem: '插件生态标识。', entry: '目录中的条目标识。',
  sha256: '内容 SHA-256 摘要，小写十六进制。',
};

export function pathParameter(url: string, name: string): JsonSchema {
  const resource = url.split('/:' + name)[0]!.split('/').at(-1);
  const description = name === 'id' ? `路径中 ${resource} 资源的标识。使用该资源响应中的 id。` : pathNames[name];
  if (!description) throw new Error('Missing API path parameter description for ' + name);
  return { type: 'string', description };
}

export function describeParameters(schema: JsonSchema): JsonSchema {
  const properties = schema.properties as Record<string, JsonSchema> | undefined;
  if (!properties) return schema;
  return { ...schema, properties: Object.fromEntries(Object.entries(properties).map(([name, definition]) => {
    const description = definition.description ?? parameterNames[name.toLowerCase()];
    if (!description) throw new Error('Missing API parameter description for ' + name);
    return [name, { ...definition, description }];
  })) };
}

// Examples are illustrative only. IDs refer to prior responses and are not
// seeded server state. Never include tokens, assertions or grant material.
const project = 'd8435d11-9387-4cae-a483-09836e45e0ea';
const revision = '288dc992-1ae8-47a1-82b5-15b2e0787b0e';
const question = { project_id: project, question: '文中如何定义样本范围？', retrieval_mode: 'fulltext' };
const choice = { id: '4ea8d779-d78e-401e-82b9-f432bf1188c6', version: 3 };
const persona = 'd1936493-5389-4351-a9ff-2fcf3c8ae3a1';
const locator = { type: 'markdown', path: 'sample.md', start: 0, end: 4 };
export const bodyExamples: Record<string, JsonSchema> = {
  'POST /auth/login/options': {},
  'POST /projects': { title: '样本范围复核', visibility: 'private' },
  'PATCH /projects/:id': { version: 1, title: '样本范围与研究方法' },
  'POST /projects/:id/notes': { title: '待核对', body: '回看方法一节的排除条件。' },
  'PUT /documents/:id/position': { revision_id: revision, locator, progress: 0.25, version: 0 },
  'POST /documents/:id/annotations': { revision_id: revision, locator, quote: '研究范围', note: '核对关键词' },
  'POST /jobs': { kind: 'parse', document_id: '68a17b20-222a-4479-b682-9e00d1e0b5f2', revision_id: revision },
  'POST /conversations': question, 'POST /conversations/stream': question,
  'POST /threads': { project_id: project, title: '证据复核' },
  'PATCH /memory/settings': { expected_version: 0, enabled: true, provider_revision_ids: [] },
  'POST /memory/agents': { name: '文献复核助手', role: '研究助理', template_key: 'review' },
  'PATCH /memory/agents/:id': { expected_version: 1, name: '方法复核助手' },
  'POST /memory/search': { project_id: project, status: 'pending', offset: 0, limit: 20 },
  'POST /memory/stats': { project_id: project, category: 'preference' },
  'POST /memory/items': { project_id: project, content: '我喜欢先看编号列表，再读方法原文。', slot: 'format',
    category: 'preference', policy: 'auto', confirmed: false },
  'PATCH /memory/items/:id': { expected_version: 1, content: '我喜欢先读方法原文，再看编号列表。' },
  'POST /memory/items/:id/review': { action: 'confirm', expected_version: 2, replace: choice },
  'POST /memory/items/:id/share': { action: 'share', expected_version: 3, expected_sharing_version: 0, provider_revision_ids: [] },
  'POST /memory/recall': { project_id: project, q: '如何呈现研究方法？', items: [choice] },
  'DELETE /memory/items/:id': { expected_version: 3 },
  'POST /memory/jobs': { kind: 'organize' },
  'POST /memory/jobs/:id/cancel': {},
  'POST /memory/tools': { agent_id: persona, tool: 'recall', project_id: project, q: '样本复核方法' },
  'POST /memory/export': { project_id: project, agent_id: persona },
  'POST /projects/:projectId/agent-groups': {
    goal: '复核样本范围', tasks: [
      { key: 'stats', kind: 'tool', goal: '统计每一列', tool: 'csv.stats',
        input_version_ids: ['9c2e60d1-031c-46fa-a059-9d7c35e2137c'] },
      { key: 'report', kind: 'summary', goal: '整理统计结果', output_kind: 'markdown',
        depends_on: ['stats'], share_from: ['stats'] },
    ],
  },
};

// These are descriptions of the wire values, not validation or defaults.
// Copy each property because primitive schema objects are shared by reference.
const components: Record<string, [string, Record<string, string>]> = {
  DomainManifest: ['领域扩展清单。加载前分别核对宿主 API 版本、输入输出及所需能力。', {
    schema_version: '清单格式版本。', api_versions: '扩展支持的宿主 API 主版本。', inputs: '允许的输入类型。',
    outputs: '可能生成的产物类型。', tools: '工具依赖及是否必需。', capabilities: '能力依赖及是否必需。', frontend: '可选的客户端入口。',
  }],
  User: ['当前工作空间的用户。', { role: '工作空间角色。项目写权限、个人资料和解密权限分别判定。' }],
  Project: ['可授权给成员的项目。', {
    parent_id: '父项目 ID，顶层时为空。', goal: '研究目标。', visibility: 'private 限指定主体，workspace 依工作空间权限开放。',
  }],
  Document: ['资料条目。一个条目可有多次不可变修订。', {
    format: '资料类别。下载时以本次修订的 Content-Type 和文件名为准。', current_revision_id: '条目当前所指的修订，尚未绑定时为空。',
    filename: '原始文件名，仅作展示与下载提示。', mime: '文件的媒体类型。', byte_size: '字节数的十进制字符串，避免大整数精度损失。',
    parse_status: '修订的解析状态，任务详情另查 Job。',
  }],
  Annotation: ['个人书签、高亮或批注。删除后保留带版本的标记。', {
    kind: 'bookmark 书签、highlight 高亮、note 批注。', note: '用户写入的批注内容。', color: '客户端颜色标识。',
    analysis_snapshot: '附加的生成分析快照，不能当作原文。', stale: '关联内容已过时，应回到原修订核对。',
    deleted_at: '删除时间，未删除时为空。同步时按同一 ID 和版本合并。',
  }],
  ReadingPosition: ['当前用户在不可变修订的最近阅读位置。', { progress: '0 到 1 的阅读比例。向前翻页时可减小。' }],
  SourceLocator: ['按格式解释的原文位置。保存未知字段，回跳时先核对修订。', {
    type: 'pdf 用页码和矩形，epub 用书内路径或 CFI，markdown 用文本范围，tex 用路径和行号。',
    source_revision_id: '生成产物所依据的原文修订。', page: '从 1 开始的页码。',
    rects: '页面内归一化的 [左, 上, 宽, 高] 矩形列表。', href: 'EPUB 书内资源地址。', cfi: 'EPUB 内容片段标识。',
    path: '修订中的相对资源路径。', start: '文本起始偏移（含）。', end: '文本结束偏移（不含）。',
    start_line: '起始行号。', end_line: '结束行号。',
  }],
  SourceBlock: ['原文块或带来源类型的检索结果。召回结果可能包含个人批注。', {
    ordinal: '在该修订中的排列序号。', text: '响应中可见的片段文本。', heading: '所在标题或页标识。',
    content_hash: '原文块内容摘要。', score: '本次检索的相关性得分，不能跨检索方法比较。',
    source: 'document 原文，annotation 个人标注。显示时保留来源差异。',
  }],
  Citation: ['经服务端核验的引用。用原文块、资料和修订组合定位。', {
    id: '答案中引用的显示标识，不能代替 source_block_id。', text: '返回的证据片段。',
  }],
  Conversation: ['已完成的单次问答。持续多轮上下文另用 thread。', {
    question: '用户问题。', answer: '模型回答。展示时作为不可信文本处理。', citations: '与本次回答绑定的已核验引用。',
    usage: '输入与输出 token 用量。提供商未报告时可为空。',
  }],
  Vault: ['客户端加密保险箱。服务端只返回此用户可见的信封。', {
    role: '当前用户在保险箱的角色。', envelopes: '解封箱密钥的受保护材料。登录成功后仍需本地解锁。',
  }],
  Provider: ['模型提供商的当前配置。配置更新会产生新修订。', {
    vault_id: '保护凭据的保险箱 ID。', protocol: '远端模型 API 协议。', base_url: '模型服务基址，受实例的出站策略约束。',
    model: '提供商识别的模型名。', purpose: 'chat 用于生成，embedding 用于向量。', secret: '可见时为客户端密文封装，禁止打印。',
    revision_id: '提供商配置的不可变修订 ID，与资料修订独立。',
  }],
  ExecutionGrant: ['只针对指定提供商修订的执行权限。更改授权须经用户明确确认。', {
    revision_id: '被授权的提供商修订 ID。', created_by: '授权者的用户 ID。',
    mode: 'temporary 限当前进程内存和有效期，full 加密持久保存直至撤销。', expires_at: '到期时间，无固定期限时为空。',
    job_id: '仅授权者能看到自己绑定的任务 ID，其他情况为空。', job_scoped: '仅限特定任务，列表中即使任务 ID 不可见也会标记。', scope: '模型配置的个人或工作区范围。', revoked_at: '撤销时间，尚未撤销时为空。', active: '查询时是否有效。',
    can_revoke: '当前用户是否可撤销此授权。',
  }],
  Job: ['持久任务。运行中通过事件观察进度，终态以重新读取的任务为准。', {
    kind: '任务种类。workflow 和 external_run 由专用入口创建。', embedding_provider_id: '提供向量的配置 ID。',
    payload: '按任务种类区分的输入。不得放入执行密钥。', event_cursor: '本任务事件流的恢复游标，按字符串保存。',
    parent_workflow_id: '生成此任务的父工作流 ID。', provider_revision_id: '排队时固定的生成配置修订。',
    embedding_revision_id: '排队时固定的向量配置修订。', status: 'queued 排队，waiting_authorization 待授权，running 执行中，succeeded 成功，failed 失败，cancelled 已取消。',
    attempts: '已尝试执行的次数。', checkpoint: '当前阶段的恢复信息。', progress: '按任务类型返回的阶段进度。',
    queue: 'batch 批量，interactive 交互，external 外部执行。', result: '已发布的类型特定结果，尚无结果时为空。',
    error: '可显示的失败说明，成功时可为空。', error_code: '供程序判断的任务错误码。',
  }],
  ApiError: ['普通 HTTP 错误。', { error: '按 code 分支，message 仅供显示。SSE 开始后遵守对应事件协议。' }],
};
const common: Record<string, string> = {
  id: '本资源的标识。', workspace_id: '所属工作空间 ID。', owner_id: '资源所有者的用户 ID。', user_id: '关联的用户 ID。',
  name: '显示名称。', title: '显示标题。', status: 'active 使用中，archived 已归档。', version: '乐观并发版本。写入须带上次读取值。',
  can_write: '当前用户能否编辑。', can_manage: '当前用户能否管理。', can_decrypt: '是否有权使用解密材料。仍须在客户端解锁。',
  created_at: '创建时间（含时区）。', updated_at: '最近更新时间（含时区）。', document_id: '资料条目 ID。', project_id: '所属项目 ID。',
  revision_id: '此内容所绑定的不可变资料修订 ID。', source_block_id: '原文块 ID，跨修订不能复用。',
  quote: '定位所用的原文引句。', locator: '格式相关的原文位置。', scope: 'personal 供个人使用，workspace 依共享权限使用。',
  provider_id: '模型提供商配置 ID。',
};

export function documentedSchemas(schemas: Record<string, JsonSchema>): Record<string, JsonSchema> {
  return Object.fromEntries(Object.entries(schemas).map(([name, schema]) => {
    const [description, fields] = components[name]!;
    const properties = Object.entries(schema.properties as Record<string, JsonSchema>).map(([field, value]) => {
      const meaning = value.description ?? fields[field] ?? common[field];
      if (!meaning) throw new Error('Missing public field description for ' + name + '.' + field);
      return [field, { ...value, description: meaning }];
    });
    return [name, { ...schema, description, properties: Object.fromEntries(properties) }];
  }));
}
