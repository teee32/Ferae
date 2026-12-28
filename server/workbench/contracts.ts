import { editSchemas } from '../edits/workbench.js';
import { maxTasks, taskKey } from './graph.js';
import { z } from 'zod';
import { uuid, inputSchema, requestSchema, filename, mediaType } from './sdk.js';

const string = z.string(),
  integer = z.int();
const title = z.strictObject({ title: string.trim().min(1).max(120) });
const item = title.extend({ id: uuid });
const ids = uuid.array(),
  refs = z.record(string, uuid);
const revision = z.object({
  id: uuid,
  artifactId: uuid,
  name: filename,
  media: mediaType,
  hash: string,
  size: integer,
  created: integer,
  parent: uuid.nullable(),
  independentParagraphs: z.boolean().optional(),
  origin: z.enum(['user', 'tool', 'proposal', 'accepted', 'restore']),
  task: uuid.nullable(),
  sources: ids,
});
const step = z.object({
  tool: string,
  inputs: ids,
  outputs: ids,
  summary: string,
  validation: z.enum(['pending', 'passed', 'failed', 'human']),
  started: integer,
  finished: integer,
  runs: string.array(),
});
const task = requestSchema.extend({
  id: uuid,
  actor: string,
  parent: uuid.nullable(),
  created: integer,
  provider: string.nullable(),
  models: integer,
  status: z.enum(['queued', 'running', 'interrupted', 'waiting', 'succeeded', 'failed', 'cancelled']),
  steps: step.array(),
  pins: refs,
  expected: refs,
  reason: string.optional(),
  answer: string.optional(),
  choice: uuid.nullable().optional(),
  accepted: uuid.optional(),
});
const event = z.object({ seq: integer, kind: string, time: integer, detail: z.record(string, z.unknown()) });
const catalog = z.object({
  provider: string.nullable(),
  environments: z.array(
    z.object({
      id: string,
      connection: z.enum(['local', 'ssh']),
      runtime: z.enum(['workspace', 'container', 'vm']),
      programs: string.array(),
    }),
  ),
  templates: z.array(z.object({
    name: string,
    example: string,
    tools: string.array(),
    parameters: z.record(string, z.unknown()).optional(),
  })),
  tools: z.array(
    z.object({
      name: string,
      description: string,
      reads: string.array(),
      writes: string.array(),
      requires: string.array().optional(),
      parameters: z.record(string, z.unknown()),
    }),
  ),
});

const nodeKey = string.regex(taskKey);
export const schemas = {
  Graph: z.strictObject({ tasks: z.array(z.strictObject({
    key: nodeKey, depends_on: nodeKey.array().max(maxTasks).optional(), share_from: nodeKey.array().max(maxTasks).optional(),
  })).min(1).max(maxTasks) }),
  GraphAnalysis: z.object({ layers: nodeKey.array().array(), depth: integer, count: integer }),
  Extensions: z.array(
    z.object({
      id: string,
      version: string,
      formats: z.record(filename, mediaType),
      tools: string.array(),
      templates: string.array(),
    }),
  ),
  Catalog: catalog,
  Title: title,
  Item: item,
  Items: item.array(),
  Edit: inputSchema,
  Revision: revision,
  Revisions: revision.array(),
  Restore: z.strictObject({ base: uuid.nullable() }),
  Retry: z.strictObject({ confirmRetry: z.literal(true) }),
  ...editSchemas,
  Review: editSchemas.EditReview,
  Start: requestSchema,
  Task: task,
  Tasks: task.array(),
  Event: event,
  Access: z.strictObject({ actor: string.regex(/^[a-zA-Z0-9_-]{1,64}$/), allow: z.boolean() }),
  Diff: z.object({
    from: string,
    to: string,
    lines: z
      .array(z.object({ value: string, added: z.boolean(), removed: z.boolean(), count: integer }))
      .nullable(),
  }),
  Snapshot: z.object({
    heads: refs,
    sessions: item.array(),
    revisions: revision.array(),
    tasks: task.array(),
  }),
};
export const prefix = '/api/v1';
const root = '/workspaces/:space';
type Name = keyof typeof schemas;
type Op = [method: 'GET' | 'POST', path: string, out: Name | 'bytes' | 'sse', body?: Name];
export const routes = {
  validateGraph: ['POST', '/agent-graphs/validate', 'GraphAnalysis', 'Graph'],
  extensions: ['GET', '/extensions', 'Extensions'],
  catalog: ['GET', '/catalog', 'Catalog'],
  list: ['GET', '/workspaces', 'Items'],
  create: ['POST', '/workspaces', 'Item', 'Title'],
  snapshot: ['GET', root, 'Snapshot'],
  membership: ['POST', root + '/access', 'Access', 'Access'],
  session: ['POST', root + '/sessions', 'Item', 'Title'],
  edit: ['POST', root + '/versions', 'Revision', 'Edit'],
  version: ['GET', root + '/versions/:id', 'Revision'],
  download: ['GET', root + '/versions/:id/content', 'bytes'],
  diff: ['GET', root + '/versions/:id/diff/:to', 'Diff'],
  restore: ['POST', root + '/versions/:id/restore', 'Revision', 'Restore'],
  editContext: ['GET', root + '/versions/:id/edit-context', 'EditContext'],
  protect: ['POST', root + '/edit-boundaries', 'BoundaryId', 'Protect'],
  unprotect: ['POST', root + '/edit-boundaries/:id/remove', 'BoundaryId'],
  editDiff: ['GET', root + '/versions/:id/edit-diff', 'EditDiff'],
  start: ['POST', root + '/tasks', 'Task', 'Start'],
  getTask: ['GET', root + '/tasks/:id', 'Task'],
  cancel: ['POST', root + '/tasks/:id/cancel', 'Task'],
  resume: ['POST', root + '/tasks/:id/resume', 'Task', 'Retry'],
  review: ['POST', root + '/tasks/:id/review', 'Task', 'Review'],
  continueTask: ['POST', root + '/tasks/:id/continue', 'Task', 'Start'],
  events: ['GET', root + '/tasks/:id/events', 'sse'],
} satisfies Record<string, Op>;

const summaries: Record<keyof typeof routes, string> = {
  validateGraph: '校验任务依赖和可执行次序', extensions: '列出当前宿主的扩展描述',
  catalog: '列出已配置的工具、模板和执行环境', list: '列出当前账号可访问的工作区',
  create: '创建工作区', snapshot: '读取工作区版本、会话和任务快照', membership: '更新账号对当前工作区的访问权限',
  session: '在当前工作区创建会话', edit: '以预期版本提交新的内容', version: '读取不可变版本元数据',
  download: '下载指定版本字节', diff: '对比指定的两个版本', restore: '基于历史版本生成新的当前版本',
  editContext: '读取指定版本上的编辑上下文', protect: '创建编辑保护边界', unprotect: '移除编辑保护边界',
  editDiff: '读取编辑差异及其保护检查结果', start: '启动固定输入版本的新任务', getTask: '查询任务状态和输出',
  cancel: '取消任务并阻止后续发布', resume: '从上一次确认的执行步骤继续', review: '接受或拒绝任务提出的版本',
  continueTask: '基于现有任务继续工作', events: '从序号之后订阅工作区任务事件',
};

export function openapi() {
  const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
  const json = (name: string) => ({ 'application/json': { schema: ref(name) } });
  const paths: Record<string, Record<string, unknown>> = {
    [prefix + '/openapi.json']: {
      get: {
        operationId: 'workbenchOpenapi', summary: '读取本独立宿主的 OpenAPI 契约', security: [],
        responses: { 200: { description: 'OpenAPI 3.1', content: { 'application/json': { schema: {
          type: 'object', properties: { openapi: { type: 'string' }, info: { type: 'object' }, paths: { type: 'object' }, components: { type: 'object' } },
          required: ['openapi', 'info', 'paths', 'components'],
        } } } } },
      },
    },
  };
  for (const [operationId, [method, path, out, body]] of Object.entries(routes)) {
    const url = prefix + path.replace(/:(\w+)/g, '{$1}');
    const parameters: unknown[] = Array.from(path.matchAll(/:(\w+)/g), ([, name]) => ({
      name,
      in: 'path',
      description: name === 'space' ? '工作区 ID' : name === 'to' ? '目标版本 ID' :
        path.includes('/tasks/') ? '任务 ID' : path.includes('/edit-boundaries/') ? '编辑边界 ID' : '不可变版本 ID',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    }));
    if (out === 'sse')
      parameters.push(
        { name: 'after', in: 'query', description: '只读取此序号之后的事件。', schema: { type: 'integer', minimum: 0 } },
        { name: 'Last-Event-ID', in: 'header', description: '最后已处理的事件序号，按流保存。', schema: { type: 'string' } },
      );
    const content =
      out === 'bytes'
        ? { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } }
        : out === 'sse'
          ? {
              'text/event-stream': {
                schema: { type: 'string', description: 'SSE id = seq, data = JSON Event' },
              },
            }
          : json(out);
    (paths[url] ??= {})[method.toLowerCase()] = {
      operationId, summary: summaries[operationId as keyof typeof routes],
      parameters,
      ...(out === 'sse' ? { 'x-ferae-events': {
        mode: 'ordered', resume: { header: 'Last-Event-ID', query: 'after', precedence: 'header', type: 'integer' },
        id_field: 'seq', replay_terminal: false, events: { message: { $ref: '#/components/schemas/Event' } },
      } } : {}),
      ...(body ? { requestBody: { required: true, content: json(body) } } : {}),
      responses: {
        200: { description: 'OK', content },
        default: { description: 'Error', content: json('Error') },
      },
    };
  }
  const definitions = Object.fromEntries(
    Object.entries(schemas).map(([key, schema]) => {
      const value = z.toJSONSchema(schema, { io: key === 'Start' || key === 'Edit' ? 'input' : 'output' });
      delete value.$schema;
      return [key, value];
    }),
  );
  return {
    openapi: '3.1.0',
    info: { title: 'Ferae Workbench', version: '1.0.0',
      description: '独立 SQLite 宿主。使用该实例单独签发的账户令牌。与 Ferae 主服务的项目、任务、会话和外部客户端令牌相互独立。',
    },
    paths,
    security: [{ bearer: [] }],
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'Workbench 账号令牌，仅限此宿主。' } },
      schemas: {
        ...definitions,
        Error: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } },
      },
    },
  };
}
