// Reads for the Knowledge page (agents-pages §6, D-121): the workspace's sources (not removed, by
// name) with their files, the agents that read them and the files that failed in the last pass,
// and the organisation's embedding model. Every member reads them. A source whose chunks are of
// more than one model, or not of the model indexing would use now, needs a re-index (D-128). A
// SharePoint source also shows its sync (D-250): status, the last failure's code, the site and what
// it reads, when it last synced and the counts of the last round; never the connection's secret.

import {
  agentKnowledge,
  agents,
  type KnowledgeSourceId,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSharepoint,
  knowledgeSources,
  type OrgId,
  orgSettings,
  providerCredentials,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { builtInEmbeddingsUrl } from '@weir/knowledge/local';
import {
  BUILT_IN_EMBEDDING_PROVIDER,
  chooseEmbeddingModel,
  EMBEDDING_PROVIDERS,
  type EmbeddingChoice,
  type EmbeddingProviderId,
  type EmbeddingSetting,
  embeddingModelKey,
  type KnowledgeAgentRef,
  type KnowledgeDocumentError,
  type KnowledgeDocumentRow,
  type KnowledgeDocumentStatus,
  type KnowledgeEmbeddingView,
  type KnowledgeSourceKind,
  type KnowledgeSourceRow,
  type KnowledgeSourceStatus,
  type KnowledgeSyncView,
  SHAREPOINT_PLUGIN,
  type SharepointSyncError,
  type SharepointSyncStats,
  type SharepointSyncStatus,
} from '@weir/schemas';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { assertKnowledgeWorkspace, type KnowledgeActor } from './access';

/** The organisation's embedding setting, or null for automatic. Runs in the caller's tx. */
export async function readEmbeddingSetting(tx: Tx, orgId: OrgId): Promise<EmbeddingSetting | null> {
  const [row] = await tx
    .select({ provider: orgSettings.embeddingProvider, model: orgSettings.embeddingModel })
    .from(orgSettings)
    .where(eq(orgSettings.orgId, orgId));
  return row?.provider && row.model
    ? { provider: row.provider as EmbeddingProviderId, model: row.model }
    : null;
}

/** The setting, what indexing would use now and the connected choices. Runs in the caller's tx. */
async function embeddingState(tx: Tx, orgId: OrgId): Promise<KnowledgeEmbeddingView> {
  const setting = await readEmbeddingSetting(tx, orgId);
  const connected = await tx
    .select({ provider: providerCredentials.provider })
    .from(providerCredentials)
    .where(and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.status, 'connected')));
  const set = new Set<string>(connected.map((c) => c.provider));
  // D-318: the built-in model is usable whenever the embeddings container is configured.
  if (builtInEmbeddingsUrl()) set.add(BUILT_IN_EMBEDDING_PROVIDER);
  const available: EmbeddingProviderId[] = EMBEDDING_PROVIDERS.filter((p) => set.has(p));
  return { setting, effective: chooseEmbeddingModel(setting, set), available };
}

/**
 * D-128: an upload that is not indexing needs a re-index when its chunks are of several models,
 * or of a model other than the one indexing would use now (when one is usable). Keyword-only
 * chunks (null model, D-207) count as a model of their own, so a keyword-only source needs a
 * re-index once a provider with embeddings is usable.
 */
function needsReindex(
  source: { kind: string; status: string },
  models: readonly (string | null)[],
  effective: EmbeddingChoice | null,
): boolean {
  if (source.kind === 'live' || source.status === 'indexing' || models.length === 0) {
    return false;
  }
  if (models.length > 1) return true;
  return effective !== null && models[0] !== embeddingModelKey(effective.provider, effective.model);
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;

function syncStats(raw: Record<string, number>): SharepointSyncStats {
  return {
    added: count(raw.added),
    updated: count(raw.updated),
    removed: count(raw.removed),
    noAccess: count(raw.noAccess),
    skipped: count(raw.skipped),
  };
}

/** The sync part of SharePoint rows, by source ID. Never selects the sealed secret. */
async function syncViews(
  tx: Tx,
  ids: readonly KnowledgeSourceId[],
): Promise<Map<string, KnowledgeSyncView>> {
  const rows = await tx
    .select({
      sourceId: knowledgeSharepoint.sourceId,
      status: knowledgeSharepoint.syncStatus,
      error: knowledgeSharepoint.syncError,
      siteName: knowledgeSharepoint.siteName,
      siteUrl: knowledgeSharepoint.siteUrl,
      targets: knowledgeSharepoint.targets,
      lastSyncedAt: knowledgeSharepoint.lastSyncedAt,
      nextSyncAt: knowledgeSharepoint.nextSyncAt,
      stats: knowledgeSharepoint.stats,
    })
    .from(knowledgeSharepoint)
    .where(inArray(knowledgeSharepoint.sourceId, ids));
  return new Map(
    rows.map((row) => [
      row.sourceId,
      {
        plugin: SHAREPOINT_PLUGIN,
        status: row.status as SharepointSyncStatus,
        error: row.error as SharepointSyncError | null,
        siteName: row.siteName,
        siteUrl: row.siteUrl,
        targets: row.targets.map((t) => ({
          libraryName: typeof t.libraryName === 'string' ? t.libraryName : '',
          folderPath: typeof t.folderPath === 'string' ? t.folderPath : null,
        })),
        lastSyncedAt: row.lastSyncedAt,
        nextSyncAt: row.nextSyncAt,
        stats: syncStats(row.stats),
      },
    ]),
  );
}

/** D-207: every chunk of the source was indexed with no embedding provider. */
function isKeywordOnly(models: readonly (string | null)[]): boolean {
  return models.length > 0 && models.every((m) => m === null);
}

/** The Knowledge sources table, ordered by name. */
export async function listKnowledgeSources(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
): Promise<KnowledgeSourceRow[]> {
  assertKnowledgeWorkspace(actor, workspaceId);
  return withTenant(actor.tenant, async (tx) => {
    const sources = await tx
      .select({
        id: knowledgeSources.id,
        name: knowledgeSources.name,
        kind: knowledgeSources.kind,
        plugin: knowledgeSources.plugin,
        status: knowledgeSources.status,
        progress: knowledgeSources.progress,
        docCount: knowledgeSources.docCount,
        chunkCount: knowledgeSources.chunkCount,
        embeddingModel: knowledgeSources.embeddingModel,
        lastSyncedAt: knowledgeSources.lastSyncedAt,
        createdAt: knowledgeSources.createdAt,
      })
      .from(knowledgeSources)
      .where(and(eq(knowledgeSources.workspaceId, workspaceId), isNull(knowledgeSources.deletedAt)))
      .orderBy(asc(knowledgeSources.name), asc(knowledgeSources.id));
    if (sources.length === 0) return [];
    const ids = sources.map((s) => s.id);
    const documents = await tx
      .select({
        id: knowledgeDocuments.id,
        sourceId: knowledgeDocuments.sourceId,
        title: knowledgeDocuments.title,
        externalId: knowledgeDocuments.externalId,
        path: knowledgeDocuments.path,
        mediaType: knowledgeDocuments.mediaType,
        sizeBytes: knowledgeDocuments.sizeBytes,
        status: knowledgeDocuments.status,
        error: knowledgeDocuments.error,
        chunkCount: knowledgeDocuments.chunkCount,
      })
      .from(knowledgeDocuments)
      .where(inArray(knowledgeDocuments.sourceId, ids))
      .orderBy(asc(knowledgeDocuments.title), asc(knowledgeDocuments.id));
    const readers = await tx
      .select({ sourceId: agentKnowledge.sourceId, id: agents.id, name: agents.name })
      .from(agentKnowledge)
      .innerJoin(agents, eq(agents.id, agentKnowledge.agentId))
      .where(and(inArray(agentKnowledge.sourceId, ids), isNull(agents.deletedAt)))
      .orderBy(asc(agents.name));
    const docsBy = new Map<string, KnowledgeDocumentRow[]>();
    for (const { sourceId, externalId, path, ...doc } of documents) {
      const list = docsBy.get(sourceId) ?? [];
      list.push({
        ...doc,
        // A synced file shows where it is in SharePoint, not its `<library>/<item>` key.
        fileName: path ?? externalId,
        status: doc.status as KnowledgeDocumentStatus,
        error: doc.error as KnowledgeDocumentError | null,
      });
      docsBy.set(sourceId, list);
    }
    const chunkModels = await tx
      .select({ sourceId: knowledgeChunks.sourceId, model: knowledgeChunks.embeddingModel })
      .from(knowledgeChunks)
      .where(inArray(knowledgeChunks.sourceId, ids))
      .groupBy(knowledgeChunks.sourceId, knowledgeChunks.embeddingModel);
    const modelsBy = new Map<string, (string | null)[]>();
    for (const { sourceId, model } of chunkModels) {
      modelsBy.set(sourceId, [...(modelsBy.get(sourceId) ?? []), model]);
    }
    const { effective } = await embeddingState(tx, actor.tenant.orgId);
    const syncs = await syncViews(
      tx,
      sources.filter((s) => s.kind === 'plugin').map((s) => s.id),
    );
    const usedBy = new Map<string, KnowledgeAgentRef[]>();
    for (const { sourceId, ...agent } of readers) {
      usedBy.set(sourceId, [...(usedBy.get(sourceId) ?? []), agent]);
    }
    return sources.map(({ lastSyncedAt, createdAt, ...source }) => {
      const docs = docsBy.get(source.id) ?? [];
      return {
        ...source,
        kind: source.kind as KnowledgeSourceKind,
        status: source.status as KnowledgeSourceStatus,
        failedCount: docs.filter((d) => d.status === 'failed').length,
        needsReindex: needsReindex(source, modelsBy.get(source.id) ?? [], effective),
        keywordOnly: isKeywordOnly(modelsBy.get(source.id) ?? []),
        usedBy: usedBy.get(source.id) ?? [],
        updatedAt: lastSyncedAt ?? createdAt,
        sync: syncs.get(source.id) ?? null,
        documents: docs,
      };
    });
  });
}

/** The embedding card: the setting, what indexing would use now, and the connected choices. */
export async function knowledgeEmbeddingView(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
): Promise<KnowledgeEmbeddingView> {
  assertKnowledgeWorkspace(actor, workspaceId);
  const { orgId } = actor.tenant;
  return withTenant(actor.tenant, (tx) => embeddingState(tx, orgId));
}
