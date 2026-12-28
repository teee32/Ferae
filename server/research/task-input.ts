import { selectedKnowledge } from '../knowledge/contracts.js';
import { readTaskKnowledge } from '../knowledge/references.js';
import { getDocument } from '../access.js';
import { validTaskJson } from './task-json.js';
import { choices, pinPlugins, type Pin } from '../plugins/skills.js';
import { z } from 'zod';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import { requireToolCapabilities } from '../credentials/model-capabilities.js';
import type { ToolDefinition } from '../credentials/tool-model.js';
import type { User } from '../types.js';
import type { EnqueueOptions } from './enqueue.js';

const budget = z.object({
  model_calls: z.int().min(1).max(20).default(6),
  input_tokens: z.int().min(1).max(500000).default(100000),
  output_tokens: z.int().min(1).max(64000).default(8192),
  tool_calls: z.int().min(0).max(64).default(12),
  wall_seconds: z.int().min(1).max(1800).default(300),
  egress_bytes: z.int().min(0).max(16777216).default(0),
}).strict();

const request = z.object({
  plugins: choices,
  knowledge: selectedKnowledge.optional(),
  expected_provider_revision_id: z.uuid().toLowerCase().optional(),
  edit_mode: z.enum(['review','apply']).optional(),
  question: z.string().trim().min(1).max(4000),
  budget: budget.prefault({}),
}).strict();

export type Budget = z.infer<typeof budget>;
export interface PinnedTool extends ToolDefinition {
  provider: string;
  tool: string;
  idempotent: boolean;
}
export type TaskInput = Omit<z.infer<typeof request>,'plugins'> & { plugins:Pin[]; source_fingerprint: string; tools: PinnedTool[] };

export function coreTool(tool: string, description: string, fields: Record<string,number>): PinnedTool {
  const properties = Object.fromEntries(Object.entries(fields).map(([key,maxLength]) => [key, {type:'string', minLength:1, maxLength}]));
  return { name:tool.replaceAll('.', '_'), provider:'core', tool, description, idempotent:true,
    parameters:{type:'object',properties,required:Object.keys(fields),additionalProperties:false} };
}

export async function prepareTask(user: User, options: EnqueueOptions, provider: {profile_id:string;revision_id:string}): Promise<TaskInput> {
  const parsed = request.safeParse(options.payload);
  if (!parsed.success || !validTaskJson(parsed.data) || !options.document_id || !options.revision_id || options.embedding_provider_id) {
    throw new HttpError(400,'invalid_task','请指定原文修订、问题与有效预算');
  }
  if (parsed.data.expected_provider_revision_id && parsed.data.expected_provider_revision_id !== provider.revision_id) {
    throw new HttpError(409, 'provider_changed', '模型配置已更新，请重新确认本次任务');
  }
  if (parsed.data.knowledge) {
    if (!options.project_id || parsed.data.plugins.length) {
      throw new HttpError(400, 'invalid_task', '选择项目知识时，请指定项目并关闭第三方插件');
    }
    await readTaskKnowledge(user, options.project_id, parsed.data.knowledge);
  }
  if (parsed.data.edit_mode) {
    const document = await getDocument(user, options.document_id, true);
    if (!['latex','markdown'].includes(document.format)) throw new HttpError(400,'not_source_document','该资料不是源码项目');
    if (document.current_revision_id !== options.revision_id) throw new HttpError(409,'revision_conflict','源码已被更新');
  }
  await requireToolCapabilities(user, provider.profile_id, provider.revision_id);
  const index = (await db.query<{fingerprint:string}>(`SELECT i.fingerprint FROM document_indexes i JOIN document_revisions r
    ON i.revision_id=r.id WHERE r.document_id=$1 AND r.id=$2`,[options.document_id,options.revision_id])).rows[0];
  if (!index) throw new HttpError(409,'index_not_ready','请先完成原文解析');
  const plugins = await pinPlugins(user,parsed.data.plugins);
  const tools:PinnedTool[] = [
    coreTool('library.search','在本任务固定的资料版本中搜索原文块，返回可引用的 id。',{query:1000}),
    coreTool('library.read','仅凭当前资料的原文块 id 读取原文。',{source_block_id:36}),
    coreTool('scratch.write','覆盖当前任务的私有纯文本草稿。草稿不是原文证据。',{path:120,text:8192}),
    coreTool('scratch.read','按名称读取当前任务的草稿。',{path:120}),
  ];
  if (parsed.data.edit_mode) {
    const mode = parsed.data.edit_mode === 'apply' ? '成功后自动应用全部组' : '仅供作者审核';
    tools.push(
      coreTool('edit.context','编辑前必须读取本任务的保护范围和对象。path 为 . 时列出文件，否则读取指定文件。',{path:1024}),
      coreTool('edit.page','读取较长源码的后续片段、对象和保护范围。offset 使用 edit_context 返回的 next_offset 或指定 UTF-16 起点。',{path:1024,offset:7}),
      coreTool('edit.propose','一次性暂存修改，'+mode+'。groups 是 JSON 数组字符串 [{"id":"g","changes":[{"path":"...","kind":"paragraph","object_id":"...","replacement":"..."}]}]。必须一起应用的修改放在同一组。',{groups:24000}),
      coreTool('edit.replace','暂存一份完整替换文件，'+mode+'。必须先用 edit_context 读取文件，保留所有受保护对象。每个任务最多一次提交。',{path:1024,content:24000}),
    );
  }
  if (plugins.some(p => p.skills.length)) {
    tools.push(coreTool('skill.load','按目录中的完整名称加载技能。',{name:512}),
      coreTool('skill.list_files','列出已加载技能的附件。',{name:512}),
      coreTool('skill.read_file','读取已加载技能的纯文本附件。',{name:512,path:1024}));
  }
  for (const pin of plugins) {
    for (const tool of pin.tools) {
      if (!parsed.data.budget.egress_bytes || !parsed.data.budget.tool_calls) {
        throw new HttpError(409,'budget_exhausted','使用远程工具需要明确的外发和调用预算');
      }
      tools.push({provider:'plugin:'+pin.installation_id+':'+tool.server,tool:tool.name,name:tool.model_name,
        parameters:tool.inputSchema,description:tool.description,idempotent:tool.idempotent});
    }
  }
  if (Buffer.byteLength(JSON.stringify(plugins))>262144) throw new HttpError(413,'plugin_selection_too_large','请减少所选组件与参数');
  return {...parsed.data,plugins,source_fingerprint:index.fingerprint,tools};
}
