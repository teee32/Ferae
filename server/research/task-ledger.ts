import { RejectedModelTurn } from '../credentials/response-guard.js';
import { validTaskJson } from './task-json.js';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { canonicalJson, digest } from './text.js';
import type { ResearchJob } from './types.js';
import type { Budget } from './task-input.js';

type Meter = Partial<Omit<Budget,'wall_seconds'>> & {wall_ms?:number;truncated?:boolean};
interface Step {
  kind:'model'|'tool'|'skill'; tool:string; input:unknown; evidence:'source'|'external'|'none';
  idempotent:boolean; pins?:unknown; refusal?:string;
  serverLimit?:{id:string;calls:number};
}
interface Outcome<T> {output:T; usage?:Meter}
function failureMeter(reserved: Meter, error: unknown): Meter {
  if (!(error instanceof RejectedModelTurn) || reserved.model_calls !== 1) return reserved;
  const { inputTokens, outputTokens } = error;
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)
    || inputTokens < 0 || outputTokens < 0 || inputTokens > (reserved.input_tokens ?? -1)
    || outputTokens > (reserved.output_tokens ?? -1)) return reserved;
  return { ...reserved, input_tokens: inputTokens, output_tokens: outputTokens };
}

interface Stored {
  status:string; input_digest:string; output:unknown; idempotent:boolean; reason_code:string|null;
}
export const taskError = (code:string) => new HttpError(409,code,({
  budget_exhausted:'任务预算已耗尽，请调整预算后新建任务',
  interrupted:'上次调用结果未知，为避免重复操作已停止',
  step_changed:'重试输入和账本不匹配',
  call_timeout:'工具调用超时',
  access_changed:'任务访问权已改变',
  authorization_required:'执行授权已撤销或到期',
  job_cancelled:'任务已取消或租约已失效',
} as Record<string,string>)[code] ?? '工具任务未能完成');

// An in-flight cancellation has the same authorization error as a refused
// admission, but the provider may already have processed a paid request.
export class ModelGrantInterrupted extends HttpError {
  constructor() { super(409,'authorization_required','模型请求发出后授权失效，已停止处理并保留本次调用计费'); }
}

// A step starts only after its reservation commits. There is no transaction
// held open during network I/O. A crash consumes the full unknown reservation.
interface AttemptScope {
  /** The enclosing job owns a parent intent at sequence 1, and its own
   * reservation across attempts. The inner meter is for this attempt only. */
  guard(client: PoolClient): Promise<void>;
}
type Lease = Pick<ResearchJob, 'id' | 'lease_owner' | 'attempts'>;
export class TaskLedger<Job extends Lease = ResearchJob> {
  private seq: number;
  constructor(
    readonly job:Job, readonly budget:Budget, private readonly scope?: AttemptScope,
    private readonly lockModelGrant?: (client: PoolClient) => Promise<void>,
  ) {
    this.seq = scope ? 1 : 0;
  }

  private async withLease<T>(write: (client: PoolClient) => Promise<T>): Promise<T> {
    const { job } = this;
    return transaction(async client => {
      // Agent groups must lock the group before the job. A locking read can
      // evaluate its predicate before waiting on an unchanged row.
      if (this.scope) await this.scope.guard(client);
      const { rows: [held] } = await client.query<{ deadline: string }>(`WITH held AS MATERIALIZED (
        SELECT lease_until FROM research_jobs WHERE id=$1 AND lease_owner=$2 AND attempts=$3
          AND status='running' AND NOT cancel_requested FOR UPDATE
      ) SELECT lease_until::text AS deadline FROM held WHERE lease_until>clock_timestamp()`,
      [job.id,job.lease_owner,job.attempts]);
      if (!held) throw taskError('job_cancelled');
      const result = await write(client);
      // Step and grant locks can also wait. Recheck at PostgreSQL precision
      // before exposing a reservation, replaying a result or committing it.
      if (!(await client.query('SELECT 1 WHERE $1::timestamptz>clock_timestamp()', [held.deadline])).rowCount)
        throw taskError('job_cancelled');
      return result;
    });
  }

  async run<T>(step:Step, reserve:(remaining:Budget)=>Meter, invoke:(reserved:Meter)=>Promise<Outcome<T>>):Promise<T> {
    const {job,budget} = this;
    const seq = ++this.seq;
    const hash = digest(canonicalJson([step.kind,step.tool,step.input,step.pins]));
    const start = await this.withLease(async client => {
      const previous = (await client.query<Stored>(`SELECT status,input_digest,output,idempotent,reason_code
        FROM task_steps WHERE job_id=$1 AND seq=$2 AND ($3::int IS NULL OR attempt=$3)
        ORDER BY attempt DESC LIMIT 1`, [job.id,seq,this.scope ? job.attempts : null])).rows[0];
      if (previous) {
        if (hash !== previous.input_digest) throw taskError('step_changed');
        if (previous.status === 'succeeded' && step.refusal) throw taskError(step.refusal);
        if (previous.status === 'succeeded') return {replay:true as const, output:previous.output as T};
        if (previous.status === 'started' || (previous.status === 'interrupted' && !(step.idempotent && previous.idempotent))) throw taskError('interrupted');
        if (!previous.idempotent && ['failed','timed_out'].includes(previous.status)) throw taskError(previous.reason_code==='authorization_required' ? 'interrupted' : previous.reason_code ?? 'interrupted');
      }
      const used = (await client.query<{usage:Meter}>(`SELECT usage FROM task_steps
        WHERE job_id=$1 AND ($2::int IS NULL OR (attempt=$2 AND seq>1))`, [job.id,this.scope ? job.attempts : null])).rows;
      const remaining = {...budget};
      for (const {usage} of used) {
        for (const key of ['model_calls','tool_calls','input_tokens','output_tokens','egress_bytes'] as const) remaining[key] -= usage[key] ?? 0;
      }
      const reserved = reserve(remaining);
      const over = (['model_calls','tool_calls','input_tokens','output_tokens','egress_bytes'] as const)
        .some(key => (reserved[key] ?? 0) > remaining[key]);
      const limit = step.serverLimit;
      const atLimit = limit && Number((await client.query(`SELECT count(*) AS n FROM task_steps WHERE job_id=$1
        AND pins->>'provider'=$2 AND status<>'refused' AND reserved ? 'tool_calls'`,[job.id,limit.id])).rows[0].n)>=limit.calls;
      const reason = step.refusal ?? (over || atLimit ? 'budget_exhausted' : null);
      await client.query(`INSERT INTO task_steps(job_id,seq,attempt,kind,tool,input,input_digest,pins,evidence,idempotent,status,reason_code,reserved,finished_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,CASE WHEN $12::text IS NULL THEN NULL ELSE clock_timestamp() END)`,
        [job.id,seq,job.attempts,step.kind,step.tool,JSON.stringify(step.input ?? null),hash,JSON.stringify(step.pins ?? {}),
          'none',step.idempotent,reason?'refused':'started',reason,JSON.stringify(reason?{}:reserved)]);
      return {replay:false as const, reserved, reason};
    });
    if (start.replay) return start.output;
    if (start.reason) throw taskError(start.reason);
    const settle = async (status:string, code:string|null, usage:Meter, output?:T) => {
      await this.withLease(async client => {
        const result = await client.query(`UPDATE task_steps SET status=$4,reason_code=$5,output=$6,evidence=$8,
          usage=$7::jsonb || jsonb_build_object('wall_ms',ceil(extract(epoch FROM clock_timestamp()-started_at)*1000)),
          finished_at=clock_timestamp() WHERE job_id=$1 AND seq=$2 AND attempt=$3 AND status='started'`,
          [job.id,seq,job.attempts,status,code,JSON.stringify(output ?? null),JSON.stringify(usage),status==='succeeded'?step.evidence:'none']);
        if (!result.rowCount) throw taskError('job_cancelled');
        // A successful turn is still provisional until the exact grant is
        // locked. Roll back the output if revocation won the race.
        if (status==='succeeded' && step.kind==='model' && this.lockModelGrant) {
          try { await this.lockModelGrant(client); }
          catch (error) {
            if (error instanceof HttpError && error.code==='authorization_required') throw new ModelGrantInterrupted();
            throw error;
          }
        }
      });
    };
    let result:Outcome<T>;
    try {
      result = await invoke(start.reserved);
      if (!validTaskJson(result.output)) throw taskError('invalid_step_output');
    } catch (error) {
      const code = error instanceof HttpError ? error.code : 'transport_error';
      // Only a pre-dispatch model refusal is safe to refund and retry.
      const status = code === 'authorization_required' && step.kind==='model' && !(error instanceof ModelGrantInterrupted) ? 'refused'
        : code === 'call_timeout' ? 'timed_out'
        : ['job_cancelled','interrupted','authorization_required'].includes(code) ? 'interrupted' : 'failed';
      const usage = step.kind === 'model' ? failureMeter(start.reserved, error) : start.reserved;
      await settle(status,code,status==='refused' ? {} : usage);
      throw error;
    }
    const usage = {...start.reserved,...result.usage};
    try { await settle('succeeded',null,usage,result.output); }
    catch (error) {
      if (!(error instanceof ModelGrantInterrupted)) throw error;
      // A complete reply provided valid metering even though its contents
      // must never enter the replay journal.
      await settle('interrupted',error.code,usage);
      throw error;
    }
    return result.output;
  }
}
