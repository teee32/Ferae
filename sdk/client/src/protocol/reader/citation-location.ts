import type { Locator, SourceBlock } from './types.js';

const nativeFields = ['type','revision_id','page','rects','href','cfi','path','start','end','start_line','end_line'] as const;
const normalize = (value: string) => value.replace(/\s+/gu, ' ').trim();

/** A surviving block ID cannot authorize silently moving an old citation. */
export function matchesSavedCitation(locator: Locator, block: SourceBlock): boolean {
  if (typeof locator.source_revision_id === 'string' && locator.source_revision_id !== block.revision_id) return false;
  for (const field of nativeFields) {
    if (locator[field] === undefined) continue;
    const value = field === 'revision_id' ? block.locator.revision_id ?? block.revision_id : block.locator[field];
    if (JSON.stringify(locator[field]) !== JSON.stringify(value)) return false;
  }
  return typeof locator.quote !== 'string' || normalize(block.text).includes(normalize(locator.quote));
}
