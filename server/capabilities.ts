import { feraeSetting } from './environment.js';
import type { FastifyInstance } from 'fastify';
import { getProject } from './access.js';
import { array, bool, choice, id, integer, obj, str, type ContractMap, type JsonSchema } from './api-schema.js';
import { requireUser } from './auth.js';
import { allowExecutionEndpoint, pruneTemporaryKeys, temporaryKeys } from './credentials/store.js';
import { db } from './db.js';
import { enabled as pluginsEnabled, installations, manages } from './plugins/store.js';
import { apiVersions, appVersion, contractVersion, product } from './product.js';
import { available, catalog } from './research/workflows/definition.js';
import { availableExecutors } from './runs/bindings.js';
import type { Executor } from './runs/executor.js';
import { findTool, toolIds } from './tools/manager.js';
import type { User } from './types.js';
import { publicUploadLimits } from './uploads/config.js';
import { uploadContracts } from './uploads/contracts.js';
import { supportedFiles } from './uploads/formats.js';
import { uuid } from './validation.js';

const all = (fields: Record<string, JsonSchema>) => obj(fields, Object.keys(fields));
const modules = ['projects','documents','reading','search','conversations','knowledge','science',
  'artifacts','agents','workflows','external_agents','native_editor','provenance','constraints'] as const;
const links = {
  status: '/api/v1/system/status', session: '/api/v1/auth/me', openapi: '/api/v1/openapi.json',
  document_tools: '/api/v1/document-tools', providers: '/api/v1/providers', plugins: '/api/v1/plugin-capabilities',
  agents: '/api/v1/projects/{projectId}/agent-options', environments: '/api/v1/projects/{project}/execution',
  run_tools: '/api/v1/run-tools', memory: '/api/v1/memory/settings',
};
const events = { transport: 'sse', resume_header: 'Last-Event-ID', cursor_type: 'decimal_string',
  resumable: ['jobs','runs','agent_groups','memory_jobs'], live: ['conversations'] };
const accountSchema = all({
  role: choice('owner','admin','member','viewer'), can_manage_workspace: bool, can_create_project: bool,
  can_upload: bool, can_manage_plugins: bool,
  providers: array(all({ id, revision_id: id, name: str, model: str, protocol: str,
    purpose: choice('chat','embedding'), scope: choice('personal','workspace'),
    execution: choice('authorized','grant_required','endpoint_blocked') })),
  tools: array(all({ tool: str, version: str, environment: str })),
  plugins: array(all({ id, slug: str, state: str, version: integer, grant_revision: integer })),
  workflow_tools: array(all({ tool: str, version: integer, available: bool })),
  installed_document_tools: array(str),
  services: all({ plugins: bool, linux_configured: bool, pdf_configured: bool, docling_configured: bool, compiler_configured: bool }),
});
// Keep the original closed module enum consumable by existing strict SDKs.
const memory = { available: true, default_enabled: false,
  scopes: ['user','agent','project','agent_project','shared'], modes: ['off','auto','selected'],
  tools: ['retain','recall','reflect','forget','update_memory'], export_formats: ['ferae.memory.v1'] };
const info = {
  product: choice(product), version: str, api_versions: array(choice(...apiVersions)), contract_version: str,
  memory: all({ available: bool, default_enabled: bool, scopes: array(str), modes: array(str), tools: array(str), export_formats: array(str) }),
  scope: choice('anonymous','account','project'), modules: array(choice(...modules)),
  files: array(all({ extension: str, format: str, mime: str })),
  uploads: uploadContracts['GET /uploads/capabilities']!.response![200]!,
  events: all({ transport: choice('sse'), resume_header: str, cursor_type: str, resumable: array(str), live: array(str) }),
  links: obj(Object.fromEntries(Object.keys(links).map(name => [name, str])), Object.keys(links).filter(name=>name!=='memory')),
};
export const capabilityContracts: ContractMap = {
  'GET /system/capabilities': {
    summary: 'Discover this service, then the signed-in account and optional project',
    description: 'Public metadata is available before login. A project_id requires a session and current project access. Configuration flags do not probe remote services. Check document_tools and agent-options for live readiness before work.',
    security: [{}, { session: [] }],
    querystring: obj({ project_id: { ...id, description: 'Filter tools and permissions to this accessible project.' } }),
    response: { 200: obj({ ...info, account: accountSchema,
      project: all({ id, can_write: bool, can_manage: bool, status: choice('active','archived'),
        environments: array(all({ id, mode: str })) }),
    }, Object.keys(info).filter(name=>name!=='memory')) },
  },
};

// Project only metadata. Never load key bytes, secret ciphertext, endpoints
// for the response, or job-specific grants into this discovery surface.
async function providersFor(user: User) {
  pruneTemporaryKeys();
  const { rows } = await db.query<{
    id: string; revision_id: string; name: string; scope: string; protocol: string; model: string;
    purpose: string; base_url: string; granted: boolean;
  }>(`SELECT p.id,r.id AS revision_id,p.name,p.scope,r.protocol,r.model,r.purpose,r.base_url,
    EXISTS (SELECT 1 FROM execution_grants g JOIN users u ON u.id=g.created_by AND u.active
      WHERE g.revision_id=r.id AND g.job_id IS NULL AND g.revoked_at IS NULL
        AND (g.expires_at IS NULL OR g.expires_at>now())
        AND ((g.mode='full' AND g.encrypted_key IS NOT NULL) OR
          (g.mode='temporary' AND g.id=ANY($3::uuid[])))) AS granted
    FROM provider_profiles p JOIN provider_revisions r ON r.provider_id=p.id AND r.id=p.current_revision_id
    WHERE p.workspace_id=$1 AND (p.owner_id=$2 OR p.scope='workspace') AND p.deleted_at IS NULL
    ORDER BY p.created_at,p.id`, [user.workspace_id,user.id,[...temporaryKeys.keys()]]);
  return rows.map(({ base_url, granted, ...metadata }) => {
    let execution = granted ? 'authorized' : 'grant_required';
    try { allowExecutionEndpoint(base_url); } catch { execution = 'endpoint_blocked'; }
    return { ...metadata, execution };
  });
}

export function registerCapabilities(app: FastifyInstance, executors: readonly Executor[]) {
  app.get<{ Querystring: { project_id?: string } }>('/api/v1/system/capabilities', async (request, reply) => {
    reply.header('Cache-Control','private, no-store');
    const user = request.query.project_id === undefined ? request.user : requireUser(request);
    const common = { product, version: await appVersion, api_versions: apiVersions, contract_version: contractVersion,
      modules, memory, files: supportedFiles, uploads: publicUploadLimits(), events, links };
    if (!user) return { ...common, scope: 'anonymous' };
    const project = request.query.project_id === undefined ? null : await getProject(user, uuid(request.query.project_id));
    const writable = user.role !== 'viewer' && (!project || project.can_write);
    const plugins = pluginsEnabled();
    const [providers, tools, installed, environments, documents] = await Promise.all([
      providersFor(user), writable ? availableExecutors(executors, user.id, project?.id) : [],
      plugins ? installations(user) : [],
      project ? db.query<{ id: string; mode: string }>(
        'SELECT id,mode FROM research_environments WHERE project_id=$1 AND owner_id=$2 AND deleted_at IS NULL ORDER BY created_at DESC,id',
        [project.id,user.id]).then(result => result.rows) : [],
      Promise.all(toolIds.map(async key => await findTool(key) ? key : null)),
    ]);
    const account = {
      role: user.role, can_manage_workspace: manages(user), can_create_project: user.role !== 'viewer',
      can_upload: writable, can_manage_plugins: plugins && manages(user), providers,
      tools: tools.map(({ tool,version,environment }) => ({ tool,version,environment })),
      plugins: installed.map(({ id,slug,state,version,grant_revision }) => ({ id,slug,state,version,grant_revision })),
      workflow_tools: catalog.map(({ tool,version }) => ({ tool,version,available: writable && available(tool) })),
      installed_document_tools: documents.filter(value => value !== null),
      services: { plugins, linux_configured: Boolean(feraeSetting('EXECUTION_SOCKET')),
        pdf_configured: Boolean(process.env.PDF_SERVICE_URL), docling_configured: Boolean(process.env.DOCLING_SERVICE_URL),
        compiler_configured: Boolean(process.env.LATEX_SERVICE_URL && (process.env.LATEX_SERVICE_TOKEN_FILE || process.env.LATEX_SERVICE_TOKEN)) },
    };
    return { ...common, scope: project ? 'project' : 'account', account,
      ...(project && { project: { id: project.id, can_write: project.can_write, can_manage: project.can_manage, status: project.status, environments } }) };
  });
}
