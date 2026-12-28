import type { PoolClient } from '../db.js';
import { matchesInputs, type Dependency } from '../research/conversation-sources.js';
import { inputPermissions } from '../research/input-access.js';
import { digest } from '../research/text.js';
import type { SourceBlock } from '../research/types.js';
import type { User } from '../types.js';
import { validSource, type SourceRef } from './sources.js';

type Candidate = SourceRef & {id:string};
type Saved = {id:string;deps:Dependency[]|null};
type Current = SourceBlock & {content_hash:string;source_fingerprint:string|null};

// Pre-ranking only. For one user and scope, resolve many independent turns
// against a single permission graph. An unreadable input excludes the whole
// turn, never its neighbours. Selected items are checked again under locks.
async function turns(client: PoolClient, user: User, project: string|null, entries: Candidate[], allowed: string[]) {
  const conversations: string[] = [], messages: string[] = [];
  const refs = new Map<string,Dependency[]>();
  for (const entry of entries) {
    const src = entry.source;
    if (src.kind==='conversation') conversations.push(src.id);
    if (src.kind==='message') messages.push(src.id);
    if (src.kind==='block' && project) refs.set(entry.id,[src]);
  }
  if (conversations.length || messages.length) {
    const {rows} = await client.query<Saved>(`SELECT 'conversation:'||id AS id,input_dependencies AS deps FROM research_conversations
        WHERE id=ANY($1) AND user_id=$3 AND context_project_id IS NOT DISTINCT FROM $4::uuid
          AND project_id IS NOT DISTINCT FROM $4::uuid
      UNION ALL SELECT 'message:'||m.id,m.evidence_dependencies FROM research_messages m JOIN research_threads t ON t.id=m.thread_id
        WHERE m.id=ANY($2) AND t.user_id=$3 AND t.project_id=$4 AND m.status='succeeded' AND m.role='assistant'`,
    [conversations,messages,user.id,project]);
    const saved = new Map(rows.map(r=>[r.id,r.deps]));
    for (const {id,source} of entries) {
      if (source.kind!=='conversation' && source.kind!=='message') continue;
      const deps = saved.get(source.kind+':'+source.id);
      if (deps?.length) refs.set(id,deps);
    }
  }
  if (!refs.size) return;
  const inputs = [...refs.values()].flat();
  const permitted = await inputPermissions(client,user,project ?? undefined,inputs,false,
    new Set(inputs.map(s=>s.revision_id)),false);
  const ids = new Set<string>();
  for (const [id,deps] of refs) {
    if (!deps.every(permitted)) { refs.delete(id); continue; }
    for (const dep of deps) ids.add(dep.source_block_id);
  }
  if (!ids.size) return;
  const {rows} = await client.query<Current>(`SELECT b.id,b.document_id,b.revision_id,b.text,b.heading,b.locator,b.content_hash,
      i.fingerprint AS source_fingerprint FROM source_blocks b LEFT JOIN document_indexes i ON i.revision_id=b.revision_id
    WHERE b.id=ANY($1)`,[[...ids]]);
  const byId = new Map(rows.map(b=>[b.id,b]));
  const matches = matchesInputs(rows);
  for (const {id,source} of entries) {
    if (!refs.get(id)?.every(matches)) continue;
    if (source.kind==='block') {
      const block = byId.get(source.source_block_id);
      if (!block || block.source_fingerprint!==source.source_fingerprint || block.content_hash!==source.content_hash
        || digest(block.text)!==block.content_hash) continue;
    }
    allowed.push(id);
  }
}

export async function visibleSources(client: PoolClient, user: User, entries: Candidate[]) {
  const allowed: string[] = [];
  const groups = new Map<string|null,Candidate[]>();
  for (const entry of entries) {
    if (['block','conversation','message'].includes(entry.source.kind)) {
      const list = groups.get(entry.project_id) ?? [];
      list.push(entry);
      groups.set(entry.project_id,list);
    } else if (await validSource(client,user,entry,false)) allowed.push(entry.id);
  }
  for (const [project,group] of groups)
    for (let i=0;i<group.length;i+=128) await turns(client,user,project,group.slice(i,i+128),allowed);
  return allowed;
}
