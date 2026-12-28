import { z } from 'zod';
import { Fault, type Capabilities, type Environment, type Execution } from './environment.js';

// Inject the caller's authenticated project transport. Credentials remain in
// the session/grant boundary. Never mount a shared administrator connection.
export type ProjectRequest = (path: string, body?: object) => Promise<Response>;
export interface LinuxManifest {
  schema: 1;
  mode: Capabilities['runtime'];
  modules: { name: string; version: string; install: string; verify: string }[];
}

const names = z
  .string()
  .regex(/^[a-zA-Z0-9][\w.-]{0,90}$/)
  .refine((s) => !['stdout', 'request.json', 'outputs.json'].includes(s));
const commands: Record<string, string> = {
  node: 'node',
  ngspice: 'ngspice',
  jupyterlab: 'jupyter-lab',
  python: 'python3',
};
const state = z.enum(['running', 'succeeded', 'failed', 'interrupted', 'cancelled']);

// The broker accepts UTF-8 files and a shell command. Keep the command constant,
// transfer input bytes as data and execute argv without shell substitution.
const command = `python3 - <<'PY'
import base64,json,subprocess
from pathlib import Path
spec=json.loads(Path('request.json').read_text())
for name,data in spec['inputs'].items():
    Path(name).write_bytes(base64.b64decode(data,validate=True))
with open('stdout','wb') as output:
    subprocess.run(spec['argv'],stdout=output,check=True)
PY`;

export class LinuxEnvironment implements Environment {
  private root: string;
  constructor(
    project: string,
    private readonly request: ProjectRequest,
    private readonly manifests: Record<string, LinuxManifest>,
  ) {
    this.root = '/api/v1/projects/' + z.uuid().parse(project) + '/execution';
  }
  private async send(path: string, body?: object) {
    const response = await this.request(this.root + path, body);
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const code = error?.error?.code ?? error?.code;
      throw new Fault(
        code === 'TASK_CONFLICT'
          ? 'run_conflict'
          : response.status === 404
            ? 'environment_unknown'
            : response.status === 403
              ? 'access_revoked'
              : 'execution_unavailable',
        response.status,
      );
    }
    return response;
  }
  private tasks(id: string, task?: string) {
    if (!Object.hasOwn(this.manifests, id)) throw new Fault('environment_unknown', 404);
    return '/environments/' + z.uuid().parse(id) + '/tasks' + (task ? '/' + z.uuid().parse(task) : '');
  }
  async capabilities(id: string): Promise<Capabilities> {
    this.tasks(id);
    const { environments } = await (await this.send('')).json();
    const binding = environments.find((env: { id: string }) => env.id === id);
    if (!binding || binding.mode !== this.manifests[id].mode) throw new Fault('environment_unknown', 404);
    const { targets } = await (await this.send('/catalog')).json();
    const host = targets.find((target: { ref: string }) => target.ref === binding.target);
    if (!host) throw new Fault('access_revoked', 403);
    // The broker compares the exact applied manifest again at dispatch.
    return {
      id,
      connection: z.enum(['local', 'ssh']).parse(host.access),
      runtime: binding.mode,
      programs: this.manifests[id].modules.map((m) => m.name).filter((name) => Object.hasOwn(commands, name)),
    };
  }
  async submit(env: string, spec: Execution) {
    const caps = await this.capabilities(env);
    if (!caps.programs.includes(spec.program)) throw new Fault('program_denied');
    const inputs = Object.fromEntries(
      Object.entries(spec.inputs).map(([name, data]) => [
        names.parse(name),
        Buffer.from(data).toString('base64'),
      ]),
    );
    const outputs = names.array().max(32).parse(spec.outputs);
    const files = {
      'request.json': JSON.stringify({ argv: [commands[spec.program], ...spec.args], inputs }),
      'outputs.json': JSON.stringify(outputs),
    };
    if (Buffer.byteLength(JSON.stringify(files)) > 800000) throw new Fault('execution_input_too_large', 413);
    const res = await this.send(this.tasks(env), {
      id: z.uuid().parse(spec.id),
      kind: 'submit',
      manifest: this.manifests[env],
      requireMode: caps.runtime,
      command,
      files,
    });
    await res.arrayBuffer();
  }
  async status(env: string, id: string) {
    const value = state.parse((await (await this.send(this.tasks(env, id))).json()).state);
    return value === 'interrupted' ? 'failed' : value;
  }
  async cancel(env: string, id: string) {
    const response = await this.send(this.tasks(env, id) + '/cancel', {});
    await response.arrayBuffer();
  }
  async collect(env: string, id: string) {
    if ((await this.status(env, id)) !== 'succeeded') throw new Fault('run_incomplete', 409);
    const path = this.tasks(env, id) + '/artifacts/';
    const outputs = names
      .array()
      .max(32)
      .parse(await (await this.send(path + 'outputs.json')).json());
    const files: Record<string, Uint8Array> = {};
    for (const name of [...outputs, 'stdout'])
      files[name] = new Uint8Array(await (await this.send(path + name)).arrayBuffer());
    return files;
  }
}
