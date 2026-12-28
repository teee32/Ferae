import type { PoolClient } from '../db.js';
import { transaction } from '../db.js';
import { HttpError } from '../errors.js';
import { canonicalJson, digest } from '../research/text.js';
import { lockWriter } from '../runs/versions.js';
import type { User } from '../types.js';
import { hasLiteralCredential } from './execution/credentials.js';
import type { AgentPin, AgentRequest, TaskSpec } from './orchestration/types.js';

type Field = NonNullable<TaskSpec['handoff']>['fields'][number];
type Excerpt = NonNullable<TaskSpec['source_blocks']>[number];
type Source = NonNullable<AgentPin['sources']>[number];

const changed = () => new HttpError(409, 'agent_context_changed', '所选原文或交接内容不可用，请重新核对');
const check = (text: string) => {
  if (hasLiteralCredential(text)) {
    throw new HttpError(400, 'agent_sensitive_input', '所选内容包含疑似凭据，请移除后重新选择');
  }
};

// Both admission and dispatch run under the project's writer lock. Read
// exactly these blocks, without searching the rest of the selected documents.
async function select(
  client: PoolClient, user: User, project: string, spec: TaskSpec, initial: boolean,
) {
  const selections = spec.source_blocks ?? [];
  const sources = new Map<string, Source>();
  const excerpts: (Excerpt & { quote: string })[] = [];
  if (selections.length) {
    const { rows } = await client.query<Source & { id: string; text: string; content_hash: string }>(`
      SELECT b.id,b.text,b.content_hash,d.id AS document_id,r.id AS revision_id,i.fingerprint
      FROM project_documents pd JOIN documents d ON d.id=pd.document_id
      JOIN document_revisions r ON r.document_id=d.id
      JOIN document_indexes i ON i.revision_id=r.id
      JOIN source_blocks b ON b.revision_id=r.id AND b.document_id=d.id
      WHERE pd.project_id=$1 AND d.workspace_id=$2 AND b.id=ANY($3::uuid[])
        AND d.status='active' AND (NOT $4 OR r.id=d.current_revision_id)
      ORDER BY d.id,b.id FOR SHARE OF pd,d,r,i,b`,
    [project, user.workspace_id, selections.map(b => b.source_block_id), initial]);
    for (const block of selections) {
      const row = rows.find(r => r.id === block.source_block_id);
      if (!row || row.document_id !== block.document_id || row.revision_id !== block.revision_id ||
          row.content_hash !== block.content_hash || digest(row.text) !== block.content_hash) throw changed();
      const { document_id, revision_id, fingerprint } = row;
      sources.set(document_id, { document_id, revision_id, fingerprint });
      const quote = Array.from(row.text).slice(0, 1200).join('');
      check(quote);
      excerpts.push({ ...block, quote });
    }
  }
  const handoff: Partial<Record<Field, string>> & { version?: number } = {};
  if (spec.handoff) {
    const { version, fields } = spec.handoff;
    // There is no way to select suggestions, file grants or author identity.
    const { rows: [row] } = await client.query<Record<Field, string>>(`
      SELECT CASE WHEN 'decisions'=ANY($3::text[]) THEN decisions END AS decisions,
             CASE WHEN 'todos'=ANY($3::text[]) THEN todos END AS todos
      FROM project_handoffs WHERE project_id=$1 AND version=$2 FOR SHARE`, [project, version, fields]);
    if (!row) throw changed();
    handoff.version = version;
    for (const field of fields) {
      if (!row[field]) throw changed();
      check(row[field]);
      handoff[field] = row[field];
    }
  }
  const content = {
    ...(spec.source_blocks && { excerpts }),
    ...(spec.handoff && { handoff }),
  };
  const pins = [...sources.values()];
  return { content, pins, hash: digest(canonicalJson({ content, pins })) };
}

/** Store identities and a digest only. Never copy handoff text into a task. */
export async function pinSelection(
  client: PoolClient, user: User, project: string, spec: TaskSpec, pin: AgentPin,
) {
  if (!spec.source_blocks && !spec.handoff) return;
  const { pins, hash } = await select(client, user, project, spec, true);
  if (pins.length) pin.sources = pins;
  pin.selection_digest = hash;
}

export async function selectedContext({ user, project_id, task, pin, signal }: AgentRequest) {
  if (!task.source_blocks && !task.handoff) return {};
  return transaction(async client => {
    signal.throwIfAborted();
    await lockWriter(client, user.id, project_id);
    const { content, hash } = await select(client, user, project_id, task, false);
    if (hash !== pin.selection_digest) throw changed();
    return content;
  });
}
