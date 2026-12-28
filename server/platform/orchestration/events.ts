import { streamCorsHeaders } from '../../client-origins.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { projectReadSql } from '../../access.js';
import { requireUser } from '../../auth.js';
import { db } from '../../db.js';
import { HttpError } from '../../errors.js';
import { privateStreamHeaders } from '../../http-cache.js';
import { uuid } from '../../validation.js';
import { readableSources } from './access.js';
import type { AgentEvent, GroupStatus } from './types.js';

const pageSize = 200;
interface Reader { id: string; session: string; cursor: string }
interface Page { index: number; status: GroupStatus; items: AgentEvent[] }
interface Observer extends Reader { reply: FastifyReply; finish(): void; lastWrite: number }

function parseCursor(value: unknown = '0') {
  if (typeof value !== 'string' || !/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n)
    throw new HttpError(400, 'invalid_cursor', '无效的事件游标');
  return value;
}

/** One bounded, session-checked read per batch. Event records cannot carry
 * prompts, source text, model output, errors from adapters or private pins. */
async function pages(readers: Reader[]) {
  const result = await db.query<Page>(`SELECT q.ordinal::int-1 AS index,g.status,
      coalesce(events.items,'[]'::jsonb) AS items
    FROM unnest($1::uuid[],$2::uuid[],$3::bigint[]) WITH ORDINALITY AS q(id,session_id,cursor,ordinal)
    JOIN sessions s ON s.id=q.session_id AND s.revoked_at IS NULL AND s.expires_at>now()
    JOIN users u ON u.id=s.user_id AND u.active
    JOIN agent_groups g ON g.id=q.id AND g.user_id=u.id
    JOIN projects p ON p.id=g.project_id AND p.workspace_id=u.workspace_id
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(ev) ORDER BY ev.cursor::bigint) AS items FROM (
        SELECT e.cursor::text AS cursor,e.task_key,e.kind,e.stage,e.created_at
        FROM agent_events e WHERE e.group_id=g.id AND e.cursor>q.cursor
        ORDER BY e.cursor LIMIT $4
      ) ev
    ) events WHERE ${projectReadSql('p', 'u.id')} AND ${readableSources}`,
  [readers.map(r => r.id), readers.map(r => r.session), readers.map(r => r.cursor), pageSize + 1]);
  return new Map(result.rows.map(row => [row.index, row]));
}

function send(observer: Observer, event: string, data: unknown, cursor?: string) {
  const response = observer.reply.raw;
  if (response.writableEnded || response.destroyed || response.writableLength > 1024 * 1024) {
    observer.finish();
    return false;
  }
  response.write(`${cursor ? 'id: ' + cursor + '\n' : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  observer.lastWrite = Date.now();
  return true;
}

function deliver(observer: Observer, page?: Page) {
  if (!page) {
    send(observer, 'error', { code: 'access_changed' });
    return observer.finish();
  }
  for (const item of page.items.slice(0, pageSize)) {
    if (!send(observer, 'agent', item, item.cursor)) return;
    observer.cursor = item.cursor;
  }
  if (page.items.length <= pageSize && ['cancelled', 'succeeded', 'partial', 'failed'].includes(page.status)) {
    send(observer, 'complete', { id: observer.id, status: page.status });
    return observer.finish();
  }
  if (Date.now() - observer.lastWrite >= 15_000) {
    observer.reply.raw.write(': keep-alive\n\n');
    observer.lastWrite = Date.now();
  }
}

export function registerAgentEvents(app: FastifyInstance) {
  const observers = new Set<Observer>();
  let closing = false;
  let polling: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (closing || polling || !observers.size) return;
    polling = (async () => {
      const pending = [...observers];
      while (!closing && pending.length) {
        const batch = pending.splice(0, 64);
        const page = await pages(batch).catch(() => undefined);
        for (const [i, observer] of batch.entries()) {
          if (!observers.has(observer)) continue;
          if (page) deliver(observer, page.get(i));
          else {
            send(observer, 'error', { code: 'stream_failed' });
            observer.finish();
          }
        }
      }
    })().finally(() => { polling = undefined; });
  }, 500);
  timer.unref();
  app.addHook('preClose', async () => {
    closing = true;
    clearInterval(timer);
    for (const observer of observers) observer.finish();
    await polling;
  });

  for (const stream of [false, true]) app.get<{
    Params: { id: string }; Querystring: { cursor?: string };
  }>('/api/v1/agent-groups/:id/' + (stream ? 'events' : 'history'), async (request, reply) => {
    requireUser(request);
    const reader: Reader = {
      id: uuid(request.params.id), session: request.session!.id,
      cursor: parseCursor(stream ? request.headers['last-event-id'] ?? request.query.cursor : request.query.cursor),
    };
    const page = (await pages([reader])).get(0);
    if (!page) throw new HttpError(404, 'agent_group_not_found', '找不到任务组');
    if (!stream) return { items: page.items.slice(0, pageSize), has_more: page.items.length > pageSize };
    if (closing) throw new HttpError(503, 'server_stopping', '服务正在停止');
    reply.hijack();
    reply.raw.writeHead(200, {
      ...privateStreamHeaders, ...streamCorsHeaders(reply), 'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    reply.raw.flushHeaders();
    await new Promise<void>(resolve => {
      const observer: Observer = {
        ...reader, reply, lastWrite: Date.now(),
        finish() {
          if (!observers.delete(observer)) return;
          request.raw.off('aborted', observer.finish);
          reply.raw.off('close', observer.finish);
          if (!reply.raw.writableEnded) reply.raw.end();
          resolve();
        },
      };
      observers.add(observer);
      request.raw.once('aborted', observer.finish);
      reply.raw.once('close', observer.finish);
      if (reply.raw.destroyed) observer.finish();
      else deliver(observer, page);
    });
  });
}
