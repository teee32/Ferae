// Browser-safe conveniences over the existing Workbench client. No extra
// connection, credential, polling loop or orchestration service.
import { DomainError, type connect, type Run, type Start } from './client.js';

type Client = Pick<ReturnType<typeof connect>, 'events' | 'task' | 'start'>;
type Preset = Pick<Start, 'goal' | 'template' | 'tools' | 'budget'>;

export function agentCalls(client: Client) {
  /** A disconnected client may wait again on the same id. Never resubmit. */
  async function wait(id: string, signal?: AbortSignal): Promise<Run> {
    for await (const event of client.events(id, 0, signal)) {
      // Replayed terminal events can belong to earlier attempts. The snapshot
      // after the server closes the stream is authoritative.
      if (!Number.isSafeInteger(event.seq)) throw new DomainError(502, 'invalid_event');
    }
    const run = await client.task(id, signal);
    if (run.status === 'queued' || run.status === 'running')
      throw new DomainError(502, 'stream_interrupted', id);
    return run;
  }

  const run = async (request: Start) => wait((await client.start(request)).id);

  function preset({ template, goal, tools, budget }: Preset) {
    const plan = { template, goal, tools: [...tools], ...(budget && { budget: { ...budget } }) };
    return (inputs: string[] = [], parameters?: Record<string, unknown>) => {
      const request = { ...plan, inputs, ...(parameters && { parameters }) };
      return run(request);
    };
  }

  return {
    wait, run, preset,
    async ask(prompt: string) {
      const task = await run({
        template: 'agent', goal: prompt, tools: [], inputs: [], budget: { models: 1 },
      });
      if (task.status !== 'succeeded' || !task.answer)
        throw new DomainError(409, task.reason ?? 'missing_answer', task.id);
      return task.answer;
    },
    tool(name: string, inputs: string[] = [], parameters?: Record<string, unknown>) {
      const request = {
        template: name, tools: [name], goal: name, inputs, ...(parameters && { parameters }), budget: { calls: 1, models: 0 },
      };
      return run(request);
    },
    agent(goal: string, { tools, inputs = [], budget }: {
      tools: string[]; inputs?: string[]; budget?: Start['budget'];
    }) {
      return run({ template: 'agent', goal, tools, inputs, ...(budget && { budget }) });
    },
  };
}
