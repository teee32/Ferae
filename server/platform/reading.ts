import { z } from 'zod';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { digest } from '../research/text.js';
import { availableExecutors } from '../runs/bindings.js';
import type { Executor } from '../runs/executor.js';
import { builtin, builtinDefaults, runBuiltin } from './builtins.js';
import { denied, inputIds } from './context.js';
import { authorizeModel, modelTurn, pinModel } from './models.js';
import type { AgentHost, AgentPin, AgentRequest, AgentSuccess, TaskSpec } from './orchestration/types.js';
import { authorizeProgram, cancelProgram, kindOf, pinProgram, recordProgram, runProgram } from './programs.js';
import { authorizeAgentTask } from './project-policy.js';
import { editable, saveProposal } from './review.js';
import { asText, pinnedVersion, publishBytes } from './versions.js';

function validate(task: TaskSpec) {
  if ((task.kind === 'plan' && (task.output_kind || task.edit_version_id)) ||
      (task.edit_version_id && !task.provider_id && !task.installation_id && task.tool !== 'writing.revise') ||
      (task.provider_id && (task.version || task.environment ||
        (task.output_kind && !['txt', 'markdown', 'draft', 'md', 'json'].includes(task.output_kind)))) ||
      (task.document_ids?.length && !task.provider_id && (task.installation_id || task.tool !== 'library.search'))) throw denied();
}

async function publish(
  executors: readonly Executor[], client: PoolClient, request: AgentRequest, report: AgentSuccess,
) {
  const { task, run_id, project_id, user_id } = request;
  const input_version_ids = inputIds(request);
  const files = Object.entries(report.outputs ?? {});
  if (report.output) files.push(['output', report.output]);
  if (task.edit_version_id) {
    const base = await pinnedVersion(client, project_id, task.edit_version_id);
    if (files.length !== 1) throw denied();
    return { proposal_id: await saveProposal(client, run_id, base, asText(files[0][1]), input_version_ids) };
  }
  if (!files.length) return report.result;
  const ids = [];
  let artifact;
  for (const [index, [name, bytes]] of files.entries()) {
    if (!bytes.length) throw new HttpError(422, 'empty_artifact', '输出文件为空，未发布');
    const kind = task.installation_id ? kindOf(name) : (task.output_kind ?? builtin(executors, task).output_kind);
    const version = await publishBytes(client, user_id, { project_id, kind, input_version_ids,
      expected_version_id: null, artifact_id: null }, bytes, index === 0 ? { run: run_id }
      : { key: digest('agent/' + run_id + '/' + name), hash: digest(bytes) }, run_id);
    await client.query('INSERT INTO agent_outputs(job_id,name,version_id) VALUES($1,$2,$3)', [run_id, name, version.id]);
    artifact ??= version.artifact_id;
    ids.push(version.id);
  }
  return { ...report.result, artifact_id: artifact, version_id: ids[0], version_ids: ids };
}

// Only the Linux plugin service keeps a queryable receipt by run ID.
// Model endpoints and ephemeral local programs have no such protocol.
const linuxEnvironment = z.uuid();
function canLookup(task: TaskSpec, pin: AgentPin) {
  return task.kind === 'tool' && !!task.installation_id && !task.provider_id && pin.external
    && !!pin.installation_digest && pin.installation_digest === task.version && linuxEnvironment.safeParse(task.environment).success;
}

/** Reading owns sessions, grants, publication and ACLs. The standalone
 * Workbench token and file namespace do not cross this adapter. */
export function readingHost(executors: readonly Executor[]): AgentHost {
  return {
    builtinDefaults,
    async pin(request) {
      const { task } = request;
      validate(task);
      if (task.provider_id) return pinModel(request);
      if (task.installation_id) return pinProgram(request);
      builtin(executors, task);
      return { idempotent: true, external: false };
    },
    async authorize(request) {
      const { task, client, project_id } = request;
      validate(task);
      if (!client) throw denied();
      const base = task.edit_version_id ? await pinnedVersion(client, project_id, task.edit_version_id) : undefined;
      if (base && !editable(base.kind)) throw denied();
      let kinds: string[];
      if (task.provider_id) {
        await authorizeModel(request);
        kinds = [task.output_kind ?? (task.kind === 'plan' ? 'agent-plan' : 'text')];
      } else if (task.installation_id) {
        kinds = (await authorizeProgram(request)).outputs.map(kindOf);
      } else {
        const choice = builtin(executors, task);
        const adapters = executors.filter(e => e.tool === choice.tool && !e.binding &&
          e.version === choice.version && e.environment === choice.environment);
        if (adapters.length && !(await availableExecutors(adapters, request.user.id, project_id, client)).length)
          throw denied();
        kinds = choice.outputs;
      }
      await authorizeAgentTask(request, kinds, base);
    },
    async execute(request) {
      if (request.task.provider_id) return modelTurn(request);
      if (request.task.installation_id) return runProgram(request);
      return runBuiltin(executors, request);
    },
    canLookup,
    async lookup(request) {
      if (!canLookup(request.task, request.pin))
        throw new HttpError(409, 'reconciliation_unavailable', '当前运行没有可查询的回执');
      return runProgram(request, true);
    },
    async cancel(handle) {
      // The dispatch lease aborts model HTTP on revoke/cancel/timeout. A
      // provider has no Linux stop RPC. Drain its inter-process signal, even
      // after an upgrade, without claiming a provider receipt or replaying it.
      // Skill-backed models may also pin a package digest. The top-level
      // installation and environment, not that digest, identify a program.
      const { task, pin } = handle;
      if (task.provider_id && pin.provider_revision_id && pin.external &&
          !task.installation_id && !task.environment) return;
      await cancelProgram(handle);
    },
    record: recordProgram,
    publish: (client, request, report) => publish(executors, client, request, report),
  };
}
