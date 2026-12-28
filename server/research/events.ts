import { jobById as memoryJob, observed as observeMemory, type PublicJob } from '../memory/jobs.js';
import { streamCorsHeaders } from '../client-origins.js';
import type { EventEmitter } from 'node:events';
import { observeRuns, readRun, type Snapshot } from '../runs/store.js';
import { documentPublishSql, projectReadSql } from '../access.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireUser } from '../auth.js';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { uuid } from '../validation.js';
import { assertJobAccess, getJob } from './jobs.js';
import { converse, parseConversationInput } from './conversations.js';
import { conversationHistory, scopeChanged } from './conversation-scope.js';
import type { ResearchJob } from './types.js';
import { privateStreamHeaders } from '../http-cache.js';

async function currentUser(request: FastifyRequest): Promise<User> {
  const row = (await db.query<User>(`SELECT u.id,u.workspace_id,u.name,u.role FROM users u JOIN sessions s ON s.user_id=u.id
    WHERE s.id=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.active=true`, [request.session?.id])).rows[0];
  if (!row) throw new HttpError(401, 'session_expired', '会话已撤销或过期，请重新登录');
  return row;
}

function frame(event: string, value: unknown, cursor?: string): string {
  return `${cursor ? 'id: ' + cursor + '\n' : ''}event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
}

function stream(request: FastifyRequest, reply: FastifyReply) {
  const abort = new AbortController();
  const disconnect = (): void => abort.abort(new HttpError(499, 'stream_closed', '连接已关闭'));
  request.raw.once('aborted', disconnect);
  reply.raw.once('close', disconnect);
  reply.hijack();
  reply.raw.writeHead(200, { ...privateStreamHeaders, ...streamCorsHeaders(reply), 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  reply.raw.flushHeaders();
  const drainMs = 15_000;
  let lastWrite = Date.now();
  let blockedSince: number | undefined;
  function writable(): boolean {
    if (abort.signal.aborted || reply.raw.writableEnded || reply.raw.destroyed) return false;
    // Keep the first outstanding write's deadline as checkpoints arrive.
    // A drained HTTP buffer starts a fresh interval.
    if (reply.raw.writableNeedDrain) blockedSince ??= lastWrite;
    else blockedSince = undefined;
    if (reply.raw.writableLength > 1024 * 1024 || (blockedSince !== undefined && Date.now() - blockedSince >= drainMs)) {
      reply.raw.destroy(); disconnect(); return false;
    }
    return true;
  }
  return {
    signal: abort.signal,
    abort,
    idle(): void {
      if (writable() && Date.now()-lastWrite>15_000) {
        lastWrite=Date.now();
        reply.raw.write(': keep-alive\n\n');
      }
    },
    send(event: string, value: unknown, cursor?: string, completion?: { id: string; status: string }): void {
      if (!writable()) return;
      lastWrite=Date.now();
      // Check the existing backlog once. The new snapshot stays buffered until
      // the next tick even for a fast reader, so send both terminal frames together.
      reply.raw.write(frame(event, value, cursor) + (completion ? frame('complete', completion) : ''));
    },
    end(): void {
      request.raw.off('aborted', disconnect); reply.raw.off('close', disconnect);
      if (!reply.raw.writableEnded && !reply.raw.destroyed) {
        // Once the observer is gone no poll will evict a stalled final write.
        if (reply.raw.writableNeedDrain) {
          const remaining = (blockedSince ?? lastWrite) + drainMs - Date.now();
          const deadline = setTimeout(() => reply.raw.destroy(), Math.max(0, remaining));
          deadline.unref();
          reply.raw.once('close', () => clearTimeout(deadline));
        }
        reply.raw.end();
      }
      abort.abort();
    },
  };
}

function publicError(error: unknown): { code: string; message: string } {
  return error instanceof HttpError ? { code: error.code, message: error.message } : { code: 'stream_failed', message: '事件流中断，请重试' };
}

export type RunCheckpoints = EventEmitter<{ checkpoint: [id: string] }>;

/** Stream persisted job checkpoints and grounded answer phases through reverse proxies. */
export async function registerResearchEvents(app: FastifyInstance, checkpoints?: RunCheckpoints): Promise<void> {
  const active = new Map<ReturnType<typeof stream>, Promise<void>>();
  let closing = false;
  function trackedStream(request: FastifyRequest, reply: FastifyReply) {
    if (closing) throw new HttpError(503, 'server_stopping', '服务正在停止，请稍后重新连接');
    // Authentication and the initial snapshot can outlive the socket. A close
    // event that already fired cannot remove a newly registered observer.
    if (request.raw.aborted || reply.raw.destroyed) {
      reply.hijack();
      return;
    }
    const events = stream(request, reply);
    let resolve!: () => void;
    active.set(events, new Promise<void>(done => { resolve = done; }));
    return { events, finish(): void { events.end(); active.delete(events); resolve(); } };
  }
  // onClose is too late: HTTP close waits for hijacked SSE responses. End the
  // streams first, then await their cancelled handlers before the database closes.
  app.addHook('preClose', async () => {
    closing = true;
    const handlers = [...active.values()];
    for (const events of active.keys()) {
      events.abort.abort(new HttpError(503, 'server_stopping', '服务正在停止，请稍后重新连接'));
      events.end();
    }
    await Promise.allSettled(handlers);
  });
  type Observer = {
    shared: boolean; memory: boolean; session: string; id: string; cursor: string; events: ReturnType<typeof stream>; finish(): void;
  };
  const observers = new Set<Observer>();
  function deliver(observer: Observer, job: ResearchJob | Snapshot | PublicJob) {
    const terminal = ['succeeded','failed','cancelled'].includes(job.status);
    if (observer.cursor !== job.event_cursor || terminal) {
      const completion = terminal ? { id: job.id, status: job.status } : undefined;
      observer.events.send(observer.shared ? 'run' : observer.memory ? 'memory_job' : 'job', job, job.event_cursor, completion);
      observer.cursor = job.event_cursor!;
    } else observer.events.idle();
    if (terminal) observer.finish();
  }
  function reject(observer: Observer, error: unknown) {
    observer.events.send('error', publicError(error));
    observer.finish();
  }

  // One bounded pass per app. Never reuse a session or access decision across ticks.
  async function poll(batch: Observer[]) {
    const shared = batch.filter(o=>o.shared);
    if (shared.length) {
      const snapshots = await observeRuns(shared);
      for (const observer of shared) {
        const run = snapshots.get(observer.session+':'+observer.id);
        if (run) deliver(observer,run);
        else reject(observer,new HttpError(403,'access_changed','运行权限已撤销'));
      }
    }
    const personal = batch.filter(o=>o.memory);
    if (personal.length) {
      const snapshots = await observeMemory(personal);
      for (const observer of personal) {
        const snapshot = snapshots.get(observer.session+':'+observer.id);
        if (snapshot) deliver(observer,snapshot);
        else reject(observer,new HttpError(403,'access_changed','整理任务访问权限已变化'));
      }
    }
    batch = batch.filter(o=>!o.shared && !o.memory);
    if (!batch.length) return;
    // Read the session and the job from one snapshot. Group by requester so
    // 24 tabs don't fetch 24 copies of a potentially large private payload.
    // Mirror assertJobAccess only for project-only suggestions and the
    // document-only parser jobs created by uploads. Publish access implies
    // document read access. Project + document scopes, workflows, reading paths
    // and other kinds still require all of their job-specific checks below.
    const jobs = await db.query<ResearchJob & {
      session_ids: string[] | null; actor_name: string; actor_role: User['role']; scope_valid: boolean | null;
    }>(`WITH live AS (
      SELECT s.user_id,array_agg(s.id) AS ids FROM sessions s
      WHERE s.id=ANY($2::uuid[]) AND s.revoked_at IS NULL AND s.expires_at>now() GROUP BY s.user_id
    ) SELECT j.*,actor.name AS actor_name,actor.role AS actor_role,
      CASE WHEN actor.active THEN live.ids END AS session_ids,
      CASE
        WHEN j.kind='suggestions' AND j.document_id IS NULL AND j.revision_id IS NULL THEN true
        WHEN j.kind IN ('parse','index_enrichment') AND j.project_id IS NULL AND j.document_id IS NOT NULL THEN
          EXISTS(SELECT 1 FROM documents d WHERE d.id=j.document_id AND d.workspace_id=j.workspace_id
            AND ${documentPublishSql('actor.id','actor.role')}
            AND (j.revision_id IS NULL OR EXISTS(SELECT 1 FROM document_revisions r
              WHERE r.id=j.revision_id AND r.document_id=d.id)))
      END AS scope_valid
      FROM research_jobs j JOIN users actor ON actor.id=j.user_id AND actor.workspace_id=j.workspace_id
      LEFT JOIN live ON live.user_id=j.user_id
      WHERE j.id=ANY($1::uuid[])
        AND j.queue IN ('interactive','batch','external')
        AND (j.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.id=j.project_id
          AND p.workspace_id=j.workspace_id AND ${projectReadSql('p','j.user_id')}))`,
      [batch.map(o=>o.id),batch.map(o=>o.session)]);
    const rows = new Map(jobs.rows.map(({ session_ids, actor_name, actor_role, scope_valid, ...job }) => {
      const user = { id: job.user_id, workspace_id: job.workspace_id, name: actor_name, role: actor_role };
      return [job.id, { job, user, sessions: new Set(session_ids), valid: scope_valid }] as const;
    }));
    const checks = new Map<string,Promise<void>>();
    await Promise.all(batch.map(async observer => {
      try {
        if (observer.events.signal.aborted) return;
        const row = rows.get(observer.id);
        if (!row) throw new HttpError(404,'job_not_found','找不到任务');
        if (!row.sessions.has(observer.session)) throw new HttpError(401,'session_expired','会话已撤销或过期，请重新登录');
        const { job, user, valid } = row;
        if (valid === false) throw new HttpError(403,'access_changed','资料权限或原文版本已变化');
        if (valid !== true) {
          if (!checks.has(job.id)) checks.set(job.id,assertJobAccess(user,job));
          await checks.get(job.id);
        }
        deliver(observer,job);
      } catch (error) { reject(observer,error); }
    }));
  }
  // A dispatch in this app can finish in milliseconds. Recheck only its live
  // run observers. Slow clients and jobs on other processes still use the
  // regular poll for access changes, missed notifications and recovery.
  const pending = new Set<Observer>();
  let polling: Promise<void> | undefined;
  let generation = 0;
  function flush() {
    if (polling || closing || !pending.size) return;
    polling = (async () => {
      while (pending.size && !closing) {
        const batch: Observer[] = [];
        for (const observer of pending) {
          pending.delete(observer);
          batch.push(observer);
          if (batch.length === 128) break;
        }
        try { await poll(batch); }
        catch (error) { for (const observer of batch) reject(observer,error); }
      }
    })().finally(() => { polling = undefined; flush(); });
  }
  function wake(id: string) {
    generation++;
    for (const observer of observers) {
      if (observer.shared && observer.id === id) pending.add(observer);
    }
    flush();
  }
  checkpoints?.on('checkpoint', wake);
  const timer = setInterval(() => {
    for (const observer of observers) pending.add(observer);
    flush();
  },1000);
  timer.unref();
  app.addHook('preClose', async () => {
    checkpoints?.off('checkpoint', wake);
    clearInterval(timer);
    await polling;
  });
  const streams = [
    { shared:false,memory:false,path:'/api/v1/jobs/:id/events' },
    { shared:true,memory:false,path:'/api/v1/runs/:id/events' },
    { shared:false,memory:true,path:'/api/v1/memory/jobs/:id/events' },
  ];
  for (const { shared,memory,path } of streams) app.get<{ Params: { id: string }; Querystring: { cursor?: string } }>(path, async (request, reply) => {
    const id = uuid(request.params.id).toLowerCase();
    const cursor = request.headers['last-event-id'] ?? request.query.cursor ?? '';
    if (typeof cursor!=='string' || !/^\d{0,19}$/.test(cursor)) throw new HttpError(400,'invalid_cursor','事件游标无效');
    const before = generation;
    const job = shared ? await readRun(requireUser(request),id) : memory ? await memoryJob(requireUser(request),id)
      : await getJob(requireUser(request),id,'subscribe');
    const tracked = trackedStream(request, reply);
    if (!tracked) return;
    const { events, finish } = tracked;
    await new Promise<void>(resolve => {
      const observer: Observer = { shared,memory,session: request.session!.id,id,cursor,events,finish() {
        if (!observers.delete(observer)) return;
        pending.delete(observer);
        finish();
        resolve();
      } };
      observers.add(observer);
      events.signal.addEventListener('abort',observer.finish,{once:true});
      deliver(observer,job);
      // A local checkpoint may have committed during the initial read.
      if (shared && before !== generation && observers.has(observer)) {
        pending.add(observer);
        flush();
      }
    });
  });
  app.get<{ Params: { id: string } }>('/api/v1/jobs/:id/outcomes', async request => {
    const job = await getJob(requireUser(request),uuid(request.params.id));
    return { items: (await db.query('SELECT cursor,status,error_code,recorded_at FROM job_outcomes WHERE job_id=$1 ORDER BY cursor DESC LIMIT 100',[job.id])).rows };
  });
  app.post('/api/v1/conversations/stream', async (request, reply) => {
    const user = requireUser(request); const input = parseConversationInput(request.body);
    const tracked = trackedStream(request, reply);
    if (!tracked) return;
    const { events, finish } = tracked;
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void currentUser(request).catch((error: unknown) => { events.send('error', publicError(error)); events.abort.abort(error); }).finally(() => { checking = false; });
    }, 1000);
    try {
      const result = await converse(user, input, events.signal, async (stage) => {
        await currentUser(request); events.signal.throwIfAborted(); events.send('progress', { stage });
      });
      // Session checks can wait behind a revocation. Re-read the saved target
      // with the same source and memory rules as JSON history before streaming.
      const reader = await currentUser(request);
      if (!(await conversationHistory(reader, input.project_id, { kind: 'answer', id: result.id })).items.length) throw scopeChanged();
      events.signal.throwIfAborted(); events.send('complete', result);
    } catch (error) { if (!events.signal.aborted) events.send('error', publicError(error)); }
    finally { clearInterval(timer); finish(); }
  });
}
