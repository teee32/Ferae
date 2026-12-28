import { canonicalJson, digest } from './text.js';
import type { Evidence, SourceBlock } from './types.js';

// The model controls citation selection, never the authorization boundary.
// Earlier threads saved full quoted evidence. New private dependencies don't
// duplicate the text of up to twelve blocks in every subsequent turn.
interface PromptInput {
  source_block_id: string;
  document_id: string;
  revision_id: string;
  fingerprint: string;
}
export type Dependency = PromptInput | Evidence;
const fingerprint = (block: SourceBlock) => digest(canonicalJson([block.text, block.heading, block.locator]));
export function promptInputs(blocks: SourceBlock[]): PromptInput[] {
  return blocks.map(block => ({
    source_block_id: block.id, document_id: block.document_id, revision_id: block.revision_id,
    fingerprint: fingerprint(block),
  }));
}

export function matchesInputs(current: SourceBlock[]) {
  const blocks = new Map(current.map(block => [block.id, block]));
  const hashes = new Map<string, string>();
  return (entry: Dependency) => {
    const block = blocks.get(entry.source_block_id);
    if (!block || block.document_id !== entry.document_id || block.revision_id !== entry.revision_id) return false;
    if ('fingerprint' in entry) {
      if (!hashes.has(block.id)) hashes.set(block.id, fingerprint(block));
      return hashes.get(block.id) === entry.fingerprint;
    }
    return block.text === entry.quote && canonicalJson(block.locator) === canonicalJson(entry.locator);
  };
}
