import type { Citation, Locator } from '../types.js';
/** Preserve the indexed source revision separately from a compiled PDF asset. */
export function citationLocator(citation: Citation & { source?: string | undefined }): Locator {
  const locator: Locator = { ...citation.locator };
  if (citation.source === 'annotation') delete locator.source_block_id;
  else if (citation.source_block_id) locator.source_block_id = citation.source_block_id;
  if (citation.revision_id) locator.source_revision_id = citation.revision_id;
  locator.revision_id = citation.locator.revision_id ?? citation.revision_id;
  return locator;
}
