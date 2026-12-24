// SharePoint knowledge sources (D-250, FR-50, FR-51, FR-55). Row level security, grants, the
// updated_at trigger and knowledge_sync_targets() are hand-written in the migration
// (migrations/00xx_knowledge_sharepoint.sql); see BUILD_PLAN §3.1.
//
// - `knowledge_sharepoint`: the connection of one plug-in source (one row per `knowledge_sources`
//   row of plugin `SharePoint`): the customer's Microsoft Entra app (directory and client IDs, the
//   client secret sealed by @weir/vault for `knowledge-source:<source id>`), the site and the
//   libraries or folders it reads, and the sync state: Graph delta links per library, the folders
//   in scope, status, the fixed code of the last failure, when the next sync is due and the counts
//   of the last round. Removing the source deletes the row (and so the sealed secret).

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import type { KnowledgeSourceId, OrgId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';
import { knowledgeSources } from './knowledge';

export const SHAREPOINT_SYNC_STATUS_VALUES = ['idle', 'syncing', 'failed'] as const;

const SEALED = `~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$'`;
const GUID = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;
const SYNC_ERRORS = `'auth_failed', 'forbidden', 'site_not_found', 'library_not_found', 'unavailable', 'too_many_folders'`;

/** Per-library sync state (`cursors` keyed by library ID). Engine-owned; never shown. */
export interface SharepointCursorJson {
  /** Where the current round continues (an `@odata.nextLink`), null between rounds. */
  nextLink: string | null;
  /** The `@odata.deltaLink` of the last finished round; null before the first one. */
  deltaLink: string | null;
  /** When `deltaLink` was received: folders created later bring their own files (D-250). */
  deltaAt: string | null;
  /** The current round reads every file (first sync, daily, or after a folder moved). */
  full: boolean;
  /** When the current full round started; files it did not see are removed at its end. */
  fullStartedAt: string | null;
  /** When the last full round finished. */
  lastFullAt: string | null;
  /** When the current round started. */
  roundStartedAt: string | null;
  /** Folder item IDs in scope (folder targets only); null reads the whole library. */
  folders: string[] | null;
}

/** SharePoint connections of plug-in sources. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const knowledgeSharepoint = pgTable(
  'knowledge_sharepoint',
  {
    sourceId: text('source_id').$type<KnowledgeSourceId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** Microsoft Entra directory (tenant) ID. Fixed. */
    directoryId: text('directory_id').notNull(),
    /** The Entra app's application (client) ID. Fixed. */
    clientId: text('client_id').notNull(),
    /** The client secret sealed by the vault. Never selected for display. */
    secretEnc: text('secret_enc').notNull(),
    /** Graph site ID (`host,siteCollectionId,webId`). Fixed. */
    siteId: text('site_id').notNull(),
    siteName: text('site_name').notNull(),
    siteUrl: text('site_url').notNull(),
    /** The site's host: the only host a file download may be redirected to (D-250). */
    siteHost: text('site_host').notNull(),
    /** SharepointTarget[]: the libraries or folders read, 1 to 10. */
    targets: jsonb('targets').$type<Record<string, unknown>[]>().notNull(),
    /** Record<libraryId, SharepointCursorJson>. */
    cursors: jsonb('cursors').$type<Record<string, SharepointCursorJson>>().notNull().default({}),
    syncStatus: text('sync_status')
      .$type<(typeof SHAREPOINT_SYNC_STATUS_VALUES)[number]>()
      .notNull()
      .default('idle'),
    /** SHAREPOINT_SYNC_ERRORS code of the last failure, else null. */
    syncError: text('sync_error'),
    /** When the cron should sync next; null stops scheduled syncs until "Sync now". */
    nextSyncAt: isoTimestamp('next_sync_at'),
    syncStartedAt: isoTimestamp('sync_started_at'),
    /** When the last sync round finished. */
    lastSyncedAt: isoTimestamp('last_synced_at'),
    /** SharepointSyncStats of the current or last round. */
    stats: jsonb('stats').$type<Record<string, number>>().notNull().default({}),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('knowledge_sharepoint_source_id_check', 'source_id', 'ks'),
    idCheck('knowledge_sharepoint_org_id_check', 'org_id', 'org'),
    idCheck('knowledge_sharepoint_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('knowledge_sharepoint_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'knowledge_sharepoint_source_fk',
      columns: [t.sourceId, t.workspaceId],
      foreignColumns: [knowledgeSources.id, knowledgeSources.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'knowledge_sharepoint_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('knowledge_sharepoint_org_id_idx').on(t.orgId),
    index('knowledge_sharepoint_next_sync_idx').on(t.nextSyncAt),
    check(
      'knowledge_sharepoint_app_check',
      sql.raw(`"directory_id" ~ ${GUID} and "client_id" ~ ${GUID}`),
    ),
    check(
      'knowledge_sharepoint_secret_enc_check',
      sql.raw(`"secret_enc" ${SEALED} and length("secret_enc") <= 8192`),
    ),
    check(
      'knowledge_sharepoint_site_check',
      sql.raw(`length("site_id") between 1 and 300 and length("site_name") between 1 and 200
        and length("site_url") between 9 and 400 and "site_url" ~ '^https://'
        and "site_host" ~ '^[a-z0-9][a-z0-9-]{0,62}\\.sharepoint\\.com$'`),
    ),
    check(
      'knowledge_sharepoint_targets_check',
      sql`jsonb_typeof(${t.targets}) = 'array' and jsonb_array_length(${t.targets}) between 1 and 10`,
    ),
    check('knowledge_sharepoint_cursors_check', sql`jsonb_typeof(${t.cursors}) = 'object'`),
    check('knowledge_sharepoint_stats_check', sql`jsonb_typeof(${t.stats}) = 'object'`),
    check(
      'knowledge_sharepoint_sync_status_check',
      sql`${t.syncStatus} in ('idle', 'syncing', 'failed')`,
    ),
    check(
      'knowledge_sharepoint_sync_error_check',
      sql.raw(`"sync_error" is null or "sync_error" in (${SYNC_ERRORS})`),
    ),
  ],
);
