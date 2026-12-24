// The sync state of a plug-in knowledge source (D-250), shared by the knowledge views
// (knowledge.ts) and the SharePoint source (sharepoint.ts) without either importing the other.

/** `knowledge_sources.plugin` of a SharePoint source. */
export const SHAREPOINT_PLUGIN = 'SharePoint';

/** Sync states of a SharePoint source (the index status is the source's own, FR-51). */
export const SHAREPOINT_SYNC_STATUSES = ['idle', 'syncing', 'failed'] as const;
export type SharepointSyncStatus = (typeof SHAREPOINT_SYNC_STATUSES)[number];

/** Why the last sync failed, as stored (fixed codes, never Microsoft's words). */
export const SHAREPOINT_SYNC_ERRORS = [
  'auth_failed',
  'forbidden',
  'site_not_found',
  'library_not_found',
  'unavailable',
  'too_many_folders',
] as const;
export type SharepointSyncError = (typeof SHAREPOINT_SYNC_ERRORS)[number];

/** Counts of the last sync round (`knowledge_sharepoint.stats`). */
export interface SharepointSyncStats {
  added: number;
  updated: number;
  removed: number;
  /** Files the app could not read (FR-55: kept with `acl.readable` false, never retrieved). */
  noAccess: number;
  /** Files larger than 10 MB, or over the source's or the workspace's limits. */
  skipped: number;
}

/** The sync part of a plug-in source's row on the Knowledge page. */
export interface KnowledgeSyncView {
  plugin: typeof SHAREPOINT_PLUGIN;
  status: SharepointSyncStatus;
  error: SharepointSyncError | null;
  siteName: string;
  siteUrl: string;
  targets: { libraryName: string; folderPath: string | null }[];
  /** The last sync round that finished, ISO 8601. */
  lastSyncedAt: string | null;
  /** When the next scheduled sync is due; null when syncs stopped after a failure. */
  nextSyncAt: string | null;
  stats: SharepointSyncStats;
}
