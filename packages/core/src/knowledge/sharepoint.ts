// SharePoint knowledge sources (SPEC FR-50, FR-54, D-250): find a site with a customer's Microsoft
// Entra app (client credentials), connect it as a plug-in source, and ask for a sync now. The sync
// itself is `syncSharepointSource` (sharepoint-sync.ts), run by the engine.
//
// Needs `knowledge:write` (Owner, Admin, Builder) like the other knowledge changes. The client
// secret is sealed by the vault before it reaches the database and is never returned, logged or put
// on a span; Microsoft's own error text never reaches the console or the ledger (fixed copy only).
// Every change writes its ledger entry in the same transaction and wakes the `knowledge` topic.

import { authorize } from '@weir/auth/authz';
import {
  isId,
  type JobQueue,
  jobQueue,
  type KnowledgeSourceId,
  knowledgeSharepoint,
  knowledgeSources,
  newId,
  organisations,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import {
  type FetchLike,
  type GraphLibrary,
  type GraphOptions,
  type GraphSite,
  getGraphToken,
  getLibraryFolder,
  getSharepointSite,
  IntegrationHttpError,
  listSharepointLibraries,
} from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  Conflict,
  type ConnectSharepointSourceInput,
  connectSharepointSourceSchema,
  type InspectSharepointSiteInput,
  inspectSharepointSiteSchema,
  KNOWLEDGE_COPY,
  KNOWLEDGE_LIMITS,
  NotFound,
  parseSharepointSiteUrl,
  QUEUE_NAMES,
  SHAREPOINT_COPY,
  SHAREPOINT_PLUGIN,
  type SharepointSiteInspection,
  type SharepointTarget,
  sharepointSecretPurpose,
  ValidationFailed,
  workspaceChannel,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { assertKnowledgeWorkspace, type KnowledgeActor } from './access';

export interface SharepointDeps {
  /** Seals the client secret (SEC-03). */
  vault: Vault;
  /** Defaults to the pg-boss producer of @weir/db. */
  queue?: JobQueue;
  /** Tests only: Microsoft Entra and Graph. */
  fetch?: FetchLike;
  /** Defaults to the system clock. */
  now?: () => Date;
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

const optionsOf = (deps: Pick<SharepointDeps, 'fetch'>): GraphOptions =>
  deps.fetch ? { fetch: deps.fetch } : {};

const problem = (path: string, message: string) =>
  new ValidationFailed(message, [{ path, message }]);

/** What a person sees when Entra refuses the app (never Microsoft's words). */
function tokenProblem(error: unknown): ValidationFailed {
  if (error instanceof IntegrationHttpError) {
    if (error.code === 'not_found') return problem('tenantId', SHAREPOINT_COPY.tenantUnknown);
    if (error.code === 'unauthorized' || error.code === 'rejected') {
      return problem('clientSecret', SHAREPOINT_COPY.credentialsRefused);
    }
    if (error.code === 'rate_limited') return problem('siteUrl', SHAREPOINT_COPY.throttled);
  }
  return problem('siteUrl', SHAREPOINT_COPY.unreachable);
}

/** What a person sees when Graph will not show the site. */
function siteProblem(error: unknown): ValidationFailed {
  if (error instanceof IntegrationHttpError) {
    if (error.code === 'forbidden' || error.code === 'unauthorized') {
      return problem('siteUrl', SHAREPOINT_COPY.siteForbidden);
    }
    if (error.code === 'not_found' || error.code === 'rejected') {
      return problem('siteUrl', SHAREPOINT_COPY.siteNotFound);
    }
    if (error.code === 'rate_limited') return problem('siteUrl', SHAREPOINT_COPY.throttled);
  }
  return problem('siteUrl', SHAREPOINT_COPY.unreachable);
}

interface FoundSite {
  token: string;
  site: GraphSite;
  libraries: GraphLibrary[];
}

async function findSite(
  input: { tenantId: string; clientId: string; clientSecret: string; siteUrl: string },
  deps: SharepointDeps,
): Promise<FoundSite> {
  const options = optionsOf(deps);
  const address = parseSharepointSiteUrl(input.siteUrl);
  if (!address) throw problem('siteUrl', SHAREPOINT_COPY.siteUrl);
  let token: string;
  try {
    token = (
      await getGraphToken(
        { tenantId: input.tenantId, clientId: input.clientId, clientSecret: input.clientSecret },
        options,
      )
    ).accessToken;
  } catch (error) {
    throw tokenProblem(error);
  }
  try {
    const site = await getSharepointSite(token, address, options);
    const libraries = await listSharepointLibraries(token, site.id, options);
    return { token, site, libraries };
  } catch (error) {
    throw siteProblem(error);
  }
}

/** Step 1 in the console: checks the app and lists the site's libraries. Nothing is stored. */
export async function inspectSharepointSite(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  input: InspectSharepointSiteInput,
  deps: SharepointDeps,
): Promise<SharepointSiteInspection> {
  authorize(actor, 'knowledge:write');
  assertKnowledgeWorkspace(actor, workspaceId);
  const parsed = parseInput(
    inspectSharepointSiteSchema,
    input,
    'The site could not be found. Fix the fields listed in errors and try again.',
  );
  return span(
    'knowledge.sharepoint.inspect',
    { orgId: actor.tenant.orgId, workspaceId },
    async () => {
      const found = await findSite(parsed, deps);
      return {
        siteName: found.site.name,
        siteUrl: found.site.webUrl,
        libraries: found.libraries.map((l) => ({ id: l.id, name: l.name })),
      };
    },
  );
}

const notify = (tx: Tx, workspaceId: WorkspaceId, sourceId: KnowledgeSourceId) =>
  tx.execute(
    sql`select pg_notify(${workspaceChannel(workspaceId)}, ${JSON.stringify({ t: 'knowledge', id: sourceId })})`,
  );

/**
 * Connects a SharePoint site as a plug-in source (FR-50) and queues its first sync. Throws
 * ValidationFailed for bad input, refused credentials, a site the app cannot read or a folder that
 * is not there, and Conflict when the name is taken.
 */
export async function connectSharepointSource(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  input: ConnectSharepointSourceInput,
  deps: SharepointDeps,
): Promise<{ id: KnowledgeSourceId }> {
  authorize(actor, 'knowledge:write');
  assertKnowledgeWorkspace(actor, workspaceId);
  const parsed = parseInput(
    connectSharepointSourceSchema,
    input,
    'SharePoint could not be connected. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const found = await findSite(parsed, deps);
  const targets: SharepointTarget[] = [];
  for (const [index, target] of parsed.targets.entries()) {
    const library = found.libraries.find((l) => l.id === target.libraryId);
    if (!library) throw problem('targets', SHAREPOINT_COPY.libraryUnknown);
    let folderId: string | null = null;
    if (target.folder) {
      let folder: { id: string } | null;
      try {
        folder = await getLibraryFolder(found.token, library.id, target.folder, optionsOf(deps));
      } catch (error) {
        throw siteProblem(error);
      }
      // Next to that library's folder field in the console (`targets.<n>.folder`).
      if (!folder) {
        throw problem(`targets.${index}.folder`, SHAREPOINT_COPY.folderNotFound(target.folder));
      }
      folderId = folder.id;
    }
    targets.push({
      libraryId: library.id,
      libraryName: library.name,
      folderId,
      folderPath: target.folder,
    });
  }
  const id = newId('ks');
  const secretEnc = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: sharepointSecretPurpose(id) },
    parsed.clientSecret,
  );
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const queue = deps.queue ?? jobQueue;
  return span('knowledge.sharepoint.connect', { orgId: tenant.orgId, workspaceId }, async () => {
    try {
      return await withTenant(tenant, async (tx) => {
        // One add at a time per workspace, so the source limit cannot be raced past (as uploads).
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
          .for('update');
        const [usage] = await tx
          .select({
            sources: sql<number>`(select count(*)::int from knowledge_sources
                                   where workspace_id = ${workspaceId} and deleted_at is null)`,
          })
          .from(organisations)
          .where(eq(organisations.id, tenant.orgId));
        if ((usage?.sources ?? 0) >= KNOWLEDGE_LIMITS.maxSources) {
          throw problem('name', KNOWLEDGE_COPY.tooManySources);
        }
        await tx.insert(knowledgeSources).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          name: parsed.name,
          kind: 'plugin',
          plugin: SHAREPOINT_PLUGIN,
          // Display only; the connection itself is in knowledge_sharepoint.
          config: { siteName: found.site.name, siteUrl: found.site.webUrl },
          status: 'indexing',
          progress: 0,
          docCount: 0,
          createdBy: tenant.userId ?? null,
        });
        await tx.insert(knowledgeSharepoint).values({
          sourceId: id,
          orgId: tenant.orgId,
          workspaceId,
          directoryId: parsed.tenantId,
          clientId: parsed.clientId,
          secretEnc,
          siteId: found.site.id,
          siteName: found.site.name,
          siteUrl: found.site.webUrl,
          siteHost: found.site.host,
          targets: targets as unknown as Record<string, unknown>[],
          // The cron starts it again if the job below is lost.
          nextSyncAt: now,
          createdBy: tenant.userId ?? null,
        });
        await queue.send(
          tx,
          QUEUE_NAMES.knowledgeSyncSource,
          { orgId: tenant.orgId, workspaceId, sourceId: id },
          { singletonKey: id },
        );
        await append(tx, tenant, {
          workspaceId,
          type: 'knowledge.added',
          actor: tenant.actor,
          subject: { kind: 'knowledge', id },
          summary: `${parsed.name} added: SharePoint site ${found.site.name}`,
          payload: {
            plugin: SHAREPOINT_PLUGIN,
            siteUrl: found.site.webUrl,
            targets: targets.map((t) => ({ library: t.libraryName, folder: t.folderPath })),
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

/**
 * "Sync now" (D-250): queues the source's sync at once, and starts scheduled syncs again after a
 * failure that stopped them. Returns whether a job was queued (one may already be waiting).
 */
export async function syncKnowledgeSourceNow(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  sourceId: string,
  deps: Pick<SharepointDeps, 'queue' | 'now'> = {},
): Promise<{ id: KnowledgeSourceId; queued: boolean }> {
  authorize(actor, 'knowledge:write');
  assertKnowledgeWorkspace(actor, workspaceId);
  if (!isId('ks', sourceId)) throw new NotFound(KNOWLEDGE_COPY.notFound);
  const id = sourceId as KnowledgeSourceId;
  const { tenant } = actor;
  const queue = deps.queue ?? jobQueue;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  return span('knowledge.sync_now', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [source] = await tx
        .select({ name: knowledgeSources.name, kind: knowledgeSources.kind })
        .from(knowledgeSources)
        .where(
          and(
            eq(knowledgeSources.id, id),
            eq(knowledgeSources.workspaceId, workspaceId),
            isNull(knowledgeSources.deletedAt),
          ),
        )
        .for('update');
      if (!source) throw new NotFound(KNOWLEDGE_COPY.notFound);
      const [connection] = await tx
        .select({ status: knowledgeSharepoint.syncStatus })
        .from(knowledgeSharepoint)
        .where(eq(knowledgeSharepoint.sourceId, id));
      if (source.kind !== 'plugin' || !connection)
        throw new Conflict(SHAREPOINT_COPY.notSharepoint);
      await tx
        .update(knowledgeSharepoint)
        .set({ nextSyncAt: now })
        .where(eq(knowledgeSharepoint.sourceId, id));
      const jobId = await queue.send(
        tx,
        QUEUE_NAMES.knowledgeSyncSource,
        { orgId: tenant.orgId, workspaceId, sourceId: id },
        { singletonKey: id },
      );
      await append(tx, tenant, {
        workspaceId,
        type: 'knowledge.sync_requested',
        actor: tenant.actor,
        subject: { kind: 'knowledge', id },
        summary: `${source.name} sync requested`,
        payload: { plugin: SHAREPOINT_PLUGIN, queued: jobId !== null },
      });
      await notify(tx, workspaceId, id);
      return { id, queued: jobId !== null };
    }),
  );
}
