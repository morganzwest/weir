// The knowledge sources an agent may be given (FR-40, FR-50, D-120, D-121). The default catalogue
// reads `knowledge_sources` (T3.6); tests can pass their own.

import { knowledgeSources, type Tx, type WorkspaceId } from '@weir/db';
import { and, asc, eq, isNull } from 'drizzle-orm';

/** A row of the "Knowledge it can read" card (agents-pages §2.5). */
export interface AgentKnowledgeSource {
  id: string;
  name: string;
  /** `upload`, `plugin` or `live` (D-22, D-23). */
  kind: string;
  plugin: string | null;
  /** Null while unknown (not indexed yet, or a live source). */
  chunkCount: number | null;
}

/** The workspace's knowledge sources that are not deleted, by name. Runs in the caller's tx. */
export interface AgentKnowledgeCatalog {
  list(tx: Tx, workspaceId: WorkspaceId): Promise<AgentKnowledgeSource[]>;
}

/** No knowledge sources at all (tests). */
export const noKnowledgeSources: AgentKnowledgeCatalog = {
  list: async () => [],
};

/** The workspace's sources that are not deleted, by name; chunk counts only once indexed. */
export const workspaceKnowledgeSources: AgentKnowledgeCatalog = {
  list: async (tx, workspaceId) => {
    const rows = await tx
      .select({
        id: knowledgeSources.id,
        name: knowledgeSources.name,
        kind: knowledgeSources.kind,
        plugin: knowledgeSources.plugin,
        status: knowledgeSources.status,
        chunkCount: knowledgeSources.chunkCount,
      })
      .from(knowledgeSources)
      .where(and(eq(knowledgeSources.workspaceId, workspaceId), isNull(knowledgeSources.deletedAt)))
      .orderBy(asc(knowledgeSources.name), asc(knowledgeSources.id));
    return rows.map(({ status, chunkCount, ...row }) => ({
      ...row,
      chunkCount: row.kind === 'live' || status !== 'indexed' ? null : chunkCount,
    }));
  },
};
