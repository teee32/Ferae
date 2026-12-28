import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { digest, normalizeSearch } from '../research/text.js';
import type { User } from '../types.js';
import { preferences, scope } from './access.js';
import { inherited, record, selection } from './lineage.js';
import { cue } from './privacy.js';
import { allowed, assemble, exact, type Used } from './rank.js';
import { read } from './read.js';
import { stale, type MemoryAudience, type MemoryTarget, type Settings } from './schema.js';
import { sourceDeadlines, validSource } from './sources.js';
import { insertItem } from './write.js';

export { memoryRequest, type MemoryRequest, type MemoryAudience, type MemoryTarget, type MemoryKind } from './schema.js';
export { unavailableTargets, hasMemoryTargets } from './lineage.js';

type Plan = MemoryAudience & {
  query: string;
  budget: number | (() => Promise<number>);
  inherited?: MemoryTarget[];
  purpose?: 'answer' | 'summary' | 'agent';
  fitsHint?: (text: string) => boolean;
};
type Capture = { question: string; target: MemoryTarget };
export type MemoryContext = {
  text?: string;
  languageHint?: boolean;
  state?: {
    userId: string; workspace: string; audience: MemoryAudience; version: number;
    capture: boolean; pins: Used[]; deadlines: string[];
  };
};

function permits(settings: Settings, audience: MemoryAudience) {
  return settings.enabled && audience.selection?.mode !== 'off'
    && settings.provider_revision_ids.includes(audience.providerRevisionId);
}

export async function checkSelection(user: User, audience: MemoryAudience, client?: PoolClient) {
  if (!audience.selection || audience.selection.mode === 'off') return;
  const check = async (tx: PoolClient) => {
    await scope(tx, user, audience.projectId, audience.selection?.agent_id);
    if (audience.selection?.mode !== 'selected') return;
    const settings = await preferences(user, tx, true);
    if (!permits(settings, audience)) throw stale();
    await exact(tx, user, selection(audience, settings), true);
  };
  return client ? check(client) : transaction(check);
}

/** Resolve an in-memory data section. Do not retain the question or place
 * this object in a durable task. Lazy capacity checks must finish outside of
 * a DB transaction, including on deployments with a small connection pool. */
export async function prepareMemory(user: User, options: Plan): Promise<MemoryContext> {
  // A fresh implicit call can proceed with zero memory, including when the
  // independently authorized research scope is archived. Never downgrade
  // a requested persona, selected pins, inherited context, or a later fence.
  const optional = !options.inherited?.length && !options.selection?.agent_id
    && (!options.selection?.mode || options.selection.mode==='auto');
  try { return await resolveContext(user, options, optional); }
  catch (error) {
    if (!optional) throw error;
    if (error instanceof HttpError && ['memory_not_found','memory_unavailable'].includes(error.code)) return {};
    const code = (error as {code?:string})?.code;
    if (code && ['55P03','57014','42P01','40001','40P01'].includes(code)) return {};
    throw error;
  }
}

async function resolveContext(user: User, options: Plan, optional: boolean): Promise<MemoryContext> {
  const { projectId, providerRevisionId, selection: request } = options;
  const audience = { projectId, providerRevisionId, selection: request };
  const parents = options.inherited ?? [];
  const explicit = request?.mode === 'selected';
  if (!parents.length && request?.mode === 'off') return {};
  const settings = await preferences(user);
  if (!permits(settings, audience)) {
    if (explicit) throw stale();
    if (request?.agent_id) await checkSelection(user, audience);
    if (parents.length) await transaction(client => inherited(client, user, parents, audience, settings));
    return {};
  }
  const capture = settings.auto_capture && (options.purpose ?? 'answer') === 'answer' && !!cue(options.query);
  const budget = typeof options.budget === 'function' ? await options.budget() : options.budget;
  return transaction(async client => {
    if (optional) await client.query(`SET LOCAL lock_timeout='750ms'`);
    const pins = await inherited(client, user, parents, audience, settings);
    let text: string | undefined;
    let languageHint: boolean | undefined;
    if (request?.agent_id) await scope(client, user, projectId, request.agent_id);
    if (options.purpose !== 'summary' && (budget > 0 || explicit)) {
      const data = await assemble(client, user, { ...selection(audience, settings), q: options.query,
        budget, mode: 'fulltext', fitsHint: options.fitsHint });
      text = data.text;
      languageHint = data.languageHint;
      for (const pin of data.pins) pins.set(pin.id, pin);
    }
    if (!pins.size && !capture) return {};
    return { text, languageHint, state: { userId:user.id, workspace:user.workspace_id, audience, version:settings.version, capture,
      pins: [...pins.values()].sort((a,b) => a.id.localeCompare(b.id)), deadlines:[] } };
  });
}

export function memoryDeadlines(context: MemoryContext): (string|null)[] {
  const state = context.state;
  return state ? [...state.pins.map(p => p.expires), ...state.deadlines] : [];
}

export async function checkMemory(client: PoolClient, user: User, context: MemoryContext) {
  const state = context.state;
  if (!state?.pins.length) return;
  const { audience } = state;
  if (state.userId !== user.id || state.workspace !== user.workspace_id) throw stale();
  const settings = await preferences(user, client, true);
  if (settings.version !== state.version || !permits(settings, audience)) throw stale();
  await scope(client, user, audience.projectId, audience.selection?.agent_id);
  const choice = selection(audience, settings);
  const deadlines: string[] = [];
  for (const pin of state.pins) {
    const value = await read(client, user, pin.id);
    if (value.row.version !== pin.version || (value.own ? null : value.share?.id) !== pin.shareId
      || !allowed(value, choice)) throw stale();
    deadlines.push(...await sourceDeadlines(client,value.row));
  }
  state.deadlines = deadlines;
  const times = memoryDeadlines(context).filter(Boolean);
  if (times.length && (await client.query('SELECT FROM unnest($1::timestamptz[]) d WHERE d<=clock_timestamp() LIMIT 1', [times])).rowCount)
    throw stale();
}
export async function verifyMemory(user: User, context: MemoryContext) {
  if (context.state?.pins.length) await transaction(client => checkMemory(client, user, context));
}

async function captureTurn(client: PoolClient, user: User, audience: MemoryAudience, turn: Capture): Promise<Used|null> {
  const candidate = cue(turn.question);
  const { kind, id } = turn.target;
  if (!candidate || (kind !== 'conversation' && kind !== 'message')) return null;
  const source = {kind,id} as const;
  const project_id = audience.projectId;
  const agent_id = audience.selection?.agent_id;
  if (!await validSource(client, user, { source,project_id:project_id ?? null }, true)) return null;
  const { origin, ...input } = candidate;
  let row = await insertItem(client, user, {
    input: { ...input,project_id,agent_id }, source, origin, confidence: origin === 'explicit' ? 90 : 55,
  });
  if (!row) {
    // Keep the original erasure dependency on a visible duplicate. An old
    // inaccessible source or expired row must not hide a fresh question
    // about other evidence. Do not copy or revive the old candidate.
    const { rows } = await client.query<{id:string;version:number}>(`SELECT id,version FROM memory_items
      WHERE user_id=$1 AND workspace_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid
        AND agent_id IS NOT DISTINCT FROM $4::uuid AND content_hash=$5 AND status IN ('pending','confirmed')`,
    [user.id,user.workspace_id,project_id,agent_id,digest(normalizeSearch(input.content))]);
    const prior = rows[0];
    if (!prior) return null;
    try {
      const { row: current } = await read(client, user, prior.id, 'read', true);
      if (current.version !== prior.version || current.expired) return null;
      row = prior;
    } catch (error) {
      if (error instanceof HttpError && error.code === 'memory_not_found') return null;
      throw error;
    }
  }
  return row ? { id:row.id,version:row.version,shareId:null,expires:null,relation:'capture',reason:'capture',tokens:0,position:0 } : null;
}

export async function saveMemoryUse(client: PoolClient, user: User, context: MemoryContext, targets: MemoryTarget[], capture?: Capture) {
  const state = context.state;
  if (!state) return;
  if (!targets.length || state.userId !== user.id || state.workspace !== user.workspace_id) throw stale();
  const pins = [...state.pins];
  if (capture && state.capture) {
    const settings = await preferences(user, client, true);
    if (settings.version === state.version && settings.auto_capture && permits(settings, state.audience)) {
      await scope(client, user, state.audience.projectId, state.audience.selection?.agent_id);
      if (!targets.some(t => t.kind === capture.target.kind && t.id === capture.target.id)) throw stale();
      const candidate = await captureTurn(client, user, state.audience, capture);
      if (candidate && !pins.some(p => p.id === candidate.id)) pins.push(candidate);
    }
  }
  await checkMemory(client, user, context);
  await record(client, user, state.audience, targets, pins);
  // An update to the frequency counter may itself have waited on another
  // transaction. Check time-sensitive sources after that wait as well.
  if (state.pins.length && memoryDeadlines(context).some(Boolean)) await checkMemory(client, user, context);
}
