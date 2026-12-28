import { citationLocator } from '../components/citation.js';
import type { SearchHit } from '../types.js';
import type { Locator } from './types.js';

interface Query {
  query: string;
  searchMode: string;
  queryMode: string;
}
type Hit = SearchHit & { snippet?: string };
interface Results { items: Hit[]; retrieval?: { degraded: boolean } }

export function hitLocator(hit: Hit): Locator {
  return citationLocator({ ...hit, locator: hit.locator ?? {} });
}

/** Searches are scoped to a document. Cancellation also fences a fetch which has already resolved. */
export async function searchDocument(documentId: string, form: Query, signal: AbortSignal,
  request: (path: string, options: RequestInit) => Promise<Results>) {
  const params = new URLSearchParams({
    q: form.query.trim(), mode: form.searchMode, query_mode: form.queryMode, document_id: documentId,
  });
  const result = await request(`/search?${params}`, { signal });
  signal.throwIfAborted();
  return result;
}
