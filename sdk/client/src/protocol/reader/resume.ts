import type { Locator, ReaderDocument } from './types.js';

const LATEX_FORMATS = new Set(['tex', 'latex', 'zip']);

/**
 * The compiled-PDF tab of a LaTeX source reports locations on the derived PDF
 * revision and names the source it was built from. Returns that source when it
 * is still a readable LaTeX revision, so a saved position reopens the LaTeX
 * reader on its PDF tab instead of the bare derived file.
 */
export function latexSourceRevision(document: ReaderDocument, locator: Locator | null | undefined): string | undefined {
  const source = locator?.source_revision_id;
  if (!locator || locator.type !== 'pdf' || typeof source !== 'string' || source === locator.revision_id) return undefined;
  if (!LATEX_FORMATS.has(document.format.toLowerCase())) return undefined;
  const revision = document.revisions.find(item => item.id === source);
  if (!revision || revision.mime === 'application/pdf' || revision.filename.endsWith('.pdf')) return undefined;
  return source;
}
