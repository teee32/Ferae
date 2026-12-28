import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sha as fingerprint } from './work-client.mjs';
import { downloadSource, hash, maxBytes, validateSource } from './native-files.mjs';

// Public project artifacts have their own ACL and ledger. This adapter is
// structural to accept any compatible implementation of the public API.
const uuid = z.string().uuid();
const version = z.object({
  project_id: uuid, artifact_id: uuid, id: uuid, kind: z.string(), sha256: hash,
  byte_size: z.number().int().nonnegative(), input_version_ids: z.array(uuid),
});
const ticket = z.object({
  id: uuid, project_id: uuid, artifact_id: uuid, base_version_id: uuid, base_sha256: hash,
  filename: z.enum(['source.md', 'source.ipynb']),
});
export type ProjectTicket = z.infer<typeof ticket>;
export interface ProjectClient {
  get(path: string): Promise<unknown>;
  content(id: string): Promise<Response>;
  save(target: { project_id: string; kind: string; artifact_id: string; expected_version_id: string; input_version_ids: string[] },
    source: Buffer, key: string): Promise<unknown>;
}
function file(kind: string) {
  if (['markdown', 'md'].includes(kind)) return 'source.md';
  if (['ipynb', 'notebook', 'jupyter'].includes(kind)) return 'source.ipynb';
  throw Error('FORMAT_MISMATCH');
}

export async function checkoutProject(api: ProjectClient, versionId: string) {
  const base = version.parse(await api.get('/artifact-versions/' + uuid.parse(versionId)));
  if (base.id !== versionId.toLowerCase()) throw Error('INVALID_HANDOFF');
  const filename = file(base.kind);
  if (base.byte_size > maxBytes) throw Error('SOURCE_TOO_LARGE');
  const source = await downloadSource(await api.content(base.id));
  if (source.length !== base.byte_size || fingerprint(source) !== base.sha256) throw Error('SOURCE_CHANGED');
  validateSource(filename, source);
  const receipt: ProjectTicket = { id: randomUUID(), project_id: base.project_id, artifact_id: base.artifact_id,
    base_version_id: base.id, base_sha256: base.sha256, filename };
  return { receipt, source };
}

export async function returnProject(api: ProjectClient, record: ProjectTicket, source: Buffer) {
  const pin = ticket.parse(record);
  const base = version.parse(await api.get('/artifact-versions/' + pin.base_version_id));
  if (base.id !== pin.base_version_id || base.project_id !== pin.project_id || base.artifact_id !== pin.artifact_id || base.sha256 !== pin.base_sha256
      || file(base.kind) !== pin.filename) throw Error('INVALID_HANDOFF');
  if (source.length > maxBytes) throw Error('SOURCE_TOO_LARGE');
  validateSource(pin.filename, source);
  const sha = fingerprint(source);
  const bound = (input: unknown) => {
    const result = version.parse(input);
    if (result.artifact_id !== pin.artifact_id || result.project_id !== pin.project_id || result.kind !== base.kind)
      throw Error('INVALID_HANDOFF');
    return result;
  };
  const head = async () => bound(await api.get('/artifacts/' + pin.artifact_id));
  const current = await head();
  if (sha === base.sha256 || sha === current.sha256) return { outcome: 'unchanged', head: current };
  // Never rebase a user's changes onto a newer head. The original working
  // copy and its receipt stay available for an explicit three-way merge.
  try {
    const saved = await api.save({
      project_id: pin.project_id, kind: base.kind, artifact_id: pin.artifact_id,
      expected_version_id: base.id, input_version_ids: base.input_version_ids,
    }, source, 'native-' + pin.id + '-' + sha);
    const published = bound(saved);
    if (published.sha256 !== sha || published.byte_size !== source.length) throw Error('SOURCE_CHANGED');
    return { outcome: 'published', head: published };
  } catch (reason) {
    if ((reason as { code?: string }).code !== 'version_conflict') throw reason;
    const latest = await head();
    return { outcome: latest.sha256 === sha ? 'unchanged' : 'conflict', head: latest };
  }
}
