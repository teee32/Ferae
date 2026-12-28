import { z } from 'zod';
import { invoke } from '../workbench/agent.js';
import { getProject } from '../access.js';
import type { User } from '../types.js';
import { search, type RetrievalInfo } from './search.js';
import { inProject, pinCitations } from './science/evidence.js';

// Bind identity and project on the server. Never give a standalone workbench
// token access to Reading or cache a copy of a private quote in another store.
const evidence = {
  name: 'project_evidence',
  description: '检索项目，在原文锁下核对修订、引文与定位',
  schema: z.strictObject({ query: z.string().min(1).max(1000) }),
  async run({ user, projectId }: { user: User; projectId: string }, { query }: { query: string }) {
    let retrieval: RetrievalInfo | undefined;
    const hits = await search(user, {
      q: query,
      project_id: projectId,
      query_mode: 'question',
      mode: 'fulltext',
      annotations: false,
      onRetrievalInfo: (info) => {
        retrieval = info;
      },
    });
    const citations = hits.map((hit) => ({
      document_id: hit.document_id,
      revision_id: hit.revision_id,
      source_block_id: hit.id,
      quote: hit.text,
      locator: { ...hit.locator },
    }));
    const items = await inProject(user, projectId, false, (scope) => pinCitations(scope, citations));
    return { items, retrieval };
  },
};

export function projectEvidence(user: User, projectId: string, query: string) {
  return invoke(evidence, { user, projectId }, { query }, async () => {
    await getProject(user, projectId);
  });
}
