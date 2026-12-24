// The sync of a SharePoint knowledge source (SPEC FR-50, FR-51, FR-55; D-250, D-251), run by the
// engine's `knowledge.sync_source` job. One round reads every library the source reads through
// Microsoft Graph delta queries: the first round, one a day and one after a folder moved read every
// file ("full"), the others read only what changed since the last round's delta link.
//
// One job reads at most SHAREPOINT_LIMITS.pagesPerJob delta pages and says `more` when the round
// is not finished; the engine queues the next job at once. Per page: the files that changed are
// downloaded outside any transaction (at most 10 MB each, one redirect only to the site's own
// host), their permissions read as IDs, and then one transaction (workspace and source locked)
// stores them, queues one `knowledge.ingest` per file whose content changed, deletes the removed
// ones and saves the delta cursor. A full round ends by deleting the files it did not see.
//
// FR-55 (D-251): each document keeps SharePoint's permission entries and whether the connection
// could read it; a file the app may not read is kept without content and with `acl.readable` false
// so it is never retrieved. Throttling (429 or 503 with Retry-After) saves the cursor and asks the
// engine to come back later. Failures are stored as fixed codes; those that need a person stop the
// schedule until "Sync now". Never logs file names, titles or text: IDs, counts and codes only.

import { createHash } from 'node:crypto';
import {
  isId,
  type JobQueue,
  jobQueue,
  type KnowledgeDocumentId,
  type KnowledgeSourceId,
  type KnowledgeSyncTarget,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSharepoint,
  knowledgeSources,
  knowledgeSyncTargets as listKnowledgeSyncTargets,
  newId,
  type SharepointCursorJson,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import {
  type DeltaPage,
  type DeltaPlan,
  downloadLibraryItem,
  type FetchLike,
  type GraphDriveItem,
  GraphFileTooLargeError,
  type GraphOptions,
  getGraphToken,
  IntegrationHttpError,
  initialDeltaUrl,
  listItemPermissions,
  planDeltaPage,
  readDeltaPage,
} from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  detectUploadType,
  documentTitle,
  emptySyncStats,
  fileExtension,
  KNOWLEDGE_FULL_SYNC_HOURS,
  KNOWLEDGE_LIMITS,
  KNOWLEDGE_MEDIA_TYPES,
  KNOWLEDGE_SYNC_INTERVAL_MINUTES,
  KNOWLEDGE_SYNC_LEASE_MINUTES,
  type KnowledgeDocumentError,
  type KnowledgeMediaType,
  QUEUE_NAMES,
  SHAREPOINT_LIMITS,
  SHAREPOINT_PLUGIN,
  SHAREPOINT_STOPPING_ERRORS,
  type SharepointDocumentAcl,
  type SharepointPermissionEntry,
  type SharepointSyncError,
  type SharepointSyncStats,
  type SharepointTarget,
  sharepointSecretPurpose,
  workspaceChannel,
} from '@weir/schemas';
import { type Logger, span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq, inArray, sql } from 'drizzle-orm';

/** The system actor of plug-in syncs in the ledger. */
export const KNOWLEDGE_SYNC_ACTOR = {
  kind: 'system',
  id: 'knowledge.sync',
  label: 'SharePoint sync',
} as const;

export type KnowledgeSyncTargetRef = KnowledgeSyncTarget;

/**
 * Worker only (the engine's `knowledge.sync` cron): every SharePoint source whose sync is due,
 * across tenants, through the knowledge_sync_targets() lookup (IDs only).
 */
export function knowledgeSyncTargets(): Promise<KnowledgeSyncTargetRef[]> {
  return listKnowledgeSyncTargets();
}

export interface SharepointSyncDeps {
  /** Opens the client secret (SEC-03). */
  vault: Vault;
  /** Injected clock (no Date.now in engine code). */
  clock: { now(): Date };
  /** Defaults to the pg-boss producer of @weir/db. */
  queue?: JobQueue;
  /** Tests only: Microsoft Entra, Graph and the download host. */
  fetch?: FetchLike;
  signal?: AbortSignal;
  logger?: Logger;
}

export type SharepointSyncOutcome =
  /** The round finished. `changed` when files were added, updated or removed. */
  | { status: 'done'; changed: boolean }
  /** The round goes on: queue the next job now. */
  | { status: 'more' }
  /** Microsoft asked to wait: queue the next job after `retryAfterSeconds`. */
  | { status: 'throttled'; retryAfterSeconds: number }
  | { status: 'failed'; error: SharepointSyncError }
  /** The source was removed, or is not a SharePoint source. */
  | { status: 'skipped' };

interface Library {
  id: string;
  name: string;
  /** Folder item IDs read, or null for the whole library. */
  folderIds: string[] | null;
}

interface Claimed {
  name: string;
  secretEnc: string;
  directoryId: string;
  clientId: string;
  siteName: string;
  siteHost: string;
  libraries: Library[];
  cursors: Record<string, SharepointCursorJson>;
  stats: SharepointSyncStats;
  previousError: SharepointSyncError | null;
}

class Throttled extends Error {
  constructor(readonly seconds: number) {
    super('Microsoft asked Weir to slow down.');
  }
}

class SyncFailed extends Error {
  constructor(readonly code: SharepointSyncError) {
    super(`SharePoint sync failed: ${code}`);
  }
}

const iso = (date: Date) => date.toISOString();
const plusMinutes = (date: Date, minutes: number) =>
  new Date(date.getTime() + minutes * 60_000).toISOString();

const notify = (tx: Tx, workspaceId: WorkspaceId, sourceId: KnowledgeSourceId) =>
  tx.execute(
    sql`select pg_notify(${workspaceChannel(workspaceId)}, ${JSON.stringify({ t: 'knowledge', id: sourceId })})`,
  );

const nonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;

function statsOf(raw: Record<string, unknown>): SharepointSyncStats {
  return {
    added: nonNegative(raw.added),
    updated: nonNegative(raw.updated),
    removed: nonNegative(raw.removed),
    noAccess: nonNegative(raw.noAccess),
    skipped: nonNegative(raw.skipped),
  };
}

function targetsOf(raw: readonly Record<string, unknown>[]): SharepointTarget[] {
  return raw.flatMap((t) =>
    typeof t.libraryId === 'string' && typeof t.libraryName === 'string'
      ? [
          {
            libraryId: t.libraryId,
            libraryName: t.libraryName,
            folderId: typeof t.folderId === 'string' ? t.folderId : null,
            folderPath: typeof t.folderPath === 'string' ? t.folderPath : null,
          },
        ]
      : [],
  );
}

/** Targets grouped by library: a whole-library target wins over folders in it. */
function librariesOf(targets: readonly SharepointTarget[]): Library[] {
  const libraries = new Map<string, Library>();
  for (const target of targets) {
    const library = libraries.get(target.libraryId) ?? {
      id: target.libraryId,
      name: target.libraryName,
      folderIds: [],
    };
    if (target.folderId === null) library.folderIds = null;
    else library.folderIds?.push(target.folderId);
    libraries.set(target.libraryId, library);
  }
  return [...libraries.values()];
}

const scopeOf = (library: Library): string[] | null =>
  library.folderIds ? [...library.folderIds] : null;

/** The cursor of a library when a round starts (or goes on after an interruption). */
function startRound(
  previous: SharepointCursorJson | undefined,
  library: Library,
  now: Date,
): SharepointCursorJson {
  const at = iso(now);
  const base: SharepointCursorJson = {
    nextLink: null,
    deltaLink: null,
    deltaAt: null,
    full: true,
    fullStartedAt: null,
    lastFullAt: null,
    roundStartedAt: null,
    folders: null,
    ...previous,
  };
  // A round that stopped half way (failure, restart) goes on where it stopped.
  if (base.nextLink && base.roundStartedAt) return base;
  const lastFull = base.lastFullAt ? Date.parse(base.lastFullAt) : Number.NaN;
  const fullDue =
    !base.deltaLink ||
    !Number.isFinite(lastFull) ||
    now.getTime() - lastFull >= KNOWLEDGE_FULL_SYNC_HOURS * 3_600_000;
  if (fullDue || (base.folders === null) !== (library.folderIds === null)) {
    return {
      ...base,
      nextLink: null,
      full: true,
      fullStartedAt: at,
      roundStartedAt: at,
      folders: scopeOf(library),
    };
  }
  return { ...base, nextLink: null, full: false, fullStartedAt: null, roundStartedAt: at };
}

/** Locks the source, checks it is a SharePoint source and marks the sync as running. */
async function claim(
  tenant: TenantCtx,
  sourceId: KnowledgeSourceId,
  workspaceId: WorkspaceId,
  now: Date,
): Promise<Claimed | null> {
  return withTenant(tenant, async (tx) => {
    const [source] = await tx
      .select({
        name: knowledgeSources.name,
        kind: knowledgeSources.kind,
        deletedAt: knowledgeSources.deletedAt,
      })
      .from(knowledgeSources)
      .where(and(eq(knowledgeSources.id, sourceId), eq(knowledgeSources.workspaceId, workspaceId)))
      .for('update');
    if (!source || source.deletedAt || source.kind !== 'plugin') return null;
    const [row] = await tx
      .select()
      .from(knowledgeSharepoint)
      .where(eq(knowledgeSharepoint.sourceId, sourceId))
      .for('update');
    if (!row) return null;
    const libraries = librariesOf(targetsOf(row.targets));
    const starting = row.syncStatus !== 'syncing';
    const cursors: Record<string, SharepointCursorJson> = {};
    for (const library of libraries) {
      const previous = row.cursors[library.id];
      cursors[library.id] =
        starting || !previous
          ? startRound(previous, library, now)
          : (previous as SharepointCursorJson);
    }
    const stats = starting ? emptySyncStats() : statsOf(row.stats);
    await tx
      .update(knowledgeSharepoint)
      .set({
        cursors,
        syncStatus: 'syncing',
        // The cron leaves the source alone while this lease runs (a crashed job is picked up).
        nextSyncAt: plusMinutes(now, KNOWLEDGE_SYNC_LEASE_MINUTES),
        ...(starting ? { syncStartedAt: iso(now), stats: { ...stats } } : {}),
      })
      .where(eq(knowledgeSharepoint.sourceId, sourceId));
    if (starting) await notify(tx, workspaceId, sourceId);
    return {
      name: source.name,
      secretEnc: row.secretEnc,
      directoryId: row.directoryId,
      clientId: row.clientId,
      siteName: row.siteName,
      siteHost: row.siteHost,
      libraries,
      cursors,
      stats,
      previousError: row.syncError as SharepointSyncError | null,
    };
  });
}

function throttleSeconds(error: IntegrationHttpError): number | null {
  if (error.code === 'rate_limited') return error.retryAfterSeconds ?? 60;
  if (error.status === 503 && error.retryAfterSeconds) return error.retryAfterSeconds;
  return null;
}

/** Maps a Graph failure to throttling or a stored code; anything else is thrown on. */
function graphFailure(error: unknown, stage: 'token' | 'library'): Error {
  if (!(error instanceof IntegrationHttpError)) return error as Error;
  const seconds = throttleSeconds(error);
  if (seconds !== null) return new Throttled(seconds);
  if (error.code === 'unavailable') return new SyncFailed('unavailable');
  if (stage === 'token') return new SyncFailed('auth_failed');
  if (error.code === 'unauthorized' || error.code === 'forbidden')
    return new SyncFailed('forbidden');
  if (error.code === 'not_found') return new SyncFailed('library_not_found');
  return new SyncFailed('unavailable');
}

// ---------------------------------------------------------------------------------------------
// One page: what to store

interface ExistingDocument {
  id: KnowledgeDocumentId;
  externalId: string;
  externalVersion: string | null;
  checksum: string | null;
  error: string | null;
  sizeBytes: number;
  hasContent: boolean;
}

type PreparedFile =
  | {
      kind: 'content';
      item: GraphDriveItem;
      externalId: string;
      mediaType: KnowledgeMediaType;
      content: Uint8Array;
      checksum: string;
      permissions: SharepointPermissionEntry[] | null;
    }
  | {
      kind: 'no_content';
      item: GraphDriveItem;
      externalId: string;
      mediaType: KnowledgeMediaType;
      error: Extract<KnowledgeDocumentError, 'no_access' | 'too_large' | 'empty' | 'unreadable'>;
      permissions: SharepointPermissionEntry[] | null;
    }
  /** Same bytes (or not re-read): permissions, version and place only. */
  | {
      kind: 'metadata';
      item: GraphDriveItem;
      externalId: string;
      permissions: SharepointPermissionEntry[] | null | undefined;
      /** The new content was not stored (a limit, a failed download): counted as skipped. */
      held?: boolean;
    }
  /** Not stored this time (over a limit, or a download that failed): counted as skipped. */
  | { kind: 'skipped'; externalId: string };

const isSupportedName = (name: string) => fileExtension(name) in KNOWLEDGE_MEDIA_TYPES;
const mediaTypeOf = (name: string) =>
  (KNOWLEDGE_MEDIA_TYPES as Record<string, KnowledgeMediaType>)[fileExtension(name)] ??
  'text/plain';

async function readPermissions(
  token: string,
  libraryId: string,
  itemId: string,
  options: GraphOptions,
): Promise<SharepointPermissionEntry[] | null> {
  try {
    return await listItemPermissions(token, libraryId, itemId, options);
  } catch (error) {
    if (error instanceof IntegrationHttpError) {
      const seconds = throttleSeconds(error);
      if (seconds !== null) throw new Throttled(seconds);
    }
    // Best effort: the document is still stored, with its permissions unknown.
    return null;
  }
}

async function readExisting(
  tx: Tx,
  sourceId: KnowledgeSourceId,
  externalIds: readonly string[],
): Promise<Map<string, ExistingDocument>> {
  if (externalIds.length === 0) return new Map();
  const rows = await tx
    .select({
      id: knowledgeDocuments.id,
      externalId: knowledgeDocuments.externalId,
      externalVersion: knowledgeDocuments.externalVersion,
      checksum: knowledgeDocuments.checksum,
      error: knowledgeDocuments.error,
      sizeBytes: knowledgeDocuments.sizeBytes,
      hasContent: sql<boolean>`${knowledgeDocuments.content} is not null`,
    })
    .from(knowledgeDocuments)
    .where(
      and(
        eq(knowledgeDocuments.sourceId, sourceId),
        eq(knowledgeDocuments.synced, true),
        inArray(knowledgeDocuments.externalId, [...externalIds]),
      ),
    );
  return new Map(rows.map((r) => [r.externalId, r]));
}

/** Downloads what changed on one page (outside any transaction). */
async function preparePage(
  token: string,
  library: Library,
  cursor: SharepointCursorJson,
  plan: DeltaPlan,
  ctx: {
    tenant: TenantCtx;
    sourceId: KnowledgeSourceId;
    workspaceId: WorkspaceId;
    siteHost: string;
    options: GraphOptions;
  },
): Promise<PreparedFile[]> {
  const files = plan.upserts.filter((item) => `${library.id}/${item.id}`.length <= 200);
  const externalIds = files.map((item) => `${library.id}/${item.id}`);
  const { existing, documents, storedBytes } = await withTenant(ctx.tenant, async (tx) => {
    const [usage] = await tx
      .select({
        documents: sql<number>`(select count(*)::int from knowledge_documents
                                 where source_id = ${ctx.sourceId})`,
        bytes: sql<number>`(select coalesce(sum(size_bytes), 0)::bigint from knowledge_documents
                             where workspace_id = ${ctx.workspaceId} and content is not null)`,
      })
      .from(workspaces)
      .where(eq(workspaces.id, ctx.workspaceId));
    return {
      existing: await readExisting(tx, ctx.sourceId, externalIds),
      documents: usage?.documents ?? 0,
      storedBytes: Number(usage?.bytes ?? 0),
    };
  });
  let count = documents;
  let bytes = storedBytes;
  const prepared: PreparedFile[] = [];
  for (const item of files) {
    const externalId = `${library.id}/${item.id}`;
    const name = item.name ?? '';
    const known = existing.get(externalId);
    const changed =
      !known ||
      item.cTag === null ||
      known.externalVersion !== item.cTag ||
      // A file the app could not read is tried again on full rounds (access may have been given).
      (cursor.full && !known.hasContent && known.error === 'no_access');
    if (!changed) {
      const permissions =
        item.sharedChanged || cursor.full
          ? await readPermissions(token, library.id, item.id, ctx.options)
          : undefined;
      prepared.push({ kind: 'metadata', item, externalId, permissions });
      continue;
    }
    const mediaType = mediaTypeOf(name);
    if (item.size !== null && item.size > KNOWLEDGE_LIMITS.maxFileBytes) {
      const permissions = await readPermissions(token, library.id, item.id, ctx.options);
      prepared.push({
        kind: 'no_content',
        item,
        externalId,
        mediaType,
        error: 'too_large',
        permissions,
      });
      continue;
    }
    const keptBytes = known?.hasContent ? known.sizeBytes : 0;
    if (
      (!known && count >= SHAREPOINT_LIMITS.maxFiles) ||
      bytes - keptBytes + (item.size ?? 0) > KNOWLEDGE_LIMITS.maxWorkspaceBytes
    ) {
      prepared.push(
        known
          ? { kind: 'metadata', item, externalId, permissions: undefined, held: true }
          : { kind: 'skipped', externalId },
      );
      continue;
    }
    let content: Uint8Array;
    try {
      content = await downloadLibraryItem(
        token,
        {
          libraryId: library.id,
          itemId: item.id,
          maxBytes: KNOWLEDGE_LIMITS.maxFileBytes,
          downloadHost: ctx.siteHost,
        },
        ctx.options,
      );
    } catch (error) {
      if (error instanceof GraphFileTooLargeError) {
        const permissions = await readPermissions(token, library.id, item.id, ctx.options);
        prepared.push({
          kind: 'no_content',
          item,
          externalId,
          mediaType,
          error: 'too_large',
          permissions,
        });
        continue;
      }
      if (!(error instanceof IntegrationHttpError)) throw error;
      const seconds = throttleSeconds(error);
      if (seconds !== null) throw new Throttled(seconds);
      if (error.code === 'forbidden' || error.code === 'unauthorized') {
        const permissions = await readPermissions(token, library.id, item.id, ctx.options);
        prepared.push({
          kind: 'no_content',
          item,
          externalId,
          mediaType,
          error: 'no_access',
          permissions,
        });
        continue;
      }
      // Gone since the page was read (the next delta says so), or a failure on Microsoft's side:
      // kept as it was and read again on a later round.
      prepared.push(
        known
          ? { kind: 'metadata', item, externalId, permissions: undefined, held: true }
          : { kind: 'skipped', externalId },
      );
      continue;
    }
    const permissions = await readPermissions(token, library.id, item.id, ctx.options);
    // The type comes from the name, checked against the bytes as uploads are (D-121).
    const detected = detectUploadType(`file${fileExtension(name)}`, content);
    if (!detected.ok) {
      const error = detected.reason === 'empty' ? 'empty' : 'unreadable';
      prepared.push({ kind: 'no_content', item, externalId, mediaType, error, permissions });
      continue;
    }
    const checksum = createHash('sha256').update(content).digest('hex');
    if (known?.hasContent && known.checksum === checksum) {
      prepared.push({ kind: 'metadata', item, externalId, permissions });
      continue;
    }
    if (!known) count += 1;
    bytes += content.byteLength - keptBytes;
    prepared.push({
      kind: 'content',
      item,
      externalId,
      mediaType: detected.mediaType,
      content,
      checksum,
      permissions,
    });
  }
  return prepared;
}

function aclOf(
  readable: boolean,
  permissions: SharepointPermissionEntry[] | null,
  now: string,
): Record<string, unknown> {
  const acl: SharepointDocumentAcl = { readable, source: 'sharepoint', syncedAt: now, permissions };
  return acl as unknown as Record<string, unknown>;
}

const titleOf = (item: GraphDriveItem) =>
  documentTitle(item.name ?? '').slice(0, 200) || 'Untitled';
const pathOf = (library: Library, item: GraphDriveItem) =>
  `${library.name}/${item.name ?? ''}`.slice(0, SHAREPOINT_LIMITS.pathMax);

interface CommitResult {
  cursor: SharepointCursorJson;
  stats: SharepointSyncStats;
  queued: number;
}

/** Stores one page in one transaction and moves the library's cursor on. */
async function commitPage(
  tenant: TenantCtx,
  ids: { sourceId: KnowledgeSourceId; workspaceId: WorkspaceId },
  library: Library,
  cursor: SharepointCursorJson,
  page: DeltaPage,
  plan: DeltaPlan,
  prepared: readonly PreparedFile[],
  stats: SharepointSyncStats,
  deps: SharepointSyncDeps,
): Promise<CommitResult | null> {
  const { sourceId, workspaceId } = ids;
  const queue = deps.queue ?? jobQueue;
  const now = deps.clock.now();
  const at = iso(now);
  return withTenant(tenant, async (tx) => {
    // The same lock order as uploads (workspace, then source), so the limits hold.
    await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for('update');
    const [source] = await tx
      .select({
        generation: knowledgeSources.indexGeneration,
        deletedAt: knowledgeSources.deletedAt,
      })
      .from(knowledgeSources)
      .where(eq(knowledgeSources.id, sourceId))
      .for('update');
    const [connection] = await tx
      .select({ sourceId: knowledgeSharepoint.sourceId })
      .from(knowledgeSharepoint)
      .where(eq(knowledgeSharepoint.sourceId, sourceId));
    if (!source || source.deletedAt || !connection) return null;
    const generation = source.generation;
    const next: SharepointSyncStats = { ...stats };
    const existing = await readExisting(
      tx,
      sourceId,
      prepared.map((p) => p.externalId),
    );
    const [usage] = await tx
      .select({
        documents: sql<number>`(select count(*)::int from knowledge_documents
                                 where source_id = ${sourceId})`,
        bytes: sql<number>`(select coalesce(sum(size_bytes), 0)::bigint from knowledge_documents
                             where workspace_id = ${workspaceId} and content is not null)`,
      })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    let count = usage?.documents ?? 0;
    let bytes = Number(usage?.bytes ?? 0);
    const queuedIds: KnowledgeDocumentId[] = [];
    const seen: KnowledgeDocumentId[] = [];

    for (const file of prepared) {
      const known = existing.get(file.externalId);
      if (file.kind === 'skipped') {
        next.skipped += 1;
        continue;
      }
      if (file.kind === 'metadata') {
        if (file.held) next.skipped += 1;
        if (!known) continue;
        const name = file.item.name;
        await tx
          .update(knowledgeDocuments)
          .set({
            seenAt: at,
            ...(name ? { title: titleOf(file.item), path: pathOf(library, file.item) } : {}),
            ...(file.permissions !== undefined
              ? {
                  acl: aclOf(known.hasContent || known.error !== 'no_access', file.permissions, at),
                }
              : {}),
            // Same bytes under a new version: nothing to index again. A held change keeps the old
            // version, so the next round reads it again.
            ...(known.hasContent && file.item.cTag && !file.held
              ? { externalVersion: file.item.cTag }
              : {}),
          })
          .where(eq(knowledgeDocuments.id, known.id));
        continue;
      }
      if (!known && count >= SHAREPOINT_LIMITS.maxFiles) {
        next.skipped += 1;
        continue;
      }
      const shared = {
        title: titleOf(file.item),
        path: pathOf(library, file.item),
        externalVersion: file.item.cTag,
        seenAt: at,
      };
      if (file.kind === 'content') {
        const kept = known?.hasContent ? known.sizeBytes : 0;
        if (bytes - kept + file.content.byteLength > KNOWLEDGE_LIMITS.maxWorkspaceBytes) {
          next.skipped += 1;
          if (known) seen.push(known.id);
          continue;
        }
        bytes += file.content.byteLength - kept;
        const values = {
          ...shared,
          acl: aclOf(true, file.permissions, at),
          checksum: file.checksum,
          mediaType: file.mediaType,
          sizeBytes: file.content.byteLength,
          content: file.content,
          status: 'queued',
          error: null,
          progress: 0,
          generation,
        };
        if (known) {
          await tx
            .update(knowledgeDocuments)
            .set(values)
            .where(eq(knowledgeDocuments.id, known.id));
          queuedIds.push(known.id);
          next.updated += 1;
        } else {
          const id = newId('kdoc');
          await tx.insert(knowledgeDocuments).values({
            id,
            orgId: tenant.orgId,
            workspaceId,
            sourceId,
            externalId: file.externalId,
            synced: true,
            ...values,
          });
          queuedIds.push(id);
          count += 1;
          next.added += 1;
        }
        continue;
      }
      // No content: kept so the console says why, never retrieved (no chunks, D-251).
      const values = {
        ...shared,
        acl: aclOf(file.error !== 'no_access', file.permissions, at),
        checksum: null,
        mediaType: file.mediaType,
        sizeBytes: Math.min(file.item.size ?? 0, 2_147_483_647),
        content: null,
        status: 'failed',
        error: file.error,
        progress: 100,
        generation,
        chunkCount: 0,
        textChars: 0,
      };
      if (known) {
        await tx.delete(knowledgeChunks).where(eq(knowledgeChunks.documentId, known.id));
        await tx.update(knowledgeDocuments).set(values).where(eq(knowledgeDocuments.id, known.id));
      } else {
        await tx.insert(knowledgeDocuments).values({
          id: newId('kdoc'),
          orgId: tenant.orgId,
          workspaceId,
          sourceId,
          externalId: file.externalId,
          synced: true,
          ...values,
        });
        count += 1;
      }
      // A file tried again (full rounds) with the same answer is not a change.
      const same = known !== undefined && !known.hasContent && known.error === file.error;
      if (same) continue;
      if (file.error === 'no_access') next.noAccess += 1;
      else if (file.error === 'too_large') next.skipped += 1;
      else if (known) next.updated += 1;
      else next.added += 1;
    }

    if (plan.removes.length > 0) {
      const removed = await tx
        .delete(knowledgeDocuments)
        .where(
          and(
            eq(knowledgeDocuments.sourceId, sourceId),
            eq(knowledgeDocuments.synced, true),
            inArray(
              knowledgeDocuments.externalId,
              plan.removes.map((id) => `${library.id}/${id}`),
            ),
          ),
        )
        .returning({ id: knowledgeDocuments.id });
      next.removed += removed.length;
    }
    if (seen.length > 0) {
      await tx
        .update(knowledgeDocuments)
        .set({ seenAt: at })
        .where(inArray(knowledgeDocuments.id, seen));
    }

    let moved: SharepointCursorJson = { ...cursor, folders: plan.folders };
    if (page.nextLink) {
      moved.nextLink = page.nextLink;
    } else {
      moved = {
        ...moved,
        nextLink: null,
        deltaLink: page.deltaLink,
        deltaAt: at,
        roundStartedAt: null,
      };
      if (cursor.full && cursor.fullStartedAt) {
        // The end of a full round: files it did not see are gone from the library or the scope.
        const swept = await tx
          .delete(knowledgeDocuments)
          .where(
            and(
              eq(knowledgeDocuments.sourceId, sourceId),
              eq(knowledgeDocuments.synced, true),
              sql`starts_with(${knowledgeDocuments.externalId}, ${`${library.id}/`})`,
              sql`(${knowledgeDocuments.seenAt} is null or ${knowledgeDocuments.seenAt} < ${cursor.fullStartedAt})`,
            ),
          )
          .returning({ id: knowledgeDocuments.id });
        next.removed += swept.length;
        moved = { ...moved, full: false, fullStartedAt: null, lastFullAt: at };
      }
    }
    if (plan.needsFullRound && !cursor.full) {
      // A folder was deleted or moved: read the library again, removing what is no longer there.
      moved = {
        ...moved,
        nextLink: null,
        full: true,
        fullStartedAt: at,
        roundStartedAt: moved.roundStartedAt ?? at,
        folders: scopeOf(library),
      };
    }

    for (const documentId of queuedIds) {
      await queue.send(tx, QUEUE_NAMES.knowledgeIngest, { sourceId, documentId, generation });
    }
    await tx.execute(sql`
      update knowledge_sources s
         set doc_count = (select count(*)::int from knowledge_documents d where d.source_id = s.id),
             chunk_count = (select count(*)::int from knowledge_chunks c where c.source_id = s.id)
       where s.id = ${sourceId}`);
    if (queuedIds.length > 0) {
      await tx.execute(sql`
        update knowledge_sources s
           set status = 'indexing',
               progress = coalesce((select floor(avg(d.progress))::int from knowledge_documents d
                                     where d.source_id = s.id), 0)
         where s.id = ${sourceId}`);
    }
    const [current] = await tx
      .select({ cursors: knowledgeSharepoint.cursors })
      .from(knowledgeSharepoint)
      .where(eq(knowledgeSharepoint.sourceId, sourceId))
      .for('update');
    await tx
      .update(knowledgeSharepoint)
      .set({
        cursors: { ...(current?.cursors ?? {}), [library.id]: moved },
        stats: { ...next },
      })
      .where(eq(knowledgeSharepoint.sourceId, sourceId));
    await notify(tx, workspaceId, sourceId);
    return { cursor: moved, stats: next, queued: queuedIds.length };
  });
}

async function saveCursor(
  tenant: TenantCtx,
  sourceId: KnowledgeSourceId,
  libraryId: string,
  cursor: SharepointCursorJson,
): Promise<void> {
  await withTenant(tenant, async (tx) => {
    const [current] = await tx
      .select({ cursors: knowledgeSharepoint.cursors })
      .from(knowledgeSharepoint)
      .where(eq(knowledgeSharepoint.sourceId, sourceId))
      .for('update');
    if (!current) return;
    await tx
      .update(knowledgeSharepoint)
      .set({ cursors: { ...current.cursors, [libraryId]: cursor } })
      .where(eq(knowledgeSharepoint.sourceId, sourceId));
  });
}

/** Settles the source when no document waits for indexing (the ingest worker does otherwise). */
async function settleIdleSource(
  tx: Tx,
  sourceId: KnowledgeSourceId,
  at: string,
  emptyIs: 'indexed' | 'failed',
): Promise<void> {
  const [counts] = await tx
    .select({
      pending: sql<number>`count(*) filter (where ${knowledgeDocuments.status} in ('queued', 'indexing'))::int`,
      indexed: sql<number>`count(*) filter (where ${knowledgeDocuments.status} = 'indexed')::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(knowledgeDocuments)
    .where(eq(knowledgeDocuments.sourceId, sourceId));
  if ((counts?.pending ?? 0) > 0) return;
  const total = counts?.total ?? 0;
  const status = (counts?.indexed ?? 0) > 0 ? 'indexed' : total === 0 ? emptyIs : 'failed';
  await tx
    .update(knowledgeSources)
    .set({ status, progress: 100, lastSyncedAt: at })
    .where(eq(knowledgeSources.id, sourceId));
}

/** Files skipped over a limit come back every round, so they alone are not a change. */
const changedIn = (stats: SharepointSyncStats) =>
  stats.added + stats.updated + stats.removed + stats.noAccess > 0;

async function finishRound(
  tenant: TenantCtx,
  ids: { sourceId: KnowledgeSourceId; workspaceId: WorkspaceId },
  claimed: Claimed,
  stats: SharepointSyncStats,
  now: Date,
): Promise<SharepointSyncOutcome> {
  const { sourceId, workspaceId } = ids;
  const at = iso(now);
  return withTenant(tenant, async (tx) => {
    const [source] = await tx
      .select({ deletedAt: knowledgeSources.deletedAt })
      .from(knowledgeSources)
      .where(eq(knowledgeSources.id, sourceId))
      .for('update');
    if (!source || source.deletedAt) return { status: 'skipped' };
    const updated = await tx
      .update(knowledgeSharepoint)
      .set({
        syncStatus: 'idle',
        syncError: null,
        syncStartedAt: null,
        lastSyncedAt: at,
        nextSyncAt: plusMinutes(now, KNOWLEDGE_SYNC_INTERVAL_MINUTES),
        stats: { ...stats },
      })
      .where(eq(knowledgeSharepoint.sourceId, sourceId))
      .returning({ id: knowledgeSharepoint.sourceId });
    if (updated.length === 0) return { status: 'skipped' };
    await settleIdleSource(tx, sourceId, at, 'indexed');
    const changed = changedIn(stats);
    if (changed || claimed.previousError !== null) {
      await append(tx, tenant, {
        workspaceId,
        type: 'knowledge.synced',
        actor: tenant.actor,
        subject: { kind: 'knowledge', id: sourceId },
        summary: `${claimed.name} synced: ${stats.added} added, ${stats.updated} updated, ${stats.removed} removed`,
        payload: { plugin: SHAREPOINT_PLUGIN, status: 'synced', ...stats },
      });
    }
    await notify(tx, workspaceId, sourceId);
    return { status: 'done', changed };
  });
}

async function failRound(
  tenant: TenantCtx,
  ids: { sourceId: KnowledgeSourceId; workspaceId: WorkspaceId },
  claimed: Claimed,
  error: SharepointSyncError,
  now: Date,
): Promise<SharepointSyncOutcome> {
  const { sourceId, workspaceId } = ids;
  const at = iso(now);
  const stopping = SHAREPOINT_STOPPING_ERRORS.includes(error);
  return withTenant(tenant, async (tx) => {
    const [source] = await tx
      .select({ deletedAt: knowledgeSources.deletedAt, status: knowledgeSources.status })
      .from(knowledgeSources)
      .where(eq(knowledgeSources.id, sourceId))
      .for('update');
    if (!source || source.deletedAt) return { status: 'skipped' };
    const updated = await tx
      .update(knowledgeSharepoint)
      .set({
        syncStatus: 'failed',
        syncError: error,
        syncStartedAt: null,
        // Failures that need a person stop the schedule until "Sync now" (D-250).
        nextSyncAt: stopping ? null : plusMinutes(now, KNOWLEDGE_SYNC_INTERVAL_MINUTES),
      })
      .where(eq(knowledgeSharepoint.sourceId, sourceId))
      .returning({ id: knowledgeSharepoint.sourceId });
    if (updated.length === 0) return { status: 'skipped' };
    if (source.status === 'indexing') await settleIdleSource(tx, sourceId, at, 'failed');
    if (claimed.previousError !== error) {
      await append(tx, tenant, {
        workspaceId,
        type: 'knowledge.synced',
        actor: tenant.actor,
        subject: { kind: 'knowledge', id: sourceId },
        summary: `${claimed.name} sync failed`,
        payload: { plugin: SHAREPOINT_PLUGIN, status: 'failed', error, scheduled: !stopping },
      });
    }
    await notify(tx, workspaceId, sourceId);
    return { status: 'failed', error };
  });
}

/**
 * Worker only: one `knowledge.sync_source` job (D-250). Throws only for unexpected failures (the
 * database, the vault); Microsoft's answers end as an outcome.
 */
export async function syncSharepointSource(
  target: KnowledgeSyncTargetRef,
  deps: SharepointSyncDeps,
): Promise<SharepointSyncOutcome> {
  if (
    !isId('org', target.orgId) ||
    !isId('ws', target.workspaceId) ||
    !isId('ks', target.sourceId)
  ) {
    return { status: 'skipped' };
  }
  const { orgId, workspaceId, sourceId } = target;
  const tenant: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: KNOWLEDGE_SYNC_ACTOR };
  const ids = { sourceId, workspaceId };
  return span(
    'knowledge.sync',
    { orgId, workspaceId, 'weir.knowledge.source_id': sourceId },
    async (s) => {
      const started = deps.clock.now();
      const claimed = await claim(tenant, sourceId, workspaceId, started);
      if (!claimed) return { status: 'skipped' };
      const options: GraphOptions = {
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      };
      let stats = claimed.stats;
      try {
        let token: string;
        try {
          const secret = await deps.vault.decrypt(
            { orgId, purpose: sharepointSecretPurpose(sourceId) },
            claimed.secretEnc,
          );
          token = (
            await getGraphToken(
              { tenantId: claimed.directoryId, clientId: claimed.clientId, clientSecret: secret },
              options,
            )
          ).accessToken;
        } catch (error) {
          throw graphFailure(error, 'token');
        }
        for (let page = 0; page < SHAREPOINT_LIMITS.pagesPerJob; page += 1) {
          const library = claimed.libraries.find((l) => claimed.cursors[l.id]?.roundStartedAt);
          if (!library) break;
          const cursor = claimed.cursors[library.id] as SharepointCursorJson;
          const url =
            cursor.nextLink ??
            (!cursor.full && cursor.deltaLink ? cursor.deltaLink : initialDeltaUrl(library.id));
          let delta: DeltaPage;
          try {
            delta = await readDeltaPage(token, url, options);
          } catch (error) {
            if (error instanceof IntegrationHttpError && error.status === 410) {
              // The delta link expired: read the library in full again.
              const at = iso(deps.clock.now());
              const reset: SharepointCursorJson = {
                ...cursor,
                nextLink: null,
                deltaLink: null,
                deltaAt: null,
                full: true,
                fullStartedAt: at,
                roundStartedAt: cursor.roundStartedAt ?? at,
                folders: scopeOf(library),
              };
              claimed.cursors[library.id] = reset;
              await saveCursor(tenant, sourceId, library.id, reset);
              continue;
            }
            throw graphFailure(error, 'library');
          }
          const plan = planDeltaPage(
            delta.items,
            { folders: cursor.folders, targetFolders: library.folderIds ?? [] },
            {
              since: cursor.full ? null : cursor.deltaAt,
              isSupported: isSupportedName,
              maxFolders: SHAREPOINT_LIMITS.maxFolders,
            },
          );
          if (plan.tooManyFolders) throw new SyncFailed('too_many_folders');
          const prepared = await preparePage(token, library, cursor, plan, {
            tenant,
            sourceId,
            workspaceId,
            siteHost: claimed.siteHost,
            options,
          });
          const committed = await commitPage(
            tenant,
            ids,
            library,
            cursor,
            delta,
            plan,
            prepared,
            stats,
            deps,
          );
          if (!committed) return { status: 'skipped' };
          claimed.cursors[library.id] = committed.cursor;
          stats = committed.stats;
        }
      } catch (error) {
        if (error instanceof Throttled) {
          s.setAttribute('weir.knowledge.sync', 'throttled');
          deps.logger?.info(
            { sourceId, retryAfterSeconds: error.seconds },
            'sharepoint sync throttled',
          );
          return { status: 'throttled', retryAfterSeconds: error.seconds };
        }
        if (error instanceof SyncFailed) {
          s.setAttribute('error.type', error.code);
          deps.logger?.warn({ sourceId, code: error.code }, 'sharepoint sync failed');
          return failRound(tenant, ids, claimed, error.code, deps.clock.now());
        }
        throw error;
      }
      if (claimed.libraries.some((l) => claimed.cursors[l.id]?.roundStartedAt)) {
        return { status: 'more' };
      }
      const outcome = await finishRound(tenant, ids, claimed, stats, deps.clock.now());
      s.setAttribute('weir.knowledge.sync', outcome.status);
      return outcome;
    },
  );
}
