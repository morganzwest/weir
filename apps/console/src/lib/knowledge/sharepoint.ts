// SharePoint sources on the Knowledge page (D-250): the sync badge, what a source reads, the last
// round in words, the default name of a new source, and the connect form's targets and errors.
// Pure, so the dialog and the row stay small and these rules are tested once.

import {
  KNOWLEDGE_LIMITS,
  type KnowledgeSyncView,
  SHAREPOINT_COPY,
  type SharepointSyncStats,
} from '@weir/schemas';

/** The badge next to the index status: Syncing, or Sync failed; nothing when idle. */
export function syncBadge(
  sync: KnowledgeSyncView | null,
): { status: 'running' | 'failed'; label: string } | null {
  if (sync?.status === 'syncing') return { status: 'running', label: SHAREPOINT_COPY.syncing };
  if (sync?.status === 'failed') return { status: 'failed', label: SHAREPOINT_COPY.syncFailed };
  return null;
}

/** A library, or a folder in it: "Documents", "Policies/Guests". */
export const targetLabel = (target: { libraryName: string; folderPath: string | null }): string =>
  target.folderPath ? `${target.libraryName}/${target.folderPath}` : target.libraryName;

/** "Guest policies · Documents, Policies/Guests". */
export const syncSummary = (sync: KnowledgeSyncView): string =>
  `${sync.siteName} · ${sync.targets.map(targetLabel).join(', ')}`;

/** The last round's changes: "3 added, 1 updated, 2 removed", or "No files changed". */
export function roundSummary(stats: SharepointSyncStats): string {
  const parts = [
    stats.added > 0 ? `${stats.added} added` : null,
    stats.updated > 0 ? `${stats.updated} updated` : null,
    stats.removed > 0 ? `${stats.removed} removed` : null,
    stats.noAccess > 0
      ? `${stats.noAccess} ${stats.noAccess === 1 ? 'file' : 'files'} the app cannot read`
      : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(', ') : 'No files changed';
}

/** A new source is named after its site; the person can change it. */
export const defaultSourceName = (siteName: string): string =>
  `SharePoint: ${siteName}`.slice(0, KNOWLEDGE_LIMITS.nameMax);

/** The ticked libraries (ID to the folder typed, empty for the whole library), in site order. */
export function connectTargets(
  libraries: readonly { id: string }[],
  chosen: ReadonlyMap<string, string>,
): { libraryId: string; folder: string | null }[] {
  return libraries.flatMap((library) => {
    const folder = chosen.get(library.id);
    if (folder === undefined) return [];
    return [{ libraryId: library.id, folder: folder.trim() === '' ? null : folder.trim() }];
  });
}

/**
 * The connect form's target errors: a folder's (`targets.<n>.folder`) goes next to its library,
 * anything else about the targets above the list.
 */
export function folderErrors(
  fieldErrors: Record<string, string> | undefined,
  targets: readonly { libraryId: string }[],
): { byLibrary: Record<string, string>; list: string | undefined } {
  const byLibrary: Record<string, string> = {};
  let list: string | undefined;
  for (const [path, message] of Object.entries(fieldErrors ?? {})) {
    const [head, index] = path.split('.');
    if (head !== 'targets') continue;
    const target = index === undefined ? undefined : targets[Number(index)];
    if (target) byLibrary[target.libraryId] ??= message;
    else list ??= message;
  }
  return { byLibrary, list };
}
