// Knowledge sources service (SPEC FR-50, FR-51, FR-54, D-12, D-95, D-121): add an uploaded source,
// re-index it, remove it, and the organisation's embedding model. Uploads are checked here (type
// by signature, size, count, workspace total) before anything is stored; the files are kept as
// `bytea` and one `knowledge.ingest` job per document is sent in the same transaction, so a job
// exists only if the source does. Every change writes its ledger entry in that transaction and
// wakes the workspace's `knowledge` live topic. Summaries name no person and no file content.

import { createHash } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import {
  agentKnowledge,
  agents,
  isId,
  type JobQueue,
  jobQueue,
  type KnowledgeDocumentId,
  type KnowledgeSourceId,
  knowledgeDocuments,
  knowledgeSharepoint,
  knowledgeSources,
  newId,
  organisations,
  orgSettings,
  providerCredentials,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { builtInEmbeddingsUrl } from '@weir/knowledge/local';
import { append } from '@weir/ledger';
import {
  BUILT_IN_EMBEDDING_LABEL,
  BUILT_IN_EMBEDDING_PROVIDER,
  Conflict,
  detectUploadType,
  documentTitle,
  type EmbeddingSetting,
  embeddingSettingSchema,
  KNOWLEDGE_COPY,
  KNOWLEDGE_LIMITS,
  type KnowledgeMediaType,
  knowledgeSourceNameSchema,
  NotFound,
  PROVIDER_LABELS,
  QUEUE_NAMES,
  UPLOAD_REJECTION_COPY,
  ValidationFailed,
  workspaceChannel,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { recordAgentVersion } from '../agents/versions';
import { assertKnowledgeWorkspace, type KnowledgeActor } from './access';
import { readEmbeddingSetting } from './query';

export interface KnowledgeDeps {
  /** Defaults to the pg-boss producer of @weir/db. */
  queue?: JobQueue;
}

export interface KnowledgeUpload {
  name: string;
  bytes: Uint8Array;
}

export interface AddKnowledgeSourceInput {
  name: string;
  files: readonly KnowledgeUpload[];
}

const UNIQUE_VIOLATION = '23505';

function pgCode(error: unknown): { code?: string; constraint?: string } {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

function assertSourceId(sourceId: string): asserts sourceId is KnowledgeSourceId {
  if (!isId('ks', sourceId)) throw new NotFound(KNOWLEDGE_COPY.notFound);
}

const fail = (path: string, message: string) =>
  new ValidationFailed('The source could not be added.', [{ path, message }]);

const notify = (tx: Tx, workspaceId: WorkspaceId, sourceId: KnowledgeSourceId) =>
  tx.execute(
    sql`select pg_notify(${workspaceChannel(workspaceId)}, ${JSON.stringify({ t: 'knowledge', id: sourceId })})`,
  );

async function sendJobs(
  tx: Tx,
  queue: JobQueue,
  sourceId: KnowledgeSourceId,
  documentIds: readonly KnowledgeDocumentId[],
  generation: number,
): Promise<void> {
  for (const documentId of documentIds) {
    await queue.send(tx, QUEUE_NAMES.knowledgeIngest, { sourceId, documentId, generation });
  }
}

interface CheckedFile {
  fileName: string;
  title: string;
  mediaType: KnowledgeMediaType;
  bytes: Uint8Array;
  checksum: string;
}

/** Type, size and count checks on an upload (D-121); duplicates (same bytes) are stored once. */
function checkFiles(files: readonly KnowledgeUpload[]): CheckedFile[] {
  if (files.length === 0) throw fail('files', KNOWLEDGE_COPY.noFiles);
  if (files.length > KNOWLEDGE_LIMITS.maxFiles) throw fail('files', KNOWLEDGE_COPY.tooManyFiles);
  const total = files.reduce((sum, f) => sum + f.bytes.byteLength, 0);
  if (total > KNOWLEDGE_LIMITS.maxUploadBytes) throw fail('files', KNOWLEDGE_COPY.uploadTooLarge);
  const checked: CheckedFile[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const detected = detectUploadType(file.name, file.bytes);
    if (!detected.ok) throw fail('files', UPLOAD_REJECTION_COPY[detected.reason](file.name));
    const checksum = createHash('sha256').update(file.bytes).digest('hex');
    if (seen.has(checksum)) continue;
    seen.add(checksum);
    checked.push({
      fileName: file.name,
      title: documentTitle(file.name),
      mediaType: detected.mediaType,
      bytes: file.bytes,
      checksum,
    });
  }
  return checked;
}

/** Adds an uploaded source and queues its documents for indexing (FR-50, FR-51). */
export async function addKnowledgeSource(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  input: AddKnowledgeSourceInput,
  deps: KnowledgeDeps = {},
): Promise<{ id: KnowledgeSourceId }> {
  authorize(actor, 'knowledge:write');
  assertKnowledgeWorkspace(actor, workspaceId);
  const name = knowledgeSourceNameSchema.safeParse(input.name);
  if (!name.success)
    throw fail('name', name.error.issues[0]?.message ?? KNOWLEDGE_COPY.nameRequired);
  const files = checkFiles(input.files);
  const queue = deps.queue ?? jobQueue;
  const { tenant } = actor;
  return span('knowledge.add', { orgId: tenant.orgId, workspaceId }, async () => {
    try {
      return await withTenant(tenant, async (tx) => {
        // One add at a time per workspace, so the limits below cannot be raced past.
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
          .for('update');
        const [usage] = await tx
          .select({
            sources: sql<number>`(select count(*)::int from knowledge_sources
                                   where workspace_id = ${workspaceId} and deleted_at is null)`,
            // Stored bytes only: a synced file that was not read keeps its size but no content.
            bytes: sql<number>`(select coalesce(sum(size_bytes), 0)::bigint from knowledge_documents
                                 where workspace_id = ${workspaceId} and content is not null)`,
          })
          .from(organisations)
          .where(eq(organisations.id, tenant.orgId));
        if ((usage?.sources ?? 0) >= KNOWLEDGE_LIMITS.maxSources) {
          throw fail('name', KNOWLEDGE_COPY.tooManySources);
        }
        const adding = files.reduce((sum, f) => sum + f.bytes.byteLength, 0);
        if (Number(usage?.bytes ?? 0) + adding > KNOWLEDGE_LIMITS.maxWorkspaceBytes) {
          throw fail('files', KNOWLEDGE_COPY.workspaceFull);
        }
        const id = newId('ks');
        await tx.insert(knowledgeSources).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          name: name.data,
          docCount: files.length,
          createdBy: tenant.userId ?? null,
        });
        const documentIds: KnowledgeDocumentId[] = [];
        for (const file of files) {
          const documentId = newId('kdoc');
          documentIds.push(documentId);
          await tx.insert(knowledgeDocuments).values({
            id: documentId,
            orgId: tenant.orgId,
            workspaceId,
            sourceId: id,
            externalId: file.fileName,
            title: file.title,
            checksum: file.checksum,
            mediaType: file.mediaType,
            sizeBytes: file.bytes.byteLength,
            content: file.bytes,
            createdBy: tenant.userId ?? null,
          });
        }
        await sendJobs(tx, queue, id, documentIds, 1);
        await append(tx, tenant, {
          workspaceId,
          type: 'knowledge.added',
          actor: tenant.actor,
          subject: { kind: 'knowledge', id },
          summary: `${name.data} added: ${files.length} ${files.length === 1 ? 'file' : 'files'}`,
          payload: {
            documents: files.map((f, i) => ({
              id: documentIds[i],
              title: f.title,
              mediaType: f.mediaType,
              sizeBytes: f.bytes.byteLength,
              checksum: f.checksum,
            })),
          },
        });
        await notify(tx, workspaceId, id);
        return { id };
      });
    } catch (error) {
      const { code, constraint } = pgCode(error);
      if (code === UNIQUE_VIOLATION && constraint === 'knowledge_sources_workspace_name_unique') {
        throw new Conflict(KNOWLEDGE_COPY.nameTaken, { cause: error });
      }
      throw error;
    }
  });
}

async function lockSource(tx: Tx, workspaceId: WorkspaceId, sourceId: KnowledgeSourceId) {
  const [source] = await tx
    .select({
      id: knowledgeSources.id,
      name: knowledgeSources.name,
      kind: knowledgeSources.kind,
      generation: knowledgeSources.indexGeneration,
    })
    .from(knowledgeSources)
    .where(
      and(
        eq(knowledgeSources.id, sourceId),
        eq(knowledgeSources.workspaceId, workspaceId),
        isNull(knowledgeSources.deletedAt),
      ),
    )
    .for('update');
  if (!source) throw new NotFound(KNOWLEDGE_COPY.notFound);
  return source;
}

/**
 * Re-indexes every document of an uploaded or SharePoint source (agents-pages §6 "Re-index now"):
 * the source's generation moves on, so jobs of the previous pass end without effect, and agents
 * keep reading each document's current chunks until the new ones replace them (D-121). A synced
 * file without stored content (not readable, too large) is left as it is (D-250).
 */
export async function reindexKnowledgeSource(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  sourceId: string,
  deps: KnowledgeDeps = {},
): Promise<{ id: KnowledgeSourceId }> {
  authorize(actor, 'knowledge:write');
  assertKnowledgeWorkspace(actor, workspaceId);
  assertSourceId(sourceId);
  const queue = deps.queue ?? jobQueue;
  const { tenant } = actor;
  return span('knowledge.reindex', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const source = await lockSource(tx, workspaceId, sourceId);
      if (source.kind !== 'upload' && source.kind !== 'plugin') {
        throw new Conflict(KNOWLEDGE_COPY.notUpload);
      }
      const generation = source.generation + 1;
      const documents = await tx
        .update(knowledgeDocuments)
        .set({ generation, status: 'queued', progress: 0, error: null })
        .where(
          and(eq(knowledgeDocuments.sourceId, sourceId), isNotNull(knowledgeDocuments.content)),
        )
        .returning({ id: knowledgeDocuments.id });
      await tx
        .update(knowledgeSources)
        .set({
          indexGeneration: generation,
          // A plug-in source with nothing stored yet keeps its status; its sync settles it.
          ...(documents.length > 0 ? { status: 'indexing', progress: 0 } : {}),
        })
        .where(eq(knowledgeSources.id, sourceId));
      await sendJobs(
        tx,
        queue,
        sourceId,
        documents.map((d) => d.id),
        generation,
      );
      await append(tx, tenant, {
        workspaceId,
        type: 'knowledge.reindexed',
        actor: tenant.actor,
        subject: { kind: 'knowledge', id: sourceId },
        summary: `${source.name} re-index requested`,
        payload: { generation, documents: documents.length },
      });
      await notify(tx, workspaceId, sourceId);
      return { id: sourceId };
    }),
  );
}

/**
 * Removes a source (FR-54, D-12): the typed name must match; agents lose access, documents and
 * chunks are deleted, and the row stays as removed so recorded chunk IDs still name it. A
 * SharePoint source's connection (with its sealed client secret) is deleted too (D-250).
 */
export async function removeKnowledgeSource(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  sourceId: string,
  confirmation: string,
): Promise<{ id: KnowledgeSourceId; agents: string[] }> {
  authorize(actor, 'knowledge:write');
  assertKnowledgeWorkspace(actor, workspaceId);
  assertSourceId(sourceId);
  const { tenant } = actor;
  return span('knowledge.remove', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const source = await lockSource(tx, workspaceId, sourceId);
      if (confirmation.trim() !== source.name) {
        throw new ValidationFailed('The source was not removed.', [
          { path: 'confirmation', message: 'Type the source name exactly as shown.' },
        ]);
      }
      const users = await tx
        .select({ id: agents.id, name: agents.name })
        .from(agentKnowledge)
        .innerJoin(agents, eq(agents.id, agentKnowledge.agentId))
        .where(eq(agentKnowledge.sourceId, sourceId))
        .orderBy(asc(agents.name));
      await tx.delete(agentKnowledge).where(eq(agentKnowledge.sourceId, sourceId));
      const [counts] = await tx
        .select({
          documents: sql<number>`count(*)::int`,
          chunks: sql<number>`coalesce(sum(${knowledgeDocuments.chunkCount}), 0)::int`,
        })
        .from(knowledgeDocuments)
        .where(eq(knowledgeDocuments.sourceId, sourceId));
      await tx.delete(knowledgeDocuments).where(eq(knowledgeDocuments.sourceId, sourceId));
      const connection = await tx
        .delete(knowledgeSharepoint)
        .where(eq(knowledgeSharepoint.sourceId, sourceId))
        .returning({ id: knowledgeSharepoint.sourceId });
      await tx
        .update(knowledgeSources)
        .set({
          deletedAt: sql`now()`,
          deletedBy: tenant.userId ?? null,
          docCount: 0,
          chunkCount: 0,
          progress: 0,
        })
        .where(eq(knowledgeSources.id, sourceId));
      await append(tx, tenant, {
        workspaceId,
        type: 'knowledge.removed',
        actor: tenant.actor,
        subject: { kind: 'knowledge', id: sourceId },
        summary: `${source.name} removed`,
        payload: {
          agents: users.map((a) => a.id),
          documents: counts?.documents ?? 0,
          chunks: counts?.chunks ?? 0,
          ...(connection.length > 0 ? { connectionDeleted: true } : {}),
        },
      });
      // D-261: each agent that read the source has a new version without it.
      for (const agent of users) {
        await recordAgentVersion(tx, tenant, { workspaceId, agentId: agent.id, change: 'access' });
      }
      await notify(tx, workspaceId, sourceId);
      return { id: sourceId, agents: users.map((a) => a.name) };
    }),
  );
}

/**
 * Sets the organisation's embedding model (D-121), or automatic with both null. Needs
 * `providers:manage`; the provider must be connected. Writes `org.updated` with before and after;
 * existing indexes are kept until their sources are re-indexed.
 */
export async function setEmbeddingModel(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  rawInput: unknown,
): Promise<EmbeddingSetting | null> {
  authorize(actor, 'providers:manage');
  assertKnowledgeWorkspace(actor, workspaceId);
  const parsed = embeddingSettingSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ValidationFailed(
      'The embedding model could not be saved.',
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  const next = parsed.data;
  const { tenant } = actor;
  const ctx = await withTenant(tenant, async (tx) => {
    const [org] = await tx
      .select({ primary: organisations.primaryWorkspaceId })
      .from(organisations)
      .where(eq(organisations.id, tenant.orgId));
    const primary = org?.primary ?? workspaceId;
    return {
      primary,
      tenant: { ...tenant, workspaceIds: [...new Set([...tenant.workspaceIds, primary])] },
    };
  });
  return span('knowledge.embedding_model', { orgId: tenant.orgId }, () =>
    withTenant(ctx.tenant, async (tx) => {
      const before = await readEmbeddingSetting(tx, tenant.orgId);
      if (next.provider === BUILT_IN_EMBEDDING_PROVIDER) {
        // D-318: needs no key, only the embeddings container.
        if (!builtInEmbeddingsUrl()) {
          throw new ValidationFailed('The embedding model could not be saved.', [
            {
              path: 'provider',
              message: `${BUILT_IN_EMBEDDING_LABEL} is not set up on this server.`,
            },
          ]);
        }
      } else if (next.provider !== null) {
        const [row] = await tx
          .select({ status: providerCredentials.status })
          .from(providerCredentials)
          .where(
            and(
              eq(providerCredentials.orgId, tenant.orgId),
              eq(providerCredentials.provider, next.provider),
            ),
          );
        if (row?.status !== 'connected') {
          throw new ValidationFailed('The embedding model could not be saved.', [
            { path: 'provider', message: `Connect ${PROVIDER_LABELS[next.provider]} first.` },
          ]);
        }
      }
      const after = next.provider && next.model ? next : null;
      if (before?.provider === after?.provider && before?.model === after?.model) return before;
      await tx
        .insert(orgSettings)
        .values({
          orgId: tenant.orgId,
          embeddingProvider: next.provider,
          embeddingModel: next.model,
          updatedBy: tenant.userId ?? null,
        })
        .onConflictDoUpdate({
          target: orgSettings.orgId,
          set: {
            embeddingProvider: next.provider,
            embeddingModel: next.model,
            updatedBy: tenant.userId ?? null,
          },
        });
      // Organisation settings are recorded on the primary workspace's ledger (as D-117 does).
      await append(tx, ctx.tenant, {
        workspaceId: ctx.primary,
        type: 'org.updated',
        actor: tenant.actor,
        subject: { kind: 'organisation', id: tenant.orgId },
        summary: 'Embedding model changed',
        payload: {
          before: {
            embeddingProvider: before?.provider ?? null,
            embeddingModel: before?.model ?? null,
          },
          after: { embeddingProvider: next.provider, embeddingModel: next.model },
        },
      });
      return after;
    }),
  );
}
