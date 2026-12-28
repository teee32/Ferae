export interface Locator { [key: string]: unknown }
export interface Citation {
  id?: string | undefined; source_block_id?: string | undefined; document_id: string;
  revision_id?: string | undefined; title?: string | undefined; document_title?: string | undefined;
  text?: string | undefined; content?: string | undefined; locator: Locator;
}
export interface SearchHit extends Citation { score?: number | undefined; kind?: string | undefined; source?: string | undefined; heading?: string | undefined }
