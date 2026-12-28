import { DomainError } from './client.js';
import { legacyEvents, type ProjectEvents } from './streams.js';
import type {
  Acceptance, Accepted, AgentAction, AgentEvent, AgentGroup, AgentGroupInput, AgentGroups,
  AgentOptions, Executions, History, Proposal, Protection, SetProtection, SkillInput, SkillPreview, Steps,
} from './agent-types.js';

interface Transport {
  project_id: string;
  uuid(id: string): string;
  sha(bytes: Uint8Array<ArrayBuffer>): Promise<string>;
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: object, key?: string): Promise<T>;
  request(path: string, options: RequestInit): Promise<Response>;
  events?: ProjectEvents;
  scoped<T extends { project_id: string }>(row: T): T;
  version(id: string): Promise<{ artifact_id: string }>;
}

// The host session is the authority. Resolve group ownership again before a
// mutation or opening a private run, even if two projects share one session.
export function projectAgents({ project_id, uuid, sha, request, get, post, scoped, version, events = legacyEvents(request) }: Transport) {
  const path = '/projects/' + project_id;
  const groupPath = (id: string) => '/agent-groups/' + uuid(id);
  const show = async (id: string, options?: { includeMemory?: boolean }) =>
    scoped(await get<AgentGroup>(groupPath(id) + (options?.includeMemory ? '?include_memory=true' : '')));
  async function run(id: string, runId: string) {
    const canonical = uuid(runId);
    const group = await show(id);
    if (!group.tasks.some(t => t.run_id === canonical)) throw new DomainError(404, 'agent_run_not_found');
    return '/agent-runs/' + canonical;
  }
  async function proposal(id: string, proposalId: string) {
    const canonical = uuid(proposalId);
    const group = await show(id);
    if (!group.tasks.some(t => t.result?.proposal_id === canonical)) throw new DomainError(404, 'proposal_not_found');
    return '/agent-proposals/' + canonical;
  }
  async function rules(headId: string) {
    return '/artifacts/' + uuid((await version(headId)).artifact_id) + '/agent-protection';
  }
  return {
    options: () => get<AgentOptions>(path + '/agent-options'),
    async previewSkill(input: SkillInput & { sha256?: string }, signal?: AbortSignal): Promise<SkillPreview> {
      // Accept an option, an explicit selection or a previously pinned task.
      // Never forward server metadata or unrecognized fields as arguments.
      const selection = (s: SkillInput): SkillInput => ({
        installation_id: uuid(s.installation_id), package_id: uuid(s.package_id),
        grant_revision: s.grant_revision, name: s.name, ...(s.arguments && { arguments: s.arguments }),
      });
      const body = JSON.stringify(selection(input));
      const response = await request(path + '/agent-skill-preview', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: signal ?? null,
      });
      const preview: SkillPreview = await response.json();
      if (JSON.stringify(selection(preview.selection)) !== body || typeof preview.text !== 'string' ||
          await sha(new TextEncoder().encode(preview.text)) !== preview.selection.sha256 ||
          (input.sha256 !== undefined && input.sha256 !== preview.selection.sha256))
        throw new DomainError(409, 'skill_digest_mismatch', '技能身份或正文摘要不符，请重新核对。');
      return preview;
    },
    list: (before?: string) => get<AgentGroups>(path + '/agent-groups' + (before ? '?before=' + uuid(before) : '')),
    start: async (input: AgentGroupInput, key: string = crypto.randomUUID()) =>
      scoped(await post<AgentGroup>(path + '/agent-groups', input, key)),
    show,
    async act(id: string, action: AgentAction) {
      await show(id);
      // Never substitute a fresher revision for the one the caller approved.
      return scoped(await post<AgentGroup>(groupPath(id) + '/actions', action));
    },
    async history(id: string, cursor = '0') {
      await show(id);
      return get<History>(groupPath(id) + '/history?cursor=' + encodeURIComponent(cursor));
    },
    async *watch(id: string, cursor = '0', signal?: AbortSignal): AsyncGenerator<AgentEvent> {
      await show(id);
      for await (const frame of events(groupPath(id) + '/events', { cursor, signal })) {
        if (frame.type !== 'agent') continue;
        const event = frame.data as AgentEvent;
        if (typeof event?.cursor !== 'string' || (frame.id && event.cursor !== frame.id)) {
          throw new DomainError(502, 'invalid_snapshot');
        }
        yield event;
      }
    },
    steps: async (id: string, runId: string) => get<Steps>(await run(id, runId) + '/steps'),
    execution: async (id: string, runId: string) => get<Executions>(await run(id, runId) + '/execution'),
    review: async (id: string, proposalId: string) => get<Proposal>(await proposal(id, proposalId)),
    async accept(id: string, proposalId: string, selection: Acceptance) {
      const result = await post<Accepted>(await proposal(id, proposalId) + '/accept', selection);
      return scoped(result.version);
    },
    protection: async (headId: string) => get<Protection>(await rules(headId)),
    async protect(update: SetProtection): Promise<Protection> {
      const response = await request(await rules(update.head_id), {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(update),
      });
      return response.json();
    },
  };
}
